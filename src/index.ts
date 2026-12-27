/** Confirm an exact subtree, stop it, and remove only audited local JSONL artifacts. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionDeletionReservation } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type { Workspace, WorkspaceRecord } from '@deepseek-ai/dsh-workspace'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { artifactDirectory, assertInventoryLocation, inventory, isSessionHeader, verifyFooter, verifyInventoryFile, type InventoryEntry } from './inventory.js'

export const name = 'dsh-session-purger'
export const inject = ['connection', 'profileContext', 'agents', 'sessions', 'sessionPersistence', 'storageDomain', 'workspaceRegistry']
export const ENDPOINT = '/api/dsh-session-purger/purge'
export const REQUEST_HEADER = 'x-dsh-session-purger'
const original = Symbol.for('cordis.original')
const effect = Symbol.for('cordis.effect')
const raw = <T extends object>(value: T): T => (value as T & { [original]?: T })[original] ?? value
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
// Two different foldings: a filesystem path compares the way the host does
// (Windows folds case, POSIX does not), while a Session id is an opaque brand
// the host never folds. Using one rule for both would either merge two distinct
// POSIX paths or let two case-variant ids collide.
const foldsCase = process.platform === 'win32'
const pathKey = (path: string) => foldsCase ? path.toLowerCase() : path

class Refusal extends Error {
  constructor(readonly reason: string, message = reason) { super(message) }
}

type Release = () => void | Promise<void>
type NativeWriter = { readonly closeCompletion?: Promise<void>; drainLive(): Promise<void>; flush(): Promise<void> }
type Tracker = {
  writers: Map<SessionId, NativeWriter | null>
  pendingEntries(): Iterable<[SessionId, { header: SessionHeader }]>
  registerCreated(header: SessionHeader, ...rest: unknown[]): unknown
  claimWrite(id: SessionId): unknown
}
type Jsonl = { root: string; compression: 'zstd' | 'none'; tracker: Tracker; deletionOwner: { forgetDeleted(id: SessionId, directory: string): void } }
type Footer = { directory: string; lock?: string }
type Pending = { id: SessionId; header: SessionHeader; footer?: Footer }
type QueueItem = Pending | string

const identity = (h: SessionHeader) => [h.id, h.createdAt, h.cwd, h.origin, h.parentSession, h.isSeeded, h.delegationDepth ?? 0, h.agentPreset]
const same = (a: SessionHeader, b: SessionHeader) => JSON.stringify(identity(a)) === JSON.stringify(identity(b))

/**
 * Whether a header is deleted together with its parent.
 *
 * `subagent` sessions and `side` conversations are branches that only make
 * sense under their source: the host never renders them as standalone rows
 * (`dsh-client-ui-workspace/src/client/tree.ts:255` hides both), so once the
 * parent is gone they are unreachable — not archived, not listed, and not
 * restorable. Ordinary forks carry no `origin` (they keep their own row) and
 * `rewind` sessions belong to the rewind feature, so neither is a child here.
 */
export const cascades = (h: SessionHeader): boolean =>
  (h.origin === 'subagent' || h.origin === 'side') && h.parentSession !== undefined

/** One target tree, deepest first; forks and rewind sessions are not children. */
export function sessionDescendants(headers: Iterable<SessionHeader>, parent: SessionId): SessionId[] {
  const byParent = new Map<SessionId, SessionId[]>()
  for (const h of headers) if (cascades(h)) {
    const children = byParent.get(h.parentSession!) ?? []
    children.push(h.id)
    byParent.set(h.parentSession!, children)
  }
  const stack = [parent], result: SessionId[] = [], seen = new Set<SessionId>()
  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) throw new Refusal('invalid-tree')
    seen.add(id)
    result.push(id)
    for (const child of byParent.get(id) ?? []) stack.push(child)
  }
  return result.reverse().slice(0, -1)
}

async function nativeJsonl(ctx: Context): Promise<Jsonl> {
  const store = raw(ctx.sessionPersistence) as unknown as Jsonl
  const home = ctx.profileContext.home
  // The extra audit and admission policy apply only to the known local store.
  if (!isAbsolute(home) || !store.tracker || !(store.tracker.writers instanceof Map)
    || !ctx.sessionPersistence.capabilities().delete || typeof store.tracker.pendingEntries !== 'function'
    || typeof store.deletionOwner?.forgetDeleted !== 'function' || typeof store.root !== 'string' || pathKey(store.root) !== pathKey(join(home, 'sessions'))
    || !['zstd', 'none'].includes(store.compression) || pathKey(await realpath(home)) !== pathKey(home)) throw new Refusal('unsupported-storage')
  return store
}

async function inspectTree(ctx: Context, store: Jsonl) {
  const headers = new Map<SessionId, SessionHeader>()
  const remember = (header: SessionHeader) => {
    const before = headers.get(header.id)
    if (before && !same(before, header)) throw new Refusal('changed-tree')
    headers.set(header.id, header)
  }
  // Official list() also reaps deletion residue. Do not let a preview (or a
  // retry) sweep directories unrelated to the user's selection.
  for (const [, item] of store.tracker.pendingEntries()) remember(item.header)
  let files: ReadonlyMap<string, InventoryEntry>
  try { files = await inventory(store.root, store.compression, sessionFormatCatalog) }
  catch (error) { throw new Refusal('unsafe-inventory', String(error)) }
  for (const item of files.values()) remember(item.header)
  for (const session of ctx.sessions.list()) remember(session.header)
  return { headers, files }
}

const reserving = new AsyncLocalStorage<SessionId>()

/** Temporarily gate only the IDs we are deleting, without replacing a Cordis service. */
function withTargets(ctx: Context, store: Jsonl, ids: readonly SessionId[]): Release {
  const selected = new Set<string>(ids)
  const blocked = (id: string) => selected.has(id)
  const blockedHeader = (h: SessionHeader) => blocked(h.id) || (cascades(h) && blocked(h.parentSession!))
  const releases: Release[] = []
  function guard<A>(target: object, method: string, deny: (arg: A) => boolean) {
    const instance = target as Record<string, unknown>
    const fn = instance[method], previous = Object.getOwnPropertyDescriptor(target, method)
    if (typeof fn !== 'function') throw new Refusal('unsupported-storage')
    function guarded(this: unknown, arg: A, ...rest: unknown[]) {
      if (deny(arg)) throw new Refusal('busy')
      return Reflect.apply(fn as Function, this, [arg, ...rest])
    }
    Object.defineProperty(target, method, { configurable: true, writable: true, value: guarded })
    releases.push(() => {
      if (instance[method] !== guarded) return
      if (previous) Object.defineProperty(target, method, previous)
      else Reflect.deleteProperty(target, method)
    })
  }
  const release = () => { for (const undo of releases.reverse()) void undo() }
  try {
    guard(store.tracker, 'registerCreated', blockedHeader)
    // rc1 reserveDeletion() itself claims the writer after an await. Admit
    // only our reservation for this exact id, never a simultaneous resume.
    guard(store.tracker, 'claimWrite', (id: SessionId) => blocked(id) && reserving.getStore() !== id)
    guard(raw(ctx.sessions), 'enter', (session: Session) => blockedHeader(session.header))
    return release
  } catch (error) { release(); throw error }
}

type EffectMeta = { label: string; children?: EffectMeta[] }
type NativeEffect = Release & { [effect]?: EffectMeta }
type NativeFiber = { _disposables?: Iterable<NativeEffect> }

/** agents.get() does not return the owner handle. Use only the
 * exact native lifecycle effect, identified by the Agent's own scope metadata. */
function ownerEffect(ctx: Context, agent: Agent, writer: NativeWriter | undefined): NativeEffect | undefined {
  const native = raw(agent) as Agent & { scope?: { rawDispose: NativeEffect }; session: Session & { data?: { handle?: NativeWriter } } }
  const scope = native.scope?.rawDispose
  const child = scope?.[effect]
  const parent = native.ctx.fiber.parent.fiber as unknown as NativeFiber
  if (!scope || !child || scope !== native.ctx.fiber.dispose || !parent._disposables) return undefined
  if (writer !== undefined && native.session.data?.handle !== writer) return undefined
  const matches = (fiber: NativeFiber, label: string) => [...fiber._disposables ?? []].filter(fn => fn[effect]?.label === label)
  const exact = matches(parent, `agentLoop.scope(${agent.id})`).find(fn => fn[effect]?.children?.includes(child))
  if (!exact) return undefined
  const fibers = new Set<NativeFiber>()
  const root = (ctx as unknown as Record<symbol, Context>)[Symbol.for('cordis.root')]
  if (root) fibers.add(root.fiber as unknown as NativeFiber)
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) fibers.add(fiber as unknown as NativeFiber)
  const owners = [...fibers].flatMap(fiber => matches(fiber, `agentLoop.lifecycle(${agent.id})`))
  return owners.length === 1 ? owners[0] : undefined
}

async function stopRoot(ctx: Context, id: SessionId, store: Jsonl, signal: AbortSignal): Promise<void> {
  const agent = ctx.agents.get(id)
  const writer = store.tracker.writers.get(id)
  if (!agent || writer === null) return
  const owner = ownerEffect(ctx, agent, writer)
  if (!owner) return // Unsupported/in-flight owner stays on the original retry path.
  if (writer?.closeCompletion === undefined && writer !== undefined) { await writer.drainLive(); await writer.flush() }
  signal.throwIfAborted()
  await owner()
}

/** Stock detachSession would also prune unrelated filtered members. */
async function removeMembership(ctx: Context, id: SessionId): Promise<void> {
  const table = ctx.storageDomain.get('workspace')?.table('workspaces')
  if (!table) throw new Refusal('unsupported-storage')
  const unchanged = new Error('already detached')
  for (const workspace of ctx.workspaceRegistry.list()) {
    if (!(table.get(workspace.id) as WorkspaceRecord | undefined)?.sessionIds.includes(id)) continue
    const entity = raw(workspace) as Workspace & { record: WorkspaceRecord }
    if (!Object.getOwnPropertyDescriptor(entity, 'record')?.writable) throw new Refusal('unsupported-storage')
    let written: WorkspaceRecord | undefined
    const off = ctx.on('domain/changed', event => {
      if (!written || event.domain !== 'workspace' || event.table !== 'workspaces'
        || event.key !== workspace.id || event.operation !== 'put' || event.value !== written) return
      entity.record = written
      Object.assign(event, { value: { ...written, sessionIds: [...workspace.sessionIds] } })
    }, { prepend: true })
    try {
      const next = await table.update(workspace.id, raw => {
        const row = raw as WorkspaceRecord
        if (!row.sessionIds.includes(id)) throw unchanged
        return written = { ...row, sessionIds: row.sessionIds.filter(value => value !== id), updatedAt: new Date().toISOString() }
      }) as WorkspaceRecord
      if (entity.record !== next && table.get(workspace.id) === next) entity.record = next
    } catch (error) { if (error !== unchanged) throw error }
    finally { off() }
  }
}

/** Return false only on a definite miss; permission errors do not mean gone. */
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (error) { if (missing(error)) return false; throw error }
}

async function finishFooter(directory: string, tail: string, proof?: Footer): Promise<void> {
  const present = await exists(directory)
  const privateTail = process.platform !== 'win32' && await exists(tail)
  if (!present && !privateTail) return
  if (!proof || present && privateTail) throw new Refusal('unsafe-inventory')
  let path = privateTail ? tail : directory
  const lock = await verifyFooter(path, proof.directory, proof.lock)
  if (lock && process.platform !== 'win32' && !privateTail) {
    // A flock belongs to an inode, not its name. Move the verified lock-only
    // directory out of the active namespace before unlinking that inode.
    await rename(directory, tail)
    path = tail
  }
  if (lock) {
    if (!await verifyFooter(path, proof.directory, proof.lock)) throw new Refusal('unsafe-inventory')
    await unlink(join(path, 'session.lock'))
  }
  await verifyFooter(path, proof.directory)
  await rmdir(path)
}

/** The caller holds the official deletion reservation throughout. Unlike its
 * recursive delete(), unlink only individual files that passed the audit. */
async function erase(ctx: Context, store: Jsonl, target: Pending, entry: InventoryEntry | undefined,
    saveFooter: (proof: Footer) => Promise<void>): Promise<void> {
  const { id, header } = target
  if (ctx.agents.get(id) || ctx.sessions.get(id)) {
    throw new Refusal('busy')
  }
  const current = await ctx.sessionPersistence.stat(id)
  if (current && (!entry || !same(current.header, header))) throw new Refusal('changed-tree')
  const directory = artifactDirectory(store.root, header)
  // Unlike encoded Session ids, this sibling name contains a literal '~p'.
  // It is not DSH's deletion-residue namespace (which list() recursively removes).
  const lockTail = join(dirname(directory), `~purger-${createHash('sha256').update(id).digest('hex')}`)
  let proof = target.footer
  if (entry) {
    if (!same(entry.header, header) || entry.unpublished) throw new Refusal('changed-tree')
    if (!current?.location || current.location.kind !== 'jsonl') throw new Refusal('changed-tree')
    assertInventoryLocation(entry, current.location.path)
    if (proof && proof.directory !== entry.directoryIdentity) throw new Refusal('changed-tree')
    if (process.platform !== 'win32' && await exists(lockTail)) throw new Refusal('unsafe-inventory')
    for (const name of entry.files) await verifyInventoryFile(entry, name)
    const primary = entry.files.find(name => join(entry.directory, name) === entry.location)
    if (!primary) throw new Refusal('changed-tree')
    // Keep the primary header until all older generations have gone. Leave
    // the lock inode in place until no log can be opened under it.
    for (const name of entry.files) if (name !== primary && name !== 'session.lock') await unlink(await verifyInventoryFile(entry, name))
    const lock = entry.revisions.get('session.lock')?.split(':').slice(0, 3).join(':')
    if (proof && proof.lock !== lock) throw new Refusal('changed-tree')
    if (!proof) {
      proof = { directory: entry.directoryIdentity, ...(lock ? { lock } : {}) }
      await saveFooter(proof)
    }
    await unlink(await verifyInventoryFile(entry, primary))
    // Search must hear about the vanished log even if the directory footer fails.
    store.deletionOwner.forgetDeleted(id, entry.directory)
  }
  await finishFooter(directory, lockTail, proof)
  if (!entry) store.deletionOwner.forgetDeleted(id, directory)
  if (await ctx.sessionPersistence.stat(id)) throw new Refusal('changed-tree')
  const registry = ctx.workspaceRegistry
  await removeMembership(ctx, id)
  const known = raw(registry) as unknown as { headers: Map<SessionId, SessionHeader> }
  known.headers.delete(id)
  await ctx.storageDomain.get('session_projcache')?.table('sessions').delete(id)
  await registry.unpinSession(id)
  await registry.unarchiveSession(id)
}

/** Same leftovers location, but retry only verifiable records created by this port.
 * Preexisting bare IDs have no identity and are preserved, not replayed. */
async function queue(ctx: Context) {
  const folder = join(ctx.profileContext.home, name)
  const file = join(folder, 'leftovers.json')
  async function ordinaryFolder() {
    const stat = await lstat(folder)
    if (!stat.isDirectory() || stat.isSymbolicLink() || pathKey(await realpath(folder)) !== pathKey(folder)) throw new Refusal('unsupported-storage')
  }
  let items: QueueItem[] = []
  try {
    await ordinaryFolder()
    const info = await lstat(file, { bigint: true })
    // Same rule as the artifact check: only a known count above 1 proves the
    // queue file is shared; 0 means the filesystem does not report link counts.
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1n || info.size > 4n * 1024n * 1024n) throw new Refusal('unsupported-storage')
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(value)) throw new Refusal('invalid-leftovers')
    items = value.map((row: unknown): QueueItem => {
      if (typeof row === 'string') return row
      const candidate = row as Partial<Pending> | null
      const originalHeader = candidate?.header
      const header = originalHeader && !Object.hasOwn(originalHeader, 'delegationDepth')
        ? { ...originalHeader, delegationDepth: 0 } : originalHeader
      if (!candidate || !isSessionHeader(header) || candidate.id !== header.id) throw new Refusal('invalid-leftovers')
      const proof = candidate.footer
      const stamp = (s: unknown) => typeof s === 'string' && /^\d+:\d+:\d+$/.test(s)
      if (proof !== undefined && (!proof || !stamp(proof.directory) || (proof.lock !== undefined && !stamp(proof.lock)))) {
        throw new Refusal('invalid-leftovers')
      }
      return { id: header.id, header, ...(proof ? { footer: proof } : {}) }
    })
  } catch (error) { if (!missing(error)) throw error }
  async function save(next: QueueItem[]) {
    const contents = JSON.stringify(next)
    if (Buffer.byteLength(contents) > 4 * 1024 * 1024) throw new Refusal('invalid-leftovers')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await ordinaryFolder()
    const temporary = join(folder, `leftovers-${randomBytes(8).toString('hex')}.tmp`)
    const handle = await open(temporary, 'wx', 0o600)
    try {
      try { await handle.writeFile(contents); await handle.sync() }
      finally { await handle.close() }
      // Keep the already-flushed inode; Windows may briefly refuse replacement
      // while another reader has the destination open. Never delete the old queue.
      for (let attempt = 0; ; attempt++) {
        try { await rename(temporary, file); break }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? ''
          if (process.platform !== 'win32' || attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error
          await wait(Math.min(20 * 2 ** attempt, 200))
        }
      }
    } catch (error) {
      await unlink(temporary)
      throw error
    }
    items = next
  }
  const idOf = (row: QueueItem) => typeof row === 'string' ? row : row.id
  if (new Set(items.map(idOf)).size !== items.length) throw new Refusal('invalid-leftovers')
  return {
    list: () => items.filter((x): x is Pending => typeof x !== 'string'),
    remember: (rows: Pending[]) => {
      const replacements = new Map(rows.map(row => [row.id, row.header]))
      for (const item of items) {
        const next = replacements.get(idOf(item) as SessionId)
        if (next && (typeof item === 'string' || !same(item.header, next))) throw new Refusal('changed-tree')
      }
      return save([...items.filter(row => !replacements.has(idOf(row) as SessionId)), ...rows])
    },
    footer: (row: Pending, footer: Footer) => save(items.map(item => typeof item !== 'string' && item.id === row.id
      ? { ...item, footer } : item)),
    forget: (id: SessionId) => save(items.filter(row => idOf(row) !== id)),
  }
}

type Snapshot = Awaited<ReturnType<typeof inspectTree>>

/** Partition old and new identity records using only the edges in the saved
 * queue. Rebuilding retry groups from today's tree would extend consent. */
function queuedTrees(rows: Pending[]): Pending[][] {
  const saved = new Map(rows.map(row => [row.id, row]))
  const roots = rows.filter(({ header }) => !cascades(header) || !saved.has(header.parentSession!))
  const trees = roots.map(({ id }) => [...sessionDescendants(rows.map(row => row.header), id), id].map(key => saved.get(key)!))
  if (trees.reduce((size, tree) => size + tree.length, 0) !== rows.length) throw new Refusal('invalid-leftovers')
  return trees
}

function checkTree({ headers, files }: Snapshot, rows: Pending[], allowGone: boolean): void {
  const root = rows.at(-1)!.header
  if (root.origin === 'subagent' && root.parentSession && headers.has(root.parentSession)) throw new Refusal('subagent-owned')
  const saved = new Set(rows.map(row => row.id))
  for (const { id, header } of rows) {
    const actual = headers.get(id)
    if (actual ? !same(actual, header) : !allowGone) throw new Refusal('changed-tree')
    if (files.get(id)?.unpublished) throw new Refusal('changed-tree')
  }
  for (const h of headers.values()) {
    if (cascades(h) && saved.has(h.parentSession!) && !saved.has(h.id)) throw new Refusal('changed-tree')
  }
}

/** Use the registry's own configured stop deadline, but do not proceed with
 * any removal after a listener rejection or timeout. Already stopped work is
 * not restarted; the identity queue remains eligible for a later attempt. */
async function stopTree(ctx: Context, store: Jsonl, ids: SessionId[]): Promise<void> {
  const { deleteReleaseTimeoutMs: ms } = raw(ctx.workspaceRegistry) as unknown as { deleteReleaseTimeoutMs: number }
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Refusal('unsupported-storage')
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new AbortController()
  try {
    await Promise.race([
      (async () => {
        await ctx.parallel('workspace/session-stop', { sessionIds: ids })
        // Managed subagents are released by their owner on the event. The
        // Web controller can still own an open loop Agent after it settles.
        for (const id of ids.toReversed()) {
          limit.signal.throwIfAborted()
          await stopRoot(ctx, id, store, limit.signal)
        }
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { limit.abort(); reject(new Refusal('busy')) }, ms) }),
    ])
  } finally { clearTimeout(timer) }
}

export function apply(ctx: Context): void {
  let work: Promise<unknown> | undefined
  let disposed = false
  // A closed dialog or a plugin reload never authorizes a different tree.
  // Bound abandoned previews without a cleanup timer or persisted secrets.
  const previews = new Map<string, Pending[]>()
  async function execute(store: Jsonl, rows: Pending[], pending: Awaited<ReturnType<typeof queue>>, retry: boolean) {
    const root = rows.at(-1)!.id
    const ids = rows.map(row => row.id)
    const release = withTargets(ctx, store, ids)
    const reservations = new Map<SessionId, SessionDeletionReservation>()
    const reserve = async (id: SessionId) => {
      reservations.set(id, await reserving.run(id, () => ctx.sessionPersistence.reserveDeletion(id)))
    }
    const removed: SessionId[] = []
    try {
      const before = await inspectTree(ctx, store)
      checkTree(before, rows, retry)
      if (!retry) await pending.remember(rows)
      try {
        // Cold targets may belong to another process. Lock them before any
        // stop or archive side effect, then compare identities once more.
        for (const id of ids.toReversed()) {
          if (!ctx.agents.get(id) && !ctx.sessions.get(id)) await reserve(id)
        }
        const admitted = await inspectTree(ctx, store)
        checkTree(admitted, rows, retry)
        const liveIds = ids.toReversed().filter(id => admitted.headers.has(id))
        if (liveIds.length) await stopTree(ctx, store, liveIds)
        for (const id of ids.toReversed()) {
          if (ctx.agents.get(id) || ctx.sessions.get(id)) throw new Refusal('busy')
          if (!reservations.has(id)) await reserve(id)
        }
        const locked = await inspectTree(ctx, store)
        checkTree(locked, rows, true)
        if (locked.headers.has(root) && !ctx.workspaceRegistry.archivedSessionIds.includes(root)) {
          await ctx.workspaceRegistry.archiveSession(root)
        }
        for (const row of rows) {
          // Stop on a failure: no ancestor may be deleted ahead of a child.
          await erase(ctx, store, row, locked.files.get(row.id), proof => pending.footer(row, proof))
          await pending.forget(row.id)
          removed.push(row.id)
        }
      } catch (error) {
        ctx.logger.warn('session-purger: confirmed cleanup pending: %s', String(error))
      }
      return { ok: true, removed, leftover: ids.slice(removed.length), subagents: rows.length - 1 }
    } finally {
      try { await Promise.all([...reservations.values()].map(item => item.release())) }
      finally {
        await release()
        // This is a notification, not a deletion veto. Report only completed
        // members, once per tree, root first as on the native operation.
        if (removed.length) ctx.parallel('workspace/session-deleted', { sessionIds: removed.toReversed() })
          .catch(error => ctx.logger.warn('session-purger: deletion observer failed: %s', String(error)))
      }
    }
  }

  async function retry() {
    const pending = await queue(ctx)
    const trees = queuedTrees(pending.list())
    if (!trees.length) return
    const store = await nativeJsonl(ctx)
    for (const tree of trees) {
      try { await execute(store, tree, pending, true) }
      catch (error) { ctx.logger.warn('session-purger: cleanup still pending: %s', String(error)) }
    }
  }

  async function purge(id: SessionId, preview: boolean, token: unknown) {
    const store = await nativeJsonl(ctx)
    if (!preview) {
      const rows = typeof token === 'string' ? previews.get(token) : undefined
      if (!rows || rows.at(-1)?.id !== id) throw new Refusal('invalid-confirmation')
      previews.delete(token as string)
      return execute(store, rows, await queue(ctx), false)
    }
    const state = await inspectTree(ctx, store)
    if (!state.headers.has(id)) throw new Refusal('not-found')
    const rows = [...sessionDescendants(state.headers.values(), id), id].map(id => {
      const header = state.headers.get(id)!
      // The physical v4 header normalizes a missing root depth to zero. Save
      // it in that form even when the target is still live-only.
      return { id, header: { ...header, delegationDepth: header.delegationDepth ?? 0 } }
    })
    checkTree(state, rows, false)
    const confirmation = randomBytes(24).toString('hex')
    if (previews.size >= 64) previews.delete(previews.keys().next().value!)
    previews.set(confirmation, rows)
    return { ok: true, dryRun: true, subagents: rows.length - 1, confirmation }
  }

  ctx.effect(() => {
    work = retry().catch(error => ctx.logger.warn('session-purger: startup cleanup not run: %s', String(error))).finally(() => { work = undefined })
    return async () => { disposed = true; await work }
  }, 'session-purger startup cleanup')
  ctx.effect(() => ctx.connection.fetch.register({
    path: ENDPOINT,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
      if (request.headers.get(REQUEST_HEADER) !== '1' || request.headers.get('sec-fetch-site') === 'cross-site'
        || request.headers.get('content-type')?.split(';')[0] !== 'application/json') return reply({ ok: false, reason: 'forbidden' }, 403)
      let body: { sessionId?: unknown; dryRun?: unknown; confirmation?: unknown }
      try {
        const text = await request.text()
        if (text.length > 2048) throw Error()
        body = JSON.parse(text) as typeof body
      } catch { return reply({ ok: false, reason: 'invalid-id' }, 400) }
      if (typeof body?.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 200) return reply({ ok: false, reason: 'invalid-id' }, 400)
      if (disposed || work !== undefined) return reply({ ok: false, reason: 'busy' }, 409)
      const task = purge(body.sessionId as SessionId, body.dryRun === true, body.confirmation)
      work = task.then(() => {}, () => {})
      try { return reply(await task) }
      catch (error) {
        const reason = error instanceof Refusal ? error.reason : 'internal'
        ctx.logger.warn('session-purger: %s', String(error))
        return reply({ ok: false, reason }, 409)
      } finally { work = undefined }
    },
  }), 'session-purger endpoint')
}
