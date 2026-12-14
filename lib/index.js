/** Original archive → stop → delete flow, using the stock 0.3.0-rc.1 services. */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog';
import { assertInventoryLocation, inventory, isSessionHeader, verifyInventoryFile } from './inventory.js';
export const name = 'dsh-session-purger';
export const inject = ['connection', 'profileContext', 'agents', 'sessions', 'subagents', 'sessionPersistence', 'storageDomain', 'workspaceRegistry'];
export const ENDPOINT = '/api/dsh-session-purger/purge';
export const REQUEST_HEADER = 'x-dsh-session-purger';
const original = Symbol.for('cordis.original');
const effect = Symbol.for('cordis.effect');
const raw = (value) => value[original] ?? value;
const missing = (error) => error?.code === 'ENOENT';
// Two different foldings: a filesystem path compares the way the host does
// (Windows folds case, POSIX does not), while a Session id is an opaque brand
// the host never folds. Using one rule for both would either merge two distinct
// POSIX paths or let two case-variant ids collide.
const foldsCase = process.platform === 'win32';
const pathKey = (path) => foldsCase ? path.toLowerCase() : path;
const key = (id) => id;
class Refusal extends Error {
    reason;
    constructor(reason, message = reason) {
        super(message);
        this.reason = reason;
    }
}
const identity = (header) => [header.id, header.createdAt, header.cwd, header.origin, header.parentSession];
const same = (a, b) => JSON.stringify(identity(a)) === JSON.stringify(identity(b));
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
export const cascades = (h) => (h.origin === 'subagent' || h.origin === 'side') && h.parentSession !== undefined;
/** One target tree, deepest first; forks and rewind sessions are not children. */
export function sessionDescendants(headers, parent) {
    const byParent = new Map();
    for (const h of headers)
        if (cascades(h)) {
            const children = byParent.get(h.parentSession) ?? [];
            children.push(h.id);
            byParent.set(h.parentSession, children);
        }
    const stack = [parent], result = [], seen = new Set();
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
        if (seen.has(id))
            throw new Refusal('invalid-tree');
        seen.add(id);
        result.push(id);
        for (const child of byParent.get(id) ?? [])
            stack.push(child);
    }
    return result.reverse().slice(0, -1);
}
async function nativeJsonl(ctx) {
    const store = raw(ctx.sessionPersistence);
    const home = ctx.profileContext.home;
    // This port is limited to the native local JSONL backend: whatever the host
    // exposes must be the shape this plugin knows how to take apart safely.
    if (!isAbsolute(home) || !store.tracker || !(store.tracker.writers instanceof Map)
        || typeof store.acquireWriteLease !== 'function' || typeof store.root !== 'string' || pathKey(store.root) !== pathKey(join(home, 'sessions'))
        || !['zstd', 'none'].includes(store.compression) || pathKey(await realpath(home)) !== pathKey(home))
        throw new Refusal('unsupported-storage');
    return store;
}
async function headersOf(ctx, files) {
    const headers = new Map();
    const remember = (header) => {
        const before = headers.get(header.id);
        if (before && !same(before, header))
            throw new Refusal('changed-tree');
        headers.set(header.id, header);
    };
    for (const item of files?.values() ?? [])
        remember(item.header);
    for (const row of await ctx.sessionPersistence.list()) {
        if (files && row.location) {
            const item = files.get(row.header.id);
            if (!item || row.location.kind !== 'jsonl')
                throw new Refusal('changed-tree');
            assertInventoryLocation(item, row.location.path);
        }
        remember(row.header);
    }
    for (const session of ctx.sessions.list())
        remember(session.header);
    return headers;
}
/** Temporarily gate only the IDs we are deleting, without replacing a Cordis service. */
function withTargets(ctx, store, ids) {
    const selected = new Set(ids.map(key));
    const blocked = (id) => selected.has(key(id));
    const blockedHeader = (h) => blocked(h.id) || (cascades(h) && blocked(h.parentSession));
    const releases = [];
    function guard(target, method, deny) {
        const instance = target;
        const fn = instance[method], previous = Object.getOwnPropertyDescriptor(target, method);
        if (typeof fn !== 'function')
            throw new Refusal('unsupported-storage');
        function guarded(arg, ...rest) {
            if (deny(arg))
                throw new Refusal('busy');
            return Reflect.apply(fn, this, [arg, ...rest]);
        }
        Object.defineProperty(target, method, { configurable: true, writable: true, value: guarded });
        releases.push(() => {
            if (instance[method] !== guarded)
                return;
            if (previous)
                Object.defineProperty(target, method, previous);
            else
                Reflect.deleteProperty(target, method);
        });
    }
    const release = () => { for (const undo of releases.reverse())
        void undo(); };
    try {
        guard(store.tracker, 'registerCreated', blockedHeader);
        guard(store.tracker, 'claimWrite', blocked);
        guard(raw(ctx.sessions), 'enter', (session) => blockedHeader(session.header));
        return release;
    }
    catch (error) {
        release();
        throw error;
    }
}
/** 0.3.0-rc.1 does not return the owner handle from agents.get(). Use only the
 * exact native lifecycle effect, identified by the Agent's own scope metadata. */
function ownerEffect(ctx, agent, writer) {
    const native = raw(agent);
    const scope = native.scope?.rawDispose;
    const child = scope?.[effect];
    const parent = native.ctx.fiber.parent.fiber;
    if (!scope || !child || scope !== native.ctx.fiber.dispose || !parent._disposables)
        return undefined;
    if (writer !== undefined && native.session.data?.handle !== writer)
        return undefined;
    const matches = (fiber, label) => [...fiber._disposables ?? []].filter(fn => fn[effect]?.label === label);
    const exact = matches(parent, `agentLoop.scope(${agent.id})`).find(fn => fn[effect]?.children?.includes(child));
    if (!exact)
        return undefined;
    const fibers = new Set();
    const root = ctx[Symbol.for('cordis.root')];
    if (root)
        fibers.add(root.fiber);
    for (const runtime of ctx.registry.values())
        for (const fiber of runtime.fibers)
            fibers.add(fiber);
    const owners = [...fibers].flatMap(fiber => matches(fiber, `agentLoop.lifecycle(${agent.id})`));
    return owners.length === 1 ? owners[0] : undefined;
}
async function stopRoot(ctx, id, store) {
    const agent = ctx.agents.get(id);
    const writer = store.tracker.writers.get(id);
    if (!agent || writer === null)
        return;
    const owner = ownerEffect(ctx, agent, writer);
    if (!owner)
        return; // Unsupported/in-flight owner stays on the original retry path.
    if (writer?.closeCompletion === undefined && writer !== undefined) {
        await writer.drainLive();
        await writer.flush();
    }
    await owner();
}
/** Stock detachSession would also prune unrelated filtered members. */
async function removeMembership(ctx, id) {
    const table = ctx.storageDomain.get('workspace')?.table('workspaces');
    if (!table)
        throw new Refusal('unsupported-storage');
    const unchanged = new Error('already detached');
    for (const workspace of ctx.workspaceRegistry.list()) {
        if (!table.get(workspace.id)?.sessionIds.includes(id))
            continue;
        const entity = raw(workspace);
        if (!Object.getOwnPropertyDescriptor(entity, 'record')?.writable)
            throw new Refusal('unsupported-storage');
        let written;
        const off = ctx.on('domain/changed', event => {
            if (!written || event.domain !== 'workspace' || event.table !== 'workspaces'
                || event.key !== workspace.id || event.operation !== 'put' || event.value !== written)
                return;
            entity.record = written;
            Object.assign(event, { value: { ...written, sessionIds: [...workspace.sessionIds] } });
        }, { prepend: true });
        try {
            const next = await table.update(workspace.id, raw => {
                const row = raw;
                if (!row.sessionIds.includes(id))
                    throw unchanged;
                return written = { ...row, sessionIds: row.sessionIds.filter(value => value !== id), updatedAt: new Date().toISOString() };
            });
            if (entity.record !== next && table.get(workspace.id) === next)
                entity.record = next;
        }
        catch (error) {
            if (error !== unchanged)
                throw error;
        }
        finally {
            off();
        }
    }
}
async function erase(ctx, store, target, entry) {
    const { id, header } = target;
    if (ctx.agents.get(id) || ctx.sessions.get(id) || [...store.tracker.writers.keys()].some(candidate => key(candidate) === key(id))) {
        throw new Refusal('busy');
    }
    const current = await ctx.sessionPersistence.stat(id);
    if (current && !same(current.header, header))
        throw new Refusal('changed-tree');
    if (entry) {
        if (!same(entry.header, header) || entry.unpublished)
            throw new Refusal('changed-tree');
        if (!current?.location || current.location.kind !== 'jsonl')
            throw new Refusal('changed-tree');
        assertInventoryLocation(entry, current.location.path);
        const lease = await store.acquireWriteLease(header);
        try {
            for (const name of entry.files)
                await verifyInventoryFile(entry, name);
            // Keep the primary header until the other generations are gone, so a
            // partial removal preserves the identifiability of the next retry.
            const primary = entry.files.find(name => join(entry.directory, name) === entry.location);
            for (const name of entry.files)
                if (name !== primary)
                    await unlink(await verifyInventoryFile(entry, name));
            if (primary !== undefined)
                await unlink(await verifyInventoryFile(entry, primary));
            await rmdir(entry.directory);
        }
        finally {
            await lease.release();
        }
    }
    if (await ctx.sessionPersistence.stat(id))
        throw new Refusal('busy');
    const registry = ctx.workspaceRegistry;
    await removeMembership(ctx, id);
    const known = raw(registry);
    known.headers?.delete(id);
    known.sessionPaths?.delete(id);
    await ctx.storageDomain.get('session_projcache')?.table('sessions').delete(id);
    await registry.unpinSession(id);
    await registry.unarchiveSession(id);
}
/** Same leftovers location, but retry only verifiable records created by this port.
 * Preexisting bare IDs have no identity and are preserved, not replayed. */
async function queue(ctx) {
    const folder = join(ctx.profileContext.home, name);
    const file = join(folder, 'leftovers.json');
    async function ordinaryFolder() {
        const stat = await lstat(folder);
        if (!stat.isDirectory() || stat.isSymbolicLink() || pathKey(await realpath(folder)) !== pathKey(folder))
            throw new Refusal('unsupported-storage');
    }
    let items = [];
    try {
        await ordinaryFolder();
        const info = await lstat(file, { bigint: true });
        // Same rule as the artifact check: only a known count above 1 proves the
        // queue file is shared; 0 means the filesystem does not report link counts.
        if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1n || info.size > 4n * 1024n * 1024n)
            throw new Refusal('unsupported-storage');
        const value = JSON.parse(await readFile(file, 'utf8'));
        if (!Array.isArray(value))
            throw new Refusal('invalid-leftovers');
        items = value.map((row) => {
            if (typeof row === 'string')
                return row;
            const candidate = row;
            if (!candidate || !isSessionHeader(candidate.header) || candidate.id !== candidate.header.id)
                throw new Refusal('invalid-leftovers');
            return { id: candidate.header.id, header: candidate.header };
        });
    }
    catch (error) {
        if (!missing(error))
            throw error;
    }
    async function save(next) {
        await mkdir(folder, { recursive: true });
        await ordinaryFolder();
        const temporary = join(folder, `leftovers-${randomBytes(8).toString('hex')}.tmp`);
        await writeFile(temporary, JSON.stringify(next), { flag: 'wx', flush: true });
        await rename(temporary, file);
        items = next;
    }
    const idOf = (row) => typeof row === 'string' ? row : row.id;
    return {
        list: () => items.filter((x) => typeof x !== 'string'),
        remember: (rows) => save([...items.filter(row => !rows.some(item => item.id === idOf(row))), ...rows]),
        forget: (id) => save(items.filter(row => idOf(row) !== id)),
    };
}
const filesOf = (store) => inventory(store.root, store.compression, sessionFormatCatalog);
export function apply(ctx) {
    let work;
    let disposed = false;
    async function retry() {
        const store = await nativeJsonl(ctx);
        const pending = await queue(ctx);
        const entries = pending.list();
        if (!entries.length)
            return;
        const release = withTargets(ctx, store, entries.map(x => x.id));
        try {
            const files = await filesOf(store);
            const headers = await headersOf(ctx, files);
            const queued = new Set(entries.map(x => x.id));
            const deferred = new Set();
            for (const entry of entries) {
                try {
                    // Do not delete a parent if a child failed or if a new, unconfirmed
                    // descendant appeared while the plugin was off.
                    const children = sessionDescendants(headers.values(), entry.id);
                    if (children.some(id => !queued.has(id) || deferred.has(id)))
                        throw new Refusal('changed-tree');
                    // A target can be live again on this boot: the client resumes the
                    // session it last showed, and a resumed Agent makes erase() refuse.
                    // Stop it the same way the interactive path does, before touching files.
                    for (const target of [...children, entry.id]) {
                        try {
                            await stopRoot(ctx, target, store);
                        }
                        catch (error) {
                            ctx.logger.warn('session-purger: retry stop incomplete: %s', String(error));
                        }
                    }
                    await erase(ctx, store, entry, files.get(entry.id));
                    await pending.forget(entry.id);
                }
                catch (error) {
                    deferred.add(entry.id);
                    ctx.logger.warn('session-purger: cleanup still pending: %s', String(error));
                }
            }
        }
        finally {
            await release();
        }
    }
    async function purge(id, preview) {
        const store = await nativeJsonl(ctx);
        const live = await headersOf(ctx);
        if (!live.has(id))
            throw new Refusal('not-found');
        const children = sessionDescendants(live.values(), id);
        if (preview)
            return { ok: true, dryRun: true, subagents: children.length };
        const ids = [...children, id];
        const release = withTargets(ctx, store, ids);
        try {
            const audit = await filesOf(store);
            const actual = await headersOf(ctx, audit);
            const initial = ids.map(id => live.get(id));
            const current = [...sessionDescendants(actual.values(), id), id];
            if (JSON.stringify([...current].sort()) !== JSON.stringify([...ids].sort())
                || initial.some(h => !actual.has(h.id) || !same(h, actual.get(h.id))))
                throw new Refusal('changed-tree');
            const seen = new Set();
            for (const h of actual.values()) {
                if (!ids.some(id => key(id) === key(h.id)))
                    continue;
                if (seen.has(key(h.id)))
                    throw new Refusal('changed-tree');
                seen.add(key(h.id));
            }
            const pending = await queue(ctx);
            // Archive/stop the requested tree before touching any file, as in v0.3.4.
            await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true });
            for (const child of children)
                await ctx.parallel('workspace/session-stop', { sessionId: child });
            const rootAgent = ctx.agents.get(id);
            if (rootAgent) {
                // The native manager only unblocks a drained root on Agent disposal.
                // Still take the exact root owner down if one descendant drain fails.
                try {
                    await ctx.subagents.drainDescendants([rootAgent]);
                }
                catch (error) {
                    ctx.logger.warn('session-purger: subagent stop incomplete: %s', String(error));
                }
            }
            for (const target of ids) {
                try {
                    await stopRoot(ctx, target, store);
                }
                catch (error) {
                    ctx.logger.warn('session-purger: native stop incomplete: %s', String(error));
                }
            }
            // Closing writers can publish a log that previously only existed in memory.
            const closed = await filesOf(store);
            const final = await headersOf(ctx, closed);
            for (const header of final.values())
                if (cascades(header)
                    && ids.includes(header.parentSession) && !ids.includes(header.id))
                    throw new Refusal('changed-tree');
            const targets = initial.map(header => ({ id: header.id, header }));
            await pending.remember(targets);
            const removed = [], leftover = [];
            for (const target of targets) {
                try {
                    // Leave the parent archived until every selected child has cleared.
                    if (target.id === id && leftover.length)
                        throw new Refusal('busy');
                    await erase(ctx, store, target, closed.get(target.id));
                    await pending.forget(target.id);
                    removed.push(target.id);
                }
                catch (error) {
                    leftover.push(target.id);
                    ctx.logger.warn('session-purger: queued for retry: %s', String(error));
                }
            }
            return { ok: true, removed, leftover, subagents: children.length };
        }
        finally {
            await release();
        }
    }
    ctx.effect(() => {
        work = retry().catch(error => ctx.logger.warn('session-purger: startup cleanup not run: %s', String(error))).finally(() => { work = undefined; });
        return async () => { disposed = true; await work; };
    }, 'session-purger startup cleanup');
    ctx.effect(() => ctx.connection.fetch.register({
        path: ENDPOINT,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
            const reply = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
            if (request.headers.get(REQUEST_HEADER) !== '1' || request.headers.get('sec-fetch-site') === 'cross-site'
                || request.headers.get('content-type')?.split(';')[0] !== 'application/json')
                return reply({ ok: false, reason: 'forbidden' }, 403);
            let body;
            try {
                const text = await request.text();
                if (text.length > 2048)
                    throw Error();
                body = JSON.parse(text);
            }
            catch {
                return reply({ ok: false, reason: 'invalid-id' }, 400);
            }
            if (typeof body?.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 200)
                return reply({ ok: false, reason: 'invalid-id' }, 400);
            if (disposed || work !== undefined)
                return reply({ ok: false, reason: 'busy' }, 409);
            const task = purge(body.sessionId, body.dryRun === true);
            work = task.then(() => { }, () => { });
            try {
                return reply(await task);
            }
            catch (error) {
                const reason = error instanceof Refusal ? error.reason : 'internal';
                ctx.logger.warn('session-purger: %s', String(error));
                return reply({ ok: false, reason }, 409);
            }
            finally {
                work = undefined;
            }
        },
    }), 'session-purger endpoint');
}
