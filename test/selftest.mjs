// Stock DSH Host, installed bundle entries, real loopback HTTP, no real profile.
import assert from 'node:assert/strict'
import fs, { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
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
  delete process.env.DSH_PROFILE
  delete process.env.DSH_PROFILE_DIR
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
  for (const file of ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js', 'lib/inventory.js']) {
    await writeFile(join(pkg, file), await readFile(join(rootDir, file)))
  }
  const { version } = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-purge-fixture', private: true,
    dependencies: { [name]: version }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }))
  await writeFile(patch, '- id: web-runtime\n  config: { printUrl: false, openBrowser: false }\n')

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
  const boot = (sessionId, meta = {}) => ctx.agents.create({ sessionId, meta: { cwd: work, ...meta },
    agentOptions: { provider: 'purge-fixture', model: 'stub' } })
  const rootId = 'fixture-root', childId = 'fixture-child', deepId = 'fixture-grandchild', faultId = 'fixture-blocked'
  const tree = [deepId, childId, rootId], retained = ['fixture-fork', 'fixture-side', 'fixture-other']
  const root = (await boot(rootId)).agent
  const survivors = [await boot(retained[0], { parentSession: rootId }),
    await boot(retained[1], { parentSession: rootId, origin: 'side' }), await boot(retained[2])]
  const content = [{ type: 'text', text: 'isolated fixture' }]
  root.send(createUserMessage({ content, source: { kind: 'user' } }), 'next-turn', true)
  const spawn = (parent, childId) => ctx.subagents.startActivation({ parent, childId, provider: 'spawn',
    cwd: work, label: 'isolated child', signal: AbortSignal.timeout(10000), delivery: 'caller', prompt: content })
  await spawn(root, childId)
  await spawn(ctx.agents.get(childId), deepId)
  await waitFor(() => tree.every(id => running.has(id)), 'the root and both descendants must reach the local model')

  const absentRoute = async () => {
    const response = await post({ sessionId: rootId, dryRun: true })
    assert.equal(response.status, 404, await response.text())
  }
  await absentRoute()
  await toggle(true)
  const preview = async (sessionId, subagents) => {
    const result = await json({ sessionId, dryRun: true })
    assert.deepEqual([result.ok, result.dryRun, result.subagents], [true, true, subagents])
  }
  await preview(rootId, 2)
  await toggle(false)
  await absentRoute()
  await toggle(true)
  await preview(rootId, 2)
  assert.equal(ctx.agents.get(rootId), root)
  assert(tree.every(id => running.has(id)))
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
  for (const id of [retained[0], rootId, retained[1], faultId, retained[2]]) await workspace.attachSession(id)
  const members = [...workspace.sessionIds]
  // Recreate a saved but filtered account entry. Purger must preserve its
  // position in the durable list even though the stock view does not show it.
  const filteredId = 'fixture-filtered-member'
  const filteredCwd = join(home, 'other-project'); await mkdir(filteredCwd)
  const filtered = await boot(filteredId, { cwd: filteredCwd })
  await ctx.sessionPersistence.flush(); await filtered.dispose()
  const filteredPath = (await ctx.sessionPersistence.stat(filteredId)).location.path
  const filteredBytes = await readFile(filteredPath)
  const workspaces = ctx.storageDomain.get('workspace').table('workspaces')
  const durableMembers = [...members.slice(0, 1), filteredId, ...members.slice(1)]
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
  await preview(rootId, 2)
  for (const id of tree) assert((await lstat(logs.get(id))).isFile(), id)
  assert.deepEqual(await json({ sessionId: rootId }), { ok: true, removed: tree, leftover: [], subagents: 2 })
  assert(tree.every(id => !running.has(id)))
  for (const id of tree) {
    assert.equal(ctx.agents.get(id), undefined, id)
    assert.equal(ctx.sessions.get(id), undefined, id)
    assert.equal(await ctx.sessionPersistence.stat(id), undefined, id)
    await assert.rejects(lstat(logs.get(id)), { code: 'ENOENT' })
  }
  for (const { agent } of survivors) assert.equal(ctx.agents.get(agent.id), agent)
  assert.deepEqual(workspace.sessionIds, members.filter(id => id !== rootId))
  assert.deepEqual(workspaces.get(workspace.id).sessionIds, durableMembers.filter(id => id !== rootId))
  assert.deepEqual(await readFile(filteredPath), filteredBytes)
  assert.deepEqual(ctx.workspaceRegistry.pinnedSessionIds, [retained[0]])
  await verifyRetained()

  // A real confirmation hits an injected sharing violation at one verified log,
  // leaving the retry record on disk until the next Host boot.
  await preview(faultId, 0)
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
  try {
    assert.deepEqual(await json({ sessionId: faultId }), { ok: true, removed: [], leftover: [faultId], subagents: 0 })
    assert(violations > 0, 'the real purge must attempt to unlink the blocked log')
    assert.deepEqual(await readQueue(), [faultId])
    assert((await lstat(blockedPath)).isFile())
    await ctx.fiber.dispose()
    ctx = undefined
    assert.deepEqual(await readQueue(), [faultId])
  } finally { fs.unlink = originalUnlink; syncBuiltinESMExports() }

  await start()
  await waitFor(async () => (await readQueue()).length === 0, 'next boot must retry and clear the queue')
  await assert.rejects(lstat(blockedPath), { code: 'ENOENT' })
  assert.deepEqual((await ctx.sessionPersistence.list()).map(row => row.header.id).sort(), [...retained, filteredId].sort())
  assert.deepEqual(ctx.workspaceRegistry.get(workspace.id).sessionIds, members.filter(id => id !== rootId && id !== faultId))
  assert.deepEqual(ctx.storageDomain.get('workspace').table('workspaces').get(workspace.id).sessionIds,
    durableMembers.filter(id => id !== rootId && id !== faultId))
  assert.deepEqual(await readFile(filteredPath), filteredBytes)
  assert.deepEqual(ctx.workspaceRegistry.pinnedSessionIds, [retained[0]])
  await verifyRetained()
  assert.equal(await readFile(projectFile, 'utf8'), 'unrelated')
  console.log(`PASS: stock DSH hot attach/detach, authenticated v${version} purge of a live tree, and next-boot retry without collateral removal.`)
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
