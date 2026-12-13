// No profile is opened. All filesystem fixtures live under this test's temp tree.
import assert from 'node:assert/strict'
import { appendFile, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { constants, zstdCompressSync } from 'node:zlib'

const { assertInventoryLocation, inventory, verifyInventoryFile } = await import(
  process.env.DSH_PURGER_TEST_SOURCE === '1' ? '../src/inventory.ts' : '../lib/inventory.js'
)

const fakeCatalog = {
  currentVersion: 4,
  readHeader(value) {
    if (value === null || typeof value !== 'object' || value.type !== 'session'
      || !Number.isSafeInteger(value.version) || value.version < 0 || value.version > 4) return { status: 'unsupported' }
    const { type, ...header } = value
    return { status: header.version === 4 ? 'current' : 'migration-required', storedVersion: header.version,
      header: { ...header, version: 4 } }
  },
}

async function fixture(run) {
  const tmp = await realpath(tmpdir())
  const base = await mkdtemp(join(tmp, 'session-purger-inventory-'))
  const root = join(base, 'sessions')
  await mkdir(root)
  try { return await run(root, base) }
  finally {
    assert.equal(dirname(base), tmp)
    assert.equal(await realpath(base), base)
    await rm(base, { recursive: true })
  }
}

const header = (id, version = 4, extras = {}) => ({ type: 'session', id, version, createdAt: 42, isSeeded: false, delegationDepth: 0, ...extras })
const generation = (version, compression = 'zstd') => `session${version === 0 ? '' : `.v${version}`}.jsonl${compression === 'zstd' ? '.zstd' : ''}`
const frame = bytes => zstdCompressSync(bytes, { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
const serialize = (value, compression) => {
  const line = `${JSON.stringify(value)}\n`
  return compression === 'zstd' ? frame(line) : Buffer.from(line)
}

async function log(root, value, compression = 'zstd', settings = {}) {
  const directory = join(root, settings.project ?? '_no-cwd', settings.dir ?? value.id)
  const path = join(directory, settings.name ?? generation(value.version, compression))
  await mkdir(directory, { recursive: true })
  await writeFile(path, settings.body ?? serialize(value, compression))
  return path
}

test('enumerates every retained generation and validates location and file revisions', () => fixture(async root => {
  const catalog = fakeCatalog
  const oldest = await log(root, header('alpha', 0), 'zstd')
  const newest = await log(root, header('alpha'), 'zstd', {
    // The audit reads only the independent physical header frame.
    body: Buffer.concat([serialize(header('alpha'), 'zstd'), frame('not interpreted as a header\n')]),
  })
  const legacyLock = join(dirname(oldest), 'session.lock')
  await writeFile(legacyLock, '')
  const expected = await readFile(newest)
  const audit = await inventory(root, 'zstd', catalog)
  const entry = audit.get('alpha')
  assert.deepEqual(entry.files, ['session.jsonl.zstd', 'session.lock', 'session.v4.jsonl.zstd'])
  assert.equal(entry.header.version, 4)
  assert.equal(entry.directory, dirname(oldest))
  assert.equal(entry.location, newest)
  assertInventoryLocation(entry, newest)
  assert.throws(() => assertInventoryLocation(entry, oldest), /location differs/)
  await assert.rejects(verifyInventoryFile(entry, '..\\session.jsonl.zstd'), /not in/)
  assert.equal(await verifyInventoryFile(entry, 'session.v4.jsonl.zstd'), newest)
  assert.equal(await verifyInventoryFile(entry, 'session.lock'), legacyLock)
  assert.deepEqual(await readFile(newest), expected)
  await appendFile(newest, 'late write')
  await assert.rejects(verifyInventoryFile(entry, 'session.v4.jsonl.zstd'), /changed/)
}))

test('reads plain JSONL and matches the Windows project slug and escaped ID', () => fixture(async root => {
  const id = 'escaped/~你😀'
  const dir = 'escaped~002F~007E~4F60~D83D~DE00'
  const cwd = process.platform === 'win32' ? 'D:\\Code\\项目 😀' : '/D/Code/项目 😀'
  const project = '--D-Code-~9879~76EE~0020~D83D~DE00--'
  const child = header(id, 4, { cwd, origin: 'subagent', parentSession: 'root', delegationDepth: 1 })
  const path = await log(root, child, 'none', { dir, project })
  const entries = await inventory(root, 'none', fakeCatalog)
  assert.equal(entries.get(id).location, path)
  assert.equal(entries.get(id).header.parentSession, 'root')
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /unknown JSONL generation/)
}))

test('treats a missing verified sessions root as empty', () => fixture(async (root, base) => {
  assert.equal((await inventory(root, 'zstd', fakeCatalog)).size, 0)
  assert.equal((await inventory(join(base, 'missing'), 'zstd', fakeCatalog)).size, 0)
  await assert.rejects(inventory('relative', 'zstd', fakeCatalog), /absolute root/)
  await assert.rejects(inventory(root, 'zstd', { ...fakeCatalog, currentVersion: 5 }), /catalog version/)
}))

test('refuses unreadable and inconsistent generations instead of skipping a descendant', () => fixture(async root => {
  await log(root, header('parent'))
  await log(root, header('child', 3, { origin: 'subagent', parentSession: 'parent', delegationDepth: 1 }))
  const path = await log(root, header('child', 4, { origin: 'subagent', parentSession: 'changed', delegationDepth: 1 }))
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /disagree/)
  const bad = serialize(header('child', 4, { origin: 'subagent', parentSession: 'parent', delegationDepth: 1 }), 'zstd')
  await writeFile(path, bad.subarray(0, -1))
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /checksum/)
  const corrupt = Buffer.from(bad); corrupt[corrupt.length - 1] ^= 1
  await writeFile(path, corrupt)
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /audit JSONL header/)
  await writeFile(path, serialize(header('child', 4, { origin: 'subagent', parentSession: 'parent', delegationDepth: 1 }), 'zstd'))
  assert.equal((await inventory(root, 'zstd', fakeCatalog)).size, 2)
  await log(root, header('different'), 'zstd', { dir: 'mismatch' })
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /does not identify its file/)
}))

test('refuses an unknown generation, old flat layout, and unknown persistence directories', async () => {
  await fixture(async root => {
    await log(root, header('alpha'))
    await log(root, header('alpha', 5))
    await assert.rejects(inventory(root, 'zstd', fakeCatalog), /unknown JSONL generation/)
  })
  await fixture(async root => {
    await mkdir(join(root, '_no-cwd'))
    await writeFile(join(root, '_no-cwd', 'legacy.jsonl'), '{}\n')
    await assert.rejects(inventory(root, 'none', fakeCatalog), /not an ordinary JSONL directory/)
  })
  await fixture(async root => {
    await mkdir(join(root, '.segments'))
    await assert.rejects(inventory(root, 'zstd', fakeCatalog), /unknown layout/)
  })
})

test('rejects duplicate session identities across independently valid projects', () => fixture(async root => {
  await log(root, header('same'))
  const cwd = process.platform === 'win32' ? 'D:\\Code' : '/D/Code'
  await log(root, header('same', 4, { cwd }), 'zstd', { project: '--D-Code--' })
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /duplicate JSONL session ID/)
}))

// A Session id is an opaque brand, never a path. Where the filesystem folds
// case, two ids differing only in case cannot both own a directory, so the
// audit must not invent a second entry for one artifact. On a case-sensitive
// host they are two genuinely distinct sessions and both must stay visible.
test('session identity is not folded by the path case rule', () => fixture(async root => {
  const cwd = process.platform === 'win32' ? 'D:\\Code' : '/D/Code'
  await log(root, header('Mixed', 4, { cwd }), 'zstd', { project: '--D-Code--' })
  if (process.platform === 'win32') {
    // The host cannot create a second directory that differs only in case, so
    // the only reachable state is the single entry already written.
    const entries = await inventory(root, 'zstd', fakeCatalog)
    assert.deepEqual([...entries.keys()], ['Mixed'])
    return
  }
  await log(root, header('mixed', 4, { cwd }), 'zstd', { project: '--D-Code--', dir: 'mixed' })
  const entries = await inventory(root, 'zstd', fakeCatalog)
  assert.deepEqual([...entries.keys()].sort(), ['Mixed', 'mixed'])
}))

test('does not adopt official unpublished Windows crash residue as a stored log', { skip: process.platform!=='win32' }, () => fixture(async root => {
  await log(root, header('unrelated'))
  await log(root, header('retained'))
  const residue='session.v4.jsonl.zstd.012345abcdef.tmp'
  const marker=join(root,'_no-cwd','retained',residue)
  await writeFile(marker,'partial data')
  await mkdir(join(root,'_no-cwd','unpublished'))
  await writeFile(join(root,'_no-cwd','unpublished',residue),'partial data')
  await mkdir(join(root,'.dsh-mkdir-A1b2C3'))
  await mkdir(join(root,'_no-cwd','.dsh-mkdir-xY34Aa'))
  const rows=await inventory(root,'zstd',fakeCatalog)
  assert.deepEqual([...rows.keys()],['retained','unrelated'])
  assert.equal(rows.get('retained').unpublished,true)
  assert(!rows.get('retained').files.includes(residue))
  assert.equal(rows.get('unrelated').unpublished,undefined)
  assert.equal(await readFile(marker,'utf8'),'partial data')
}))

test('refuses junctions and symlinks, including a junction in a root ancestor', () => fixture(async (root, base) => {
  const outside = join(base, 'outside')
  await mkdir(outside)
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(outside, join(root, '_no-cwd'), linkType)
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /not an ordinary JSONL directory/)
  const alias = join(base, 'alias')
  await symlink(root, alias, linkType)
  await assert.rejects(inventory(join(alias, 'missing'), 'zstd', fakeCatalog), /not an ordinary JSONL directory/)
}))

test('refuses hard-linked artifacts', () => fixture(async (root, base) => {
  const path = await log(root, header('linked'))
  await link(path, join(base, 'other-name'))
  await assert.rejects(inventory(root, 'zstd', fakeCatalog), /not a private JSONL file/)
}))

test('reads physical v0 through v4 headers with the installed official catalog', {
  skip: !process.env.DSH_PACKAGES && 'set DSH_PACKAGES to the installed runtime node_modules for catalog integration',
}, () => fixture(async root => {
  const packages = process.env.DSH_PACKAGES
  assert(isAbsolute(packages))
  const require = createRequire(join(packages, '__inventory_anchor__.cjs'))
  const { sessionFormatCatalog } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-format-catalog')).href)
  const historic = []
  for (const version of [0, 1, 2, 3]) {
    const { isSeeded, ...withoutSeeding } = header('format', version)
    const physical = version <= 1 ? withoutSeeding : { ...withoutSeeding, isSeeded }
    historic.push(await log(root, physical))
  }
  const current = await log(root, header('format'), 'zstd', {
    body: serialize(sessionFormatCatalog.encodeCurrentHeader({ id: 'format', version: 4, createdAt: 42, isSeeded: false,
      delegationDepth: 0 }, 0), 'zstd'),
  })
  const entry = (await inventory(root, 'zstd', sessionFormatCatalog)).get('format')
  assert.equal(entry.location, current)
  for (let version = 0; version < historic.length; version++) {
    assert.equal(await verifyInventoryFile(entry, generation(version)), historic[version])
  }
  await writeFile(historic[0], serialize(header('format', 4), 'zstd'))
  await assert.rejects(inventory(root, 'zstd', sessionFormatCatalog), /invalid JSONL generation header/)
}))
