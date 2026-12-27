// Stock DSH Host, installed bundle entries, real loopback HTTP, no real profile.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL, fileURLToPath } from 'node:url'

const packages = process.env.DSH_PACKAGES, pnpm = process.env.DSH_PNPM
assert(packages && isAbsolute(packages) && pnpm && isAbsolute(pnpm), 'set DSH_PACKAGES and DSH_PNPM before npm test')
const base = await realpath(tmpdir())
const prefix = join(base, 'purger-local-host-fixture-')
const home = await mkdtemp(prefix)
const work = join(home, 'project'), temp = join(home, 'temp')
const name = 'dsh-session-purger', profile = 'purge-fixture'
const profileDir = join(home, 'profiles', profile)
const pkg = join(profileDir, 'node_modules', name)
const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const anchor = pathToFileURL(join(packages, '__anchor__.js'))
const loader = createRequire(anchor)
const load = specifier => import(pathToFileURL(loader.resolve(specifier)).href)
const patch = join(home, 'smoke.patch.yml')
const leftovers = join(home, name, 'leftovers.json')
// Test-only mutations which simulate an external change must also prove that
// the actual path resolves inside this run's private session store.
async function removeFixtureItem(path, recursive = false) {
  const actual = await realpath(path)
  assert.equal(actual, path)
  assert(actual.startsWith(join(home, 'sessions') + sep), actual)
  await rm(actual, { recursive })
}
const readQueue = async () => {
  try { return JSON.parse(await readFile(leftovers, 'utf8')).map(row => typeof row === 'string' ? row : row.id) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
const waitFor = async (predicate, message) => {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return
    await sleep(50)
  }
  assert.fail(message)
}
let ctx, hooks
try {
  await Promise.all([mkdir(work), mkdir(temp), mkdir(join(pkg, 'lib'), { recursive: true })])
  process.chdir(work)
  Object.assign(process.env, {
    DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'), DSH_NO_UPDATE_CHECK: '1', DSH_TELEMETRY_DISABLED: '1',
    // Even the old spill lookup must see only this fixture's temporary files.
    TMPDIR: temp, TMP: temp, TEMP: temp,
  })
  for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_WEB_URL', 'DSH_SESSION_ID']) delete process.env[key]
  const homeUrl = pathToFileURL(home).href + '/'
  hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') && context.parentURL?.startsWith(homeUrl)) {
      return next(specifier, { ...context, parentURL: anchor.href })
    }
    return next(specifier, context)
  } })
  const { runProfile } = await load('@deepseek-ai/dsh/profile-boot')
  const { createLaunchEnvironmentSnapshot } = await load('@deepseek-ai/dsh-launch-environment')
  const { LlmAdapter, createUserMessage } = await load('@deepseek-ai/dsh-llm')
  for (const file of ['package.json', 'cordis.patch.yml']) {
    await writeFile(join(pkg, file), await readFile(join(rootDir, file)))
  }
  await cp(join(rootDir, 'lib'), join(pkg, 'lib'), { recursive: true })
  const { version } = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-purge-fixture', private: true,
    dependencies: { [name]: version }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }))
  await writeFile(patch, '- id: web-runtime\n  config: { printUrl: false, openBrowser: false }\n- id: session-log-deepseek\n  config: { enabled: false }\n')

  let url, cookie
  const start = async () => {
    ;({ ctx } = await runProfile({ environment: createLaunchEnvironmentSnapshot([]), profile, patchFiles: [patch],
      args: ['--no-open', '--host', '127.0.0.1', '--port', '0'], packageManager: { command: process.execPath, args: [pnpm], env: {} } }))
    assert.equal(await realpath(ctx.profileContext.home), home)
    assert.equal(await realpath(ctx.profileContext.dir), profileDir)
    const advertised = ctx.webApp.getAdvertisedUrl(), entries = []
    url = new URL('/api/dsh-session-purger/purge', advertised)
    assert.equal(url.hostname, '127.0.0.1')
    ctx.emit(ctx.webServer, 'webserver/entry-url', advertised, entries)
    const entry = entries.find(item => item.open)
    assert(entry)
    const login = await fetch(entry.url, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
    assert.equal(login.status, 303)
    cookie = login.headers.getSetCookie()[0]?.split(';')[0]
    assert(cookie)
  }
  const post = (body, extra = {}) => fetch(url, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json', 'x-dsh-session-purger': '1', cookie, ...extra } })
  const json = async (body, status = 200) => {
    const response = await post(body), text = await response.text()
    assert.equal(response.status, status, text)
    return JSON.parse(text)
  }
  const refused = async body => {
    const response = await post(body), text = await response.text()
    assert(response.status >= 400 && response.status < 500, `expected a refusal, got ${response.status}: ${text}`)
    assert.equal(JSON.parse(text).ok, false, text)
  }
  await start()
  const original = Symbol.for('cordis.original')
  const services = new Map(['agents', 'sessions', 'sessionPersistence', 'sessionProjectionCache', 'workspaceRegistry'].map(key => {
    const value = ctx.get(key)
    assert(value, key)
    return [key, value[original] ?? value]
  }))
  const toggle = async enabled => {
    const result = await ctx.pluginManager.setBundleEnabled(name, enabled)
    assert.equal(result.application, 'applied', JSON.stringify(result))
    assert.equal(result.enabled, enabled)
    const [bundle] = await ctx.pluginManager.listBundles({ names: [name] })
    assert.equal(bundle.enabled, enabled)
    assert.deepEqual(bundle.rows.map(row => [row.rowId, row.moduleName, Boolean(row.entryId)]), [[name, name, enabled]])
    assert.deepEqual(bundle.overrides, [])
    assert.equal(ctx.clientModules.graph().entries.some(row => row.id === name), enabled)
    for (const [key, value] of services) assert.equal(ctx.get(key)[original] ?? ctx.get(key), value, key)
  }

  const running = new Set()
  class LocalDelay extends LlmAdapter {
    async *stream({ signal, sessionId, purpose }) {
      if (purpose === undefined) running.add(sessionId)
      try {
        await sleep(60000, undefined, { signal })
        throw Error('fixture turn should have been cancelled')
      } finally { if (purpose === undefined) running.delete(sessionId) }
    }
  }
  ctx.llm.registerAdapter(['purge-fixture'], new LocalDelay())
  // No fixture stop listener: root and side handles must behave just as the
  // original live-tree regression did, not be released on behalf of Purger.
  const boot = (sessionId, meta = {}) => ctx.agents.create({ sessionId, meta: { cwd: work, ...meta },
    agentOptions: { provider: 'purge-fixture', model: 'stub' } })
  const storeFixture = async (id, meta = {}) => {
    const handle = await boot(id, meta)
    await ctx.sessionPersistence.flush(); await handle.dispose()
    const snapshot = await ctx.sessionPersistence.stat(id)
    assert.equal(snapshot?.location?.kind, 'jsonl', id)
    const path = await realpath(snapshot.location.path)
    assert(path.startsWith(join(home, 'sessions') + sep), path)
    return path
  }
  const rootId = 'fixture-root', childId = 'fixture-child', deepId = 'fixture-grandchild', faultId = 'fixture-blocked'
  // A side conversation is a branch of its source and is deleted with it, so it
  // belongs to the tree; an ordinary fork keeps its own row and must survive.
  const sideId = 'fixture-side'
  const spawned = [deepId, childId, rootId]
  const tree = [deepId, childId, sideId, rootId]
  const retained = ['fixture-fork', 'fixture-other', 'fixture-rewind']
  const root = (await boot(rootId)).agent
  // The side conversation is booted so the fixture holds a real Agent for it,
  // but it is part of the deleted tree and must not be asserted as a survivor.
  const survivors = [await boot(retained[0], { parentSession: rootId }),
    await boot(retained[1]), await boot(retained[2], { parentSession: rootId, origin: 'rewind' })]
  await boot(sideId, { parentSession: rootId, origin: 'side' })
  const content = [{ type: 'text', text: 'isolated fixture' }]
  root.send(createUserMessage({ content, source: { kind: 'user' } }), 'next-turn', true)
  const spawn = (parent, childId) => ctx.subagents.startActivation({ parent, childId, provider: 'spawn',
    cwd: work, label: 'isolated child', signal: AbortSignal.timeout(10000), delivery: 'caller', prompt: content })
  await spawn(root, childId)
  await spawn(ctx.agents.get(childId), deepId)
  await waitFor(() => spawned.every(id => running.has(id)), 'the root and both subagent descendants must reach the local model')

  const absentRoute = async () => {
    const response = await post({ sessionId: rootId, dryRun: true })
    assert.equal(response.status, 404, await response.text())
  }
  await absentRoute()
  await toggle(true)
  const preview = async (sessionId, subagents) => {
    const result = await json({ sessionId, dryRun: true })
    assert.deepEqual([result.ok, result.dryRun, result.subagents], [true, true, subagents])
    assert.equal(typeof result.confirmation, 'string')
    assert(result.confirmation.length > 0)
    return { sessionId, confirmation: result.confirmation }
  }
  // The live root still owns this subagent: the official domain policy may
  // not be weakened by the additional UI entry (nor may refusal stop it).
  await refused({ sessionId: childId, dryRun: true })
  assert.equal(ctx.agents.get(rootId), root)
  assert(spawned.every(id => running.has(id)))
  assert.deepEqual(await readQueue(), [])
  const orphanId = 'fixture-subagent-without-creator'
  const orphanPath = await storeFixture(orphanId, { origin: 'subagent', parentSession: 'fixture-gone-creator', delegationDepth: 1 })
  assert.deepEqual((await json(await preview(orphanId, 0))).removed, [orphanId])
  await assert.rejects(lstat(orphanPath), { code: 'ENOENT' })
  if (process.platform === 'win32') {
    // Windows readers can briefly prevent an atomic queue replacement.
    // Scope the fault to this fixture's queue and insist that the retries
    // rename the SAME already-written temporary file.
    const id = 'fixture-busy-queue', path = await storeFixture(id), approval = await preview(id, 0)
    const folder = dirname(leftovers), original = fs.rename, attempts = []
    assert.equal(await realpath(folder), join(home, name))
    const queueReplacement = (from, to) => to === leftovers && dirname(from) === folder && /^leftovers-[0-9a-f]+\.tmp$/.test(basename(from))
    fs.rename = async (from, to) => {
      if (queueReplacement(from, to)) {
        attempts.push(from)
        if (attempts.length < 3) throw Object.assign(Error('fixture queue is temporarily open'), { code: 'EPERM' })
      }
      return original(from, to)
    }
    syncBuiltinESMExports()
    try {
      assert.deepEqual(await json(approval), { ok: true, removed: [id], leftover: [], subagents: 0 })
      assert(attempts.length >= 3 && attempts[0] === attempts[1] && attempts[1] === attempts[2])
      assert.deepEqual(await readQueue(), [])
      assert.deepEqual((await fs.readdir(folder)).filter(file => file.endsWith('.tmp')), [])
      await assert.rejects(lstat(path), { code: 'ENOENT' })
    } finally { fs.rename = original; syncBuiltinESMExports() }

    // Persistent refusal after intent is durable: never unlink a log if the
    // next queue replacement cannot publish the footer needed for recovery.
    const blocked = 'fixture-persistent-queue-lock', log = await storeFixture(blocked)
    const payload = await readFile(log), confirmation = await preview(blocked, 0)
    const unrelated = 'leftovers-aaaaaaaaaaaaaaaa.tmp', marker = 'not owned by this save'
    await writeFile(join(folder, unrelated), marker, { flag: 'wx' })
    let intentCommitted = false
    const denied = []
    fs.rename = async (from, to) => {
      if (!queueReplacement(from, to)) return original(from, to)
      if (!intentCommitted) {
        await original(from, to)
        intentCommitted = true
        assert.deepEqual(await readQueue(), [blocked])
        return
      }
      denied.push(from)
      throw Object.assign(Error('fixture queue lock persists'), { code: 'EPERM' })
    }
    syncBuiltinESMExports()
    try {
      assert.deepEqual(await json(confirmation), { ok: true, removed: [], leftover: [blocked], subagents: 0 })
      assert(intentCommitted && denied.length > 1 && new Set(denied).size === 1)
      const rows = JSON.parse(await readFile(leftovers, 'utf8'))
      assert.deepEqual(rows.map(row => row.id), [blocked]); assert.equal(rows[0].footer, undefined)
      assert.deepEqual(await readFile(log), payload)
      assert.deepEqual((await fs.readdir(folder)).filter(file => file.endsWith('.tmp')), [unrelated])
      assert.equal(await readFile(join(folder, unrelated), 'utf8'), marker)
    } finally { fs.rename = original; syncBuiltinESMExports() }
    await toggle(false); await toggle(true)
    await waitFor(async () => (await readQueue()).length === 0, 'retry the durable intent after the queue replacement lock clears')
    await assert.rejects(lstat(log), { code: 'ENOENT' })
    assert.equal(await readFile(join(folder, unrelated), 'utf8'), marker)
  }
  const obsolete = await preview(rootId, 3)
  await toggle(false)
  await absentRoute()
  await toggle(true)
  await refused(obsolete)
  await refused({ sessionId: rootId })
  await refused({ sessionId: rootId, confirmation: 'not-issued-by-host' })
  await preview(rootId, 3)
  assert.equal(ctx.agents.get(rootId), root)
  assert(spawned.every(id => running.has(id)))
  const forbidden = await post({ sessionId: rootId, dryRun: true }, { cookie: '' })
  assert([401, 403].includes(forbidden.status), await forbidden.text())
  assert.equal((await json({ sessionId: 'fixture-missing', dryRun: true }, 409)).ok, false)

  const fault = await boot(faultId)
  await ctx.sessionPersistence.flush()
  await fault.dispose()
  const logs = new Map()
  for (const id of [...tree, ...retained, faultId]) {
    const snapshot = await ctx.sessionPersistence.stat(id)
    assert.equal(snapshot?.location?.kind, 'jsonl', id)
    const path = snapshot.location.path
    assert.equal(await realpath(path), path)
    assert(path.startsWith(join(home, 'sessions') + sep), path)
    logs.set(id, path)
  }
  const workspace = await ctx.workspaceRegistry.resolveByPath(work) ?? await ctx.workspaceRegistry.create(work)
  for (const id of [retained[0], rootId, sideId, faultId, retained[1]]) await workspace.attachSession(id)
  // rc1 allows a member from a different cwd. In addition, insert a stale
  // account slot: deleting another session must not implicitly prune it.
  const filteredId = 'fixture-other-directory', staleSlot = 'fixture-unknown-account-slot'
  const filteredCwd = join(home, 'other-project'); await mkdir(filteredCwd)
  const filtered = await boot(filteredId, { cwd: filteredCwd })
  await ctx.sessionPersistence.flush(); await filtered.dispose()
  const filteredPath = (await ctx.sessionPersistence.stat(filteredId)).location.path
  const filteredBytes = await readFile(filteredPath)
  await workspace.attachSession(filteredId)
  const visibleMembers = [...workspace.sessionIds]
  const workspaces = ctx.storageDomain.get('workspace').table('workspaces')
  const durableMembers = [...visibleMembers.slice(0, 1), staleSlot, ...visibleMembers.slice(1)]
  await workspaces.update(workspace.id, row => ({ ...row, sessionIds: durableMembers }))
  await ctx.workspaceRegistry.pinSession(rootId)
  await ctx.workspaceRegistry.pinSession(retained[0])
  const before = new Map()
  for (const id of retained) before.set(id, await readFile(logs.get(id)))
  const verifyRetained = async () => {
    for (const id of retained) {
      assert.equal((await ctx.sessionPersistence.stat(id))?.location?.path, logs.get(id), id)
      assert.deepEqual(await readFile(logs.get(id)), before.get(id), id)
    }
  }
  const projectFile = join(work, 'keep.txt')
  await writeFile(projectFile, 'unrelated')

  // Approval names exact identities, not just a root id or a descendant count.
  // Each stale confirmation must leave every currently live artifact untouched.
  const driftId = 'fixture-drift-root', oldSide = 'fixture-old-side', newSide = 'fixture-new-side'
  const driftPath = await storeFixture(driftId)
  const beforeChild = await preview(driftId, 0)
  const oldSidePath = await storeFixture(oldSide, { origin: 'side', parentSession: driftId })
  await refused(beforeChild)
  await Promise.all([lstat(driftPath), lstat(oldSidePath)])
  const beforeReplacement = await preview(driftId, 1)
  await removeFixtureItem(dirname(oldSidePath), true)
  const newSidePath = await storeFixture(newSide, { origin: 'side', parentSession: driftId })
  await refused(beforeReplacement)
  await Promise.all([lstat(driftPath), lstat(newSidePath)])
  const beforeReuse = await preview(driftId, 1)
  const oldIdentity = (await ctx.sessionPersistence.stat(newSide)).header.createdAt
  await removeFixtureItem(dirname(newSidePath), true)
  await storeFixture(newSide, { origin: 'side', parentSession: driftId })
  assert.notEqual((await ctx.sessionPersistence.stat(newSide)).header.createdAt, oldIdentity)
  await refused(beforeReuse)
  const unexpectedConfirmation = await preview(driftId, 1)
  const foreignFile = join(dirname(newSidePath), 'not-a-session-artifact.txt')
  await writeFile(foreignFile, 'this was not approved for deletion', { flag: 'wx' })
  await refused(unexpectedConfirmation)
  assert.equal(await readFile(foreignFile, 'utf8'), 'this was not approved for deletion')
  await Promise.all([lstat(driftPath), lstat(newSidePath)])
  await removeFixtureItem(foreignFile)
  const otherRootConfirmation = await preview(driftId, 1)
  await refused({ ...otherRootConfirmation, sessionId: rootId })
  assert.equal(ctx.agents.get(rootId), root)
  const driftOutcome = await json(await preview(driftId, 1))
  assert.deepEqual([...driftOutcome.removed].sort(), [driftId, newSide].sort())
  await assert.rejects(lstat(driftPath), { code: 'ENOENT' })
  await assert.rejects(lstat(newSidePath), { code: 'ENOENT' })

  const confirmed = await preview(rootId, 3)
  for (const id of tree) assert((await lstat(logs.get(id))).isFile(), id)
  // Reproduce a late side conversation at the exact admission boundary, not
  // before preview. Do not release or impersonate any native Agent owner.
  const lateId = 'fixture-late-side'
  let late = 'not attempted'
  const stopProbe = ctx.on('workspace/session-stop', async ({ sessionIds }) => {
    if (!sessionIds.includes(rootId) || late !== 'not attempted') return
    late = 'attempted'
    try {
      const handle = await boot(lateId, { origin: 'side', parentSession: rootId })
      late = 'admitted'
      await handle.dispose()
    } catch { if (late !== 'admitted') late = 'refused' }
  })
  // One consumer of the already-committed deletion may fail. Retrying an
  // unlink because notification failed would misreport or replay the action.
  const batches = []
  const deletionProbe = ctx.on('workspace/session-deleted', ({ sessionIds }) => {
    if (!sessionIds.some(id => tree.includes(id))) return
    batches.push([...sessionIds])
    throw Error('fixture subscriber failed after deletion')
  })
  let outcome
  try { outcome = await json(confirmed) } finally { deletionProbe(); stopProbe() }
  assert.equal(batches.length, 1)
  assert.equal(batches[0][0], rootId)
  assert.deepEqual([...batches[0]].sort(), [...tree].sort())
  assert.equal(late, 'refused', 'a new side was admitted while its source was being deleted')
  assert.equal(await ctx.sessionPersistence.stat(lateId), undefined)
  assert.equal(outcome.ok, true); assert.equal(outcome.subagents, 3)
  assert.deepEqual(outcome.leftover, []); assert.deepEqual([...outcome.removed].sort(), [...tree].sort())
  // Siblings may settle in either order; a dependent must precede its root.
  for (const [later, earlier] of [[rootId, childId], [childId, deepId], [rootId, sideId]]) {
    assert(outcome.removed.indexOf(earlier) < outcome.removed.indexOf(later))
  }
  assert(spawned.every(id => !running.has(id)))
  for (const id of tree) {
    assert.equal(ctx.agents.get(id), undefined, id)
    assert.equal(ctx.sessions.get(id), undefined, id)
    assert.equal(await ctx.sessionPersistence.stat(id), undefined, id)
    await assert.rejects(lstat(logs.get(id)), { code: 'ENOENT' })
  }
  for (const { agent } of survivors) assert.equal(ctx.agents.get(agent.id), agent)
  const expectedMembers = visibleMembers.filter(id => !tree.includes(id))
  assert.deepEqual(workspace.sessionIds, expectedMembers)
  assert.deepEqual(workspaces.get(workspace.id).sessionIds, durableMembers.filter(id => !tree.includes(id)))
  assert.deepEqual(await readFile(filteredPath), filteredBytes)
  assert.deepEqual(ctx.workspaceRegistry.pinnedSessionIds, [retained[0]])
  const checkpoints = ctx.storageDomain.get('session_projcache').table('sessions')
  for (const id of tree) assert.equal(checkpoints.get(id), undefined, `projection cache: ${id}`)
  await verifyRetained()

  // The child succeeds but its parent meets a sharing violation. The response
  // must report what actually happened, and only the parent gets retried.
  const faultSide = 'fixture-blocked-parent-side'
  const faultSidePath = await storeFixture(faultSide, { origin: 'side', parentSession: faultId })
  const faultConfirmation = await preview(faultId, 1)
  const blockedPath = logs.get(faultId), originalUnlink = fs.unlink
  let violations = 0
  fs.unlink = async (path, ...args) => {
    if (path === blockedPath) {
      violations++
      throw Object.assign(Error('injected Windows sharing violation'), { code: 'EPERM' })
    }
    return originalUnlink(path, ...args)
  }
  syncBuiltinESMExports()
  const partialBatches = []
  const partialProbe = ctx.on('workspace/session-deleted', ({ sessionIds }) => { partialBatches.push([...sessionIds]) })
  try {
    assert.deepEqual(await json(faultConfirmation), { ok: true, removed: [faultSide], leftover: [faultId], subagents: 1 })
    assert.deepEqual(partialBatches, [[faultSide]])
    assert(violations > 0, 'the real purge must attempt to unlink the blocked log')
    await assert.rejects(lstat(faultSidePath), { code: 'ENOENT' })
    assert.deepEqual(await readQueue(), [faultId])
    assert((await lstat(blockedPath)).isFile())
    await ctx.fiber.dispose()
    ctx = undefined
    assert.deepEqual(await readQueue(), [faultId])
  } finally { partialProbe(); fs.unlink = originalUnlink; syncBuiltinESMExports() }

  await start()
  await waitFor(async () => (await readQueue()).length === 0, 'next boot must retry and clear the queue')
  await assert.rejects(lstat(blockedPath), { code: 'ENOENT' })
  assert.deepEqual((await ctx.sessionPersistence.list()).map(row => row.header.id).sort(), [...retained, filteredId].sort())
  assert.deepEqual(ctx.workspaceRegistry.get(workspace.id).sessionIds, visibleMembers.filter(id => !tree.includes(id) && id !== faultId))
  assert.deepEqual(ctx.storageDomain.get('workspace').table('workspaces').get(workspace.id).sessionIds,
    durableMembers.filter(id => !tree.includes(id) && id !== faultId))
  assert.deepEqual(await readFile(filteredPath), filteredBytes)
  assert.deepEqual(ctx.workspaceRegistry.pinnedSessionIds, [retained[0]])
  await verifyRetained()
  assert.equal(await readFile(projectFile, 'utf8'), 'unrelated')

  // --- a queued target disappears before the retry ---------------------------
  // The user may clean up by hand while the record waits. `erase` gets no
  // inventory entry then, so it must skip every file operation and still drop
  // the stale bookkeeping instead of leaving a queue item that never clears.
  const vanishId = 'fixture-vanished'
  const vanish = await boot(vanishId)
  await ctx.sessionPersistence.flush(); await vanish.dispose()
  const vanishPath = (await ctx.sessionPersistence.stat(vanishId)).location.path
  // Re-resolve the live entity: the earlier `workspace` belongs to the Host
  // that was disposed before the previous restart (its id is stable, the
  // entity is not).
  const liveWorkspace = await ctx.workspaceRegistry.resolveByPath(work)
  await liveWorkspace.attachSession(vanishId)
  const vanishConfirmation = await preview(vanishId, 0)
  fs.unlink = async (path, ...args) => {
    if (path === vanishPath) throw Object.assign(Error('injected Windows sharing violation'), { code: 'EPERM' })
    return originalUnlink(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await json(vanishConfirmation), { ok: true, removed: [], leftover: [vanishId], subagents: 0 })
    assert.deepEqual(await readQueue(), [vanishId])
  } finally { fs.unlink = originalUnlink; syncBuiltinESMExports() }
  // Hand cleanup: the whole artifact goes away, the queue record stays behind.
  await removeFixtureItem(dirname(vanishPath), true)
  assert.equal(await ctx.sessionPersistence.stat(vanishId), undefined)

  await ctx.fiber.dispose()
  ctx = undefined
  assert.deepEqual(await readQueue(), [vanishId])

  await start()
  await waitFor(async () => (await readQueue()).length === 0, 'a hand-removed target must clear its own queue record')
  // Nothing else may have been touched on the way out.
  assert.deepEqual((await ctx.sessionPersistence.list()).map(row => row.header.id).sort(), [...retained, filteredId].sort())
  assert.deepEqual(await readFile(filteredPath), filteredBytes)
  assert.deepEqual(ctx.workspaceRegistry.pinnedSessionIds, [retained[0]])
  await verifyRetained()
  assert.equal(await readFile(projectFile, 'utf8'), 'unrelated')

  // --- a queued id was replaced by a different session ----------------------
  // Same id, different identity. The retry must refuse rather than delete a
  // session nobody asked to remove, and it must keep the record so the mismatch
  // stays visible instead of silently resolving.
  const reusedId = 'fixture-reused'
  const firstUse = await boot(reusedId)
  await ctx.sessionPersistence.flush(); await firstUse.dispose()
  const firstPath = (await ctx.sessionPersistence.stat(reusedId)).location.path
  const reuseConfirmation = await preview(reusedId, 0)
  fs.unlink = async (path, ...args) => {
    if (path === firstPath) throw Object.assign(Error('injected Windows sharing violation'), { code: 'EPERM' })
    return originalUnlink(path, ...args)
  }
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await json(reuseConfirmation), { ok: true, removed: [], leftover: [reusedId], subagents: 0 })
    assert.deepEqual(await readQueue(), [reusedId])
  } finally { fs.unlink = originalUnlink; syncBuiltinESMExports() }
  // Replace it: same id, later createdAt, so the recorded identity no longer holds.
  await removeFixtureItem(dirname(firstPath), true)
  const replacement = await boot(reusedId, { createdAt: Date.now() + 60000 })
  await ctx.sessionPersistence.flush(); await replacement.dispose()
  const replacementPath = (await ctx.sessionPersistence.stat(reusedId)).location.path
  const replacementBytes = await readFile(replacementPath)

  // A writer held directly by an unrelated storage consumer has no Agent
  // handle. Queue the confirmed target, never steal that consumer's lock.
  const heldId = 'fixture-held-owner'
  const heldPath = await storeFixture(heldId), heldBytes = await readFile(heldPath)
  const held = await ctx.sessionPersistence.open(heldId, 'write')
  try {
    const heldOutcome = await json(await preview(heldId, 0))
    assert.deepEqual(heldOutcome.removed, [])
    assert.deepEqual(heldOutcome.leftover, [heldId])
    assert.deepEqual(await readFile(heldPath), heldBytes)
    await held.flush()
  } finally { await held.close() }

  // Neither a failed owner nor an owner that never releases may let even one
  // file be erased. Use a real listener; the time-bound case uses the stock
  // registry's 3-second deadline. Release the deferred listener in finally.
  const stopIds = ['fixture-stop-failed', 'fixture-stop-stalled']
  for (const [i, id] of stopIds.entries()) {
    const path = await storeFixture(id), bytes = await readFile(path)
    const approval = await preview(id, 0)
    let finish, calls = 0
    const barrier = new Promise(resolve => { finish = resolve })
    const off = ctx.on('workspace/session-stop', async ({ sessionIds }) => {
      if (!sessionIds.includes(id)) return
      calls++
      if (i === 0) throw Error('fixture owner did not release')
      await barrier
    })
    try {
      const response = await post(approval)
      assert.equal(response.status, 200)
      const result = await response.json()
      assert.deepEqual(result.removed, []); assert.deepEqual(result.leftover, [id])
      assert.equal(calls, 1, 'the archive and delete steps must not dispatch duplicate stop requests')
      assert.deepEqual(await readFile(path), bytes)
      assert((await readQueue()).includes(id))
      assert(!ctx.workspaceRegistry.archivedSessionIds.includes(id), 'failed stop must not archive the Session')
    } finally { off(); finish() }
  }

  // The log may be gone before the final rmdir. Only the same, proven
  // directory can be retried; neither its name alone nor an older queue row
  // without that proof provides authority to remove an empty directory.
  const dirBusyId = 'fixture-final-directory-busy', swappedId = 'fixture-swapped-directory', unprovenId = 'fixture-old-headerless'
  const footerFailure = async id => {
    const path = await storeFixture(id), canonical = dirname(path)
    // POSIX moves the held lock's directory beside the Session before unlinking.
    const footer = process.platform === 'win32' ? canonical
      : join(dirname(canonical), `~purger-${createHash('sha256').update(id).digest('hex')}`)
    const approval = await preview(id, 0), original = fs.rmdir
    let attempts = 0
    fs.rmdir = async (candidate, ...args) => {
      if (candidate === footer && attempts++ === 0) throw Object.assign(Error('fixture directory busy'), { code: 'EBUSY' })
      return original(candidate, ...args)
    }
    syncBuiltinESMExports()
    try {
      const result = await json(approval)
      assert.equal(attempts, 1)
      assert.deepEqual(result.removed, []); assert.deepEqual(result.leftover, [id])
      await assert.rejects(lstat(path), { code: 'ENOENT' })
      assert((await lstat(footer)).isDirectory())
      const row = JSON.parse(await readFile(leftovers, 'utf8')).find(row => row.id === id)
      assert.equal(typeof row.footer?.directory, 'string', 'footer evidence must survive process exit')
    } finally { fs.rmdir = original; syncBuiltinESMExports() }
    return footer
  }
  const dirBusy = await footerFailure(dirBusyId), swapped = await footerFailure(swappedId)
  assert.equal(await realpath(swapped), swapped)
  assert(swapped.startsWith(join(home, 'sessions') + sep), swapped)
  const saved = join(home, 'old-directory-inode')
  assert.equal(await realpath(dirname(saved)), home)
  await assert.rejects(lstat(saved), { code: 'ENOENT' })
  await fs.rename(swapped, saved)
  await mkdir(swapped)
  const newInode = (await lstat(swapped, { bigint: true })).ino
  assert.notEqual(newInode, (await lstat(saved, { bigint: true })).ino, 'replacement really must have a different identity')
  const unprovenPath = await storeFixture(unprovenId), unprovenDir = dirname(unprovenPath)
  const unprovenHeader = (await ctx.sessionPersistence.stat(unprovenId)).header
  assert.equal(await realpath(unprovenDir), unprovenDir)
  assert(unprovenDir.startsWith(join(home, 'sessions') + sep), unprovenDir)
  for (const file of await fs.readdir(unprovenDir)) {
    assert(file === 'session.lock' || join(unprovenDir, file) === unprovenPath)
    await removeFixtureItem(join(unprovenDir, file))
  }

  // Emulate a 0.4.5 queue saved for the parent before the additional child
  // existed. Only the parent was confirmed. A bare id has no identity at all.
  const legacyId = 'fixture-legacy-record', waitingId = 'fixture-waiting-parent', extraId = 'fixture-unconfirmed-side'
  const legacyPath = await storeFixture(legacyId)
  const waitingPath = await storeFixture(waitingId)
  // rc5 could save a root's live header without a physical delegationDepth.
  const { delegationDepth, ...legacyHeader } = (await ctx.sessionPersistence.stat(legacyId)).header
  assert.equal(delegationDepth ?? 0, 0)
  const waitingHeader = (await ctx.sessionPersistence.stat(waitingId)).header
  const extraPath = await storeFixture(extraId, { origin: 'side', parentSession: waitingId })
  await ctx.fiber.dispose()
  ctx = undefined
  assert.deepEqual((await readQueue()).sort(), [reusedId, heldId, ...stopIds, dirBusyId, swappedId].sort())
  const originalRows = JSON.parse(await readFile(leftovers, 'utf8'))
  await writeFile(leftovers, JSON.stringify([...originalRows, retained[0], { id: waitingId, header: waitingHeader }, { id: unprovenId, header: unprovenHeader },
    { id: legacyId, header: legacyHeader }]))

  await start()
  // A changed identity legitimately remains in the queue, and each group
  // re-audits the store. Wait for the actual end of startup replay, not an
  // assumed disk-I/O budget or the early removal of an individual entry.
  const startedReplay = Date.now()
  try {
    for (;;) {
      const response = await post({ sessionId: retained[0], dryRun: true }), status = await response.json()
      if (response.ok) { assert.equal(status.dryRun, true); break }
      assert.equal(status.reason, 'busy')
      assert(Date.now() - startedReplay < 60_000, 'startup replay did not settle within 60 seconds')
      await sleep(100)
    }
    assert.deepEqual((await readQueue()).sort(), [reusedId, retained[0], waitingId, swappedId, unprovenId].sort(), 'do not replay unknown, changed, unproven or expanded targets')
  } catch (error) {
    const messages = ctx.logger.buffer.filter(m => m.args.some(a => String(a).includes('session-purger:'))).map(m => m.args.join(' '))
    throw new Error(`fixture replay: ${JSON.stringify(await readQueue())}; ${messages.join('; ')}`, { cause: error })
  }
  console.log(`Confirmed mixed-queue replay settled in ${Date.now() - startedReplay}ms`)
  await assert.rejects(lstat(dirBusy), { code: 'ENOENT' })
  assert.equal((await lstat(swapped, { bigint: true })).ino, newInode, 'a replacement directory was touched')
  assert((await lstat(unprovenDir)).isDirectory(), 'no footer proof: preserve headerless directory')
  await assert.rejects(lstat(legacyPath), { code: 'ENOENT' })
  for (const id of [heldId, ...stopIds]) assert.equal(await ctx.sessionPersistence.stat(id), undefined)
  await Promise.all([lstat(waitingPath), lstat(extraPath)])
  assert.deepEqual(await readFile(replacementPath), replacementBytes, 'the replacement session must be untouched')
  assert.deepEqual((await ctx.sessionPersistence.list()).map(row => row.header.id).sort(), [...retained, filteredId, reusedId, waitingId, extraId].sort())
  await verifyRetained()

  console.log(`PASS: v${version} hot attach/detach, authenticated exact-tree confirmation, live owners and refusal, partial deletion, old queue recovery, identity changes, and unrelated history retained.`)
} finally {
  try { await ctx?.fiber.dispose() }
  finally {
    hooks?.deregister()
    process.chdir(base)
    assert.equal(await realpath(home), home)
    assert.equal(dirname(home), base)
    assert(home.startsWith(prefix))
    await rm(home, { recursive: true, force: true })
  }
}
