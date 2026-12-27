/** Read-only audit of recognized DSH JSONL generations and their physical identities. */
import type { BigIntStats } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { constants, zstdDecompressSync } from 'node:zlib'
import type { SessionHeader } from '@deepseek-ai/dsh-session'

export type JsonlCompression = 'zstd' | 'none'
export interface JsonlCatalog {
  readonly currentVersion: number
  readHeader(value: unknown): { readonly status: string; readonly storedVersion?: number; readonly header?: unknown }
}

export interface InventoryEntry {
  readonly header: SessionHeader
  readonly directory: string
  /** Canonical path of the highest physical generation, as returned by official list/stat. */
  readonly location: string
  /** Verified names, not paths: all retained generations and an optional empty old lock. */
  readonly files: readonly string[]
  /** Recognized unpublished official residue makes this directory ineligible to move. */
  readonly unpublished?: true
  readonly revisions: ReadonlyMap<string, string>
  readonly directoryIdentity: string
}

const FORMAT = 4
const LOCK_FILE = 'session.lock'
const MKDIR_TEMP = /^\.dsh-mkdir-[a-zA-Z0-9]{6}$/
const MAX_HEADER = 128 * 1024
const windows = process.platform === 'win32'
/** Filesystem paths compare the way the host does; Session ids never fold. */
const pathKey = (s: string): string => windows ? s.toLowerCase() : s
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const ENOENT = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === 'ENOENT'
const identity = (s: BigIntStats): string => `${s.dev}:${s.ino}:${s.birthtimeNs}`
const revision = (s: BigIntStats): string => `${identity(s)}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`

/** Match the released backend's UTF-16 escaping, without using an internal TS subpath. */
function escapedSegment(value: string): string {
  if (value === '.') return '~002E'
  if (value === '..') return '~002E~002E'
  return escapeUnits(value)
}

function escapeUnits(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, c => `~${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)
}

function projectKey(cwd: string | undefined): string {
  if (cwd === undefined) return '_no-cwd'
  // Separators collapse BEFORE escaping. The official readable slug is bounded.
  const slug = escapeUnits(cwd.replace(/[\\/:]+/g, '-')).replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** Canonical layout, including the directory of a queue entry whose header disappeared. */
export const artifactDirectory = (root: string, h: SessionHeader): string =>
  join(root, projectKey(h.cwd), escapedSegment(h.id))

function nameVersion(name: string, compression: JsonlCompression): number | undefined {
  const match = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/.exec(name)
  if (match === null || (match[2] !== undefined) !== (compression === 'zstd')) return undefined
  const value = Number(match[1] ?? 0)
  return Number.isSafeInteger(value) ? value : undefined
}

function directoryPath(input: string): string {
  if (!isAbsolute(input)) throw Error('JSONL inventory requires an absolute root')
  const dir = resolve(input)
  if (windows && !/^[A-Za-z]:\\$/.test(parse(dir).root)) throw Error('JSONL inventory requires a local drive path')
  if (dir === parse(dir).root) throw Error('JSONL inventory will not inspect a filesystem root')
  return dir
}

/** Check every component, not just the final path. A junction to an in-root target is still a junction. */
async function directoryStats(path: string): Promise<BigIntStats> {
  const root = parse(path).root
  const chain: string[] = []
  for (let at = path; at !== root; at = dirname(at)) chain.unshift(at)
  let last: BigIntStats | undefined
  for (const at of chain) {
    last = await lstat(at, { bigint: true })
    if (!last.isDirectory() || last.isSymbolicLink() || last.ino === 0n) {
      throw Error(`not an ordinary JSONL directory: ${at}`)
    }
  }
  if (last === undefined) last = await lstat(root, { bigint: true })
  if (!last.isDirectory() || last.isSymbolicLink() || pathKey(await realpath(path)) !== pathKey(path)) {
    throw Error(`JSONL path resolves through an alias: ${path}`)
  }
  return last
}

async function privateFile(path: string): Promise<BigIntStats> {
  const s = await lstat(path, { bigint: true })
  // A second hard link means another name can mutate this artifact behind our
  // back, so refuse it. Windows reports 0 when a filesystem does not track link
  // counts, which is not evidence of sharing; only a known count above 1 is.
  if (!s.isFile() || s.isSymbolicLink() || s.nlink > 1n || s.ino === 0n) {
    throw Error(`not a private JSONL file: ${path}`)
  }
  return s
}

/** Byte end of the first complete frame; require DSH's checksummed encoding. */
function frameEnd(bytes: Buffer): number {
  if (bytes.length < 6 || bytes.readUInt32LE(0) !== 0xfd2fb528) throw Error('expected a Zstandard header frame')
  const d = bytes.readUInt8(4)
  if ((d & 0x1c) !== 4) throw Error('missing checksum or reserved Zstandard descriptor bit')
  const singleSegment = (d & 0x20) !== 0
  const contentSizeFlag = d >>> 6
  const dictionaryFlag = d & 3
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  const contentBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
  let end = 5 + (singleSegment ? 0 : 1) + dictionaryBytes + contentBytes
  for (;;) {
    if (end + 3 > bytes.length) throw Error('oversized or incomplete Zstandard header frame')
    const block = bytes.readUIntLE(end, 3)
    const kind = (block >>> 1) & 3
    if (kind === 3) throw Error('invalid Zstandard block type')
    end += 3 + (kind === 1 ? 1 : block >>> 3)
    if ((block & 1) !== 0) break
  }
  if (end + 4 > bytes.length) throw Error('oversized or incomplete Zstandard header checksum')
  return end + 4
}

async function rawHeader(path: string, initial: BigIntStats, compression: JsonlCompression): Promise<unknown> {
  const handle = await open(path, 'r')
  try {
    const opened = await handle.stat({ bigint: true })
    if (identity(initial) !== identity(opened) || opened.size < initial.size) throw Error('file changed before read')
    const buffer = Buffer.allocUnsafe(Math.min(MAX_HEADER, Number(initial.size)))
    let read = 0
    while (read < buffer.length) {
      const chunk = await handle.read(buffer, read, buffer.length - read, read)
      if (chunk.bytesRead === 0) break
      read += chunk.bytesRead
    }
    const bytes = buffer.subarray(0, read)
    const plain = compression === 'none' ? bytes : zstdDecompressSync(bytes.subarray(0, frameEnd(bytes)), {
      maxOutputLength: MAX_HEADER,
      // The shipped streaming encoder advertises the default 2 MiB window
      // even for a one-line frame. Keep the decompressed byte cap separate.
      params: { [constants.ZSTD_d_windowLogMax]: 23 },
    })
    const newline = plain.indexOf(0x0a)
    if (newline <= 0 || (compression === 'zstd' && newline !== plain.length - 1)) throw Error('incomplete or invalid header line')
    const header: unknown = JSON.parse(utf8.decode(plain.subarray(0, newline)))
    if (typeof header !== 'object' || header === null || Array.isArray(header)
      || Object.hasOwn(header, 'sandboxMode') || Object.hasOwn(header, 'approvalPolicy')) throw Error('unsupported physical header')
    const observed = await privateFile(path)
    if (identity(initial) !== identity(observed) || observed.size < initial.size) throw Error('file changed while reading')
    return header
  } catch (cause) {
    throw Error(`cannot audit JSONL header ${path}: ${String(cause)}`, { cause })
  } finally {
    await handle.close()
  }
}

const safeCount = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

export function isSessionHeader(value: unknown): value is SessionHeader {
  if (typeof value !== 'object' || value === null) return false
  const h = value as Record<string, unknown>
  return h.version === FORMAT && typeof h.id === 'string' && h.id.length > 0 && safeCount(h.createdAt)
    && typeof h.isSeeded === 'boolean' && safeCount(h.delegationDepth)
    && (h.cwd === undefined || (typeof h.cwd === 'string' && isAbsolute(h.cwd)))
    && (h.parentSession === undefined || (typeof h.parentSession === 'string' && h.parentSession.length > 0))
    && (h.origin === undefined || h.origin === 'subagent' || h.origin === 'side' || h.origin === 'rewind')
    && (h.origin !== 'subagent' || h.parentSession !== undefined)
    && (h.agentPreset === undefined || typeof h.agentPreset === 'string')
}

function sameIdentity(a: SessionHeader, b: SessionHeader): boolean {
  return a.id === b.id && a.createdAt === b.createdAt && a.cwd === b.cwd && a.origin === b.origin
    && a.parentSession === b.parentSession && a.isSeeded === b.isSeeded && a.delegationDepth === b.delegationDepth
}

/** Assert against the official snapshot before treating an audit result as the selected artifact. */
export function assertInventoryLocation(entry: InventoryEntry, officialPath: string): void {
  if (!isAbsolute(officialPath) || pathKey(resolve(officialPath)) !== pathKey(entry.location)) {
    throw Error(`official JSONL location differs from inventory for ${entry.header.id}`)
  }
}

/** Revalidate one approved file immediately before its caller unlinks it under the held lease. */
export async function verifyInventoryFile(entry: InventoryEntry, name: string): Promise<string> {
  if (basename(name) !== name || !entry.revisions.has(name)) throw Error('file is not in the JSONL inventory')
  if (identity(await directoryStats(directoryPath(entry.directory))) !== entry.directoryIdentity) throw Error('session directory changed')
  const file = join(entry.directory, name)
  if (entry.revisions.get(name) !== revision(await privateFile(file))) throw Error(`session artifact changed: ${file}`)
  return file
}

/** Verify the terminal directory even after its last identifying header was
 * removed. No unknown file is ever adopted into this operation. */
export async function verifyFooter(path: string, directory: string, lock?: string): Promise<boolean> {
  if (identity(await directoryStats(directoryPath(path))) !== directory) throw Error('session directory changed')
  const names = await readdir(path)
  if (!names.length) return false
  if (names.length !== 1 || names[0] !== LOCK_FILE || !lock) throw Error('unexpected session directory contents')
  const s = await privateFile(join(path, LOCK_FILE))
  if (s.size !== 0n || identity(s) !== lock) throw Error('session lock identity changed')
  return true
}

/** Inspect all physical headers; official list() alone silently omits unreadable ones. */
export async function inventory(root: string, compression: JsonlCompression, catalog: JsonlCatalog): Promise<ReadonlyMap<string, InventoryEntry>> {
  if (catalog.currentVersion !== FORMAT) throw Error('unsupported JSONL catalog version')
  if (compression !== 'zstd' && compression !== 'none') throw Error('unsupported JSONL compression')
  const rootPath = directoryPath(root)
  let directories: string[]
  try {
    await directoryStats(rootPath)
    directories = await readdir(rootPath)
  } catch (error) {
    // Backend creates the root on first materialization. Validate the parent of
    // a truly missing root, but never treat a broken junction as a blank store.
    if (!ENOENT(error)) throw error
    await directoryStats(dirname(rootPath))
    try { await lstat(rootPath) } catch (retry) { if (ENOENT(retry)) return new Map(); throw retry }
    throw error
  }
  const entries = new Map<string, InventoryEntry>()
  const seen = new Set<string>()
  const currentName = compression === 'zstd' ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl'
  for (const project of directories.sort()) {
    const projectPath = join(rootPath, project)
    if (windows && MKDIR_TEMP.test(project) && (await readdirAfterChecking(projectPath)).length === 0) continue
    if (project !== '_no-cwd' && !/^--[a-zA-Z0-9._~-]{1,251}--$/.test(project)) throw Error(`unknown layout in sessions root: ${project}`)
    await directoryStats(projectPath)
    for (const idDir of (await readdir(projectPath)).sort()) {
      const directory = join(projectPath, idDir)
      const stamp = identity(await directoryStats(directory))
      // A flat legacy log, interrupted migration artifact or noncanonical
      // generation leaves ownership uncertain. Fail closed; don't delete it.
      const names = (await readdir(directory)).sort()
      if (windows && MKDIR_TEMP.test(idDir) && names.length === 0) continue
      let latest: { version: number; header: SessionHeader; location: string } | undefined
      const revisions = new Map<string, string>()
      let unpublished = false
      for (const name of names) {
        const filename = join(directory, name)
        const s = await privateFile(filename)
        revisions.set(name, revision(s))
        if (name === LOCK_FILE) {
          if (s.size !== 0n) throw Error(`not an ordinary old session lock: ${filename}`)
          continue
        }
        if (windows && name.startsWith(`${currentName}.`) && /^[0-9a-f]{12}\.tmp$/.test(name.slice(currentName.length + 1))) {
          // This is not a committed artifact. It must not block unrelated
          // sessions, but we neither adopt nor delete it in the target tree.
          unpublished = true
          continue
        }
        const version = nameVersion(name, compression)
        if (version === undefined || version > FORMAT) throw Error(`unknown JSONL generation: ${filename}`)
        const decoded = catalog.readHeader(await rawHeader(filename, s, compression))
        const header = decoded.header
        if (decoded.status !== (version === FORMAT ? 'current' : 'migration-required')
          || decoded.storedVersion !== version || !isSessionHeader(header)) throw Error(`invalid JSONL generation header: ${filename}`)
        const expected = join(artifactDirectory(rootPath, header), name)
        if (expected !== filename && (pathKey(expected) !== pathKey(filename) || await realpath(expected) !== await realpath(filename))) {
          throw Error(`JSONL header does not identify its file: ${filename}`)
        }
        if (latest !== undefined && !sameIdentity(latest.header, header)) throw Error(`JSONL generations disagree on session identity: ${directory}`)
        if (latest === undefined || version > latest.version) latest = { version, header, location: filename }
      }
      if (stamp !== identity(await directoryStats(directory))) throw Error(`JSONL directory changed during audit: ${directory}`)
      const after = (await readdir(directory)).sort()
      if (after.length !== names.length || after.some((name, i) => name !== names[i])) {
        throw Error(`JSONL artifacts changed during audit: ${directory}`)
      }
      // Official lease acquisition can leave an empty directory. A directory
      // without a supported header never becomes a deletion candidate.
      if (latest === undefined) continue
      const id = latest.header.id
      // A Session id is an opaque brand, never a path: it is compared verbatim
      // on every platform. Case-folding it would merge two distinct sessions on
      // a case-sensitive host; on a case-insensitive one the two cannot coexist
      // as separate directories in the first place.
      if (seen.has(id)) throw Error(`duplicate JSONL session ID: ${id}`)
      seen.add(id)
      entries.set(id, { header: latest.header, directory, location: latest.location,
        files: names.filter(name => name === LOCK_FILE || nameVersion(name, compression) !== undefined), revisions,
        directoryIdentity: stamp, ...(unpublished ? { unpublished: true } : {}) })
    }
  }
  return entries
}

async function readdirAfterChecking(path: string): Promise<string[]> {
  await directoryStats(path)
  return readdir(path)
}
