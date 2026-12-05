import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { ArchiveError, archiveMany, archiveMission, ARCHIVES_FOLDER } from '../lib/archive.js'

/**
 * Archiving a done mission: the folder leaves the reading path.
 *
 * These tests write real files in a temporary folder: the
 * move, the preserved content and the refusals are part of the contract.
 */
async function fixtures(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  return dir
}

const DONE = { key: 'MIS-42', state: 'done' }

test('a done mission moves under archives/, its content intact', async (t) => {
  const dir = await fixtures(t, {
    'MIS-42/mission.yml': 'key: MIS-42\nbranch: feat/mis-42\nbase: main\n',
    'MIS-42/journal.md': '# Journal — MIS-42\n',
    'MIS-42/checklist.md': '# Checklist — MIS-42\n',
  })

  const result = await archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE })

  assert.deepEqual(result, { key: 'MIS-42', folder: 'MIS-42', archived: 'missions/archives/MIS-42' })
  await assert.rejects(stat(join(dir, 'MIS-42')), { code: 'ENOENT' })
  assert.equal(
    await readFile(join(dir, ARCHIVES_FOLDER, 'MIS-42', 'journal.md'), 'utf8'),
    '# Journal — MIS-42\n',
  )
  assert.equal(
    await readFile(join(dir, ARCHIVES_FOLDER, 'MIS-42', 'checklist.md'), 'utf8'),
    '# Checklist — MIS-42\n',
  )
  assert.equal(
    await readFile(join(dir, ARCHIVES_FOLDER, 'MIS-42', 'mission.yml'), 'utf8'),
    'key: MIS-42\nbranch: feat/mis-42\nbase: main\n',
  )
})

test('the first archive creates archives/ beside the declared folders', async (t) => {
  const dir = await fixtures(t, { 'MIS-42/mission.yml': 'key: MIS-42\n' })

  await archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE })

  assert.deepEqual(await readdir(dir), [ARCHIVES_FOLDER])
  assert.deepEqual(await readdir(join(dir, ARCHIVES_FOLDER)), ['MIS-42'])
})

test('refuses a mission that is not done, without moving anything', async (t) => {
  const dir = await fixtures(t, { 'MIS-42/mission.yml': 'key: MIS-42\n' })

  await assert.rejects(
    archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: { key: 'MIS-42', state: 'in-review' } }),
    (error) => {
      assert.ok(error instanceof ArchiveError)
      assert.equal(error.status, 409)
      assert.match(error.message, /MIS-42 is not done/)
      return true
    },
  )
  assert.deepEqual(await readdir(dir), ['MIS-42'])
})

test('refuses an absent source folder', async (t) => {
  const dir = await fixtures(t)

  await assert.rejects(
    archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE }),
    (error) => {
      assert.equal(error.status, 409)
      assert.match(error.message, /mission folder MIS-42 is missing/)
      return true
    },
  )
  await assert.rejects(stat(join(dir, ARCHIVES_FOLDER)), { code: 'ENOENT' })
})

test('refuses a destination already taken by different content, without overwriting it', async (t) => {
  const dir = await fixtures(t, {
    'MIS-42/journal.md': 'nouveau\n',
    'MIS-42/fiche.md': '# Fiche — MIS-42\n',
    [join(ARCHIVES_FOLDER, 'MIS-42', 'journal.md')]: 'ancien\n',
  })

  await assert.rejects(
    archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE }),
    (error) => {
      assert.equal(error.status, 409)
      assert.match(error.message, /missions\/archives\/MIS-42 already exists: journal\.md differs/)
      return true
    },
  )
  assert.deepEqual((await readdir(join(dir, 'MIS-42'))).sort(), ['fiche.md', 'journal.md'])
  assert.equal(await readFile(join(dir, 'MIS-42', 'journal.md'), 'utf8'), 'nouveau\n')
  assert.equal(await readFile(join(dir, ARCHIVES_FOLDER, 'MIS-42', 'journal.md'), 'utf8'), 'ancien\n')
  assert.deepEqual(await readdir(join(dir, ARCHIVES_FOLDER, 'MIS-42')), ['journal.md'])
})

/*
 * An archived key can be declared again later: the old folder
 * then exists under archives/, reduced to its declaration. The gesture must succeed
 * without overwriting the old one and without duplicating the identical file.
 */
test('an existing archive folder welcomes the new archiving without losing anything', async (t) => {
  const declaration = 'key: MIS-42\nbranch: feat/mis-42\nbase: main\n'
  const dir = await fixtures(t, {
    'MIS-42/mission.yml': declaration,
    'MIS-42/journal.md': '# Journal — MIS-42\n',
    'MIS-42/checklist.md': '# Checklist — MIS-42\n',
    [join(ARCHIVES_FOLDER, 'MIS-42', 'mission.yml')]: declaration,
  })

  const result = await archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE })

  assert.deepEqual(result, { key: 'MIS-42', folder: 'MIS-42', archived: 'missions/archives/MIS-42' })
  await assert.rejects(stat(join(dir, 'MIS-42')), { code: 'ENOENT' })
  assert.deepEqual((await readdir(join(dir, ARCHIVES_FOLDER, 'MIS-42'))).sort(), [
    'checklist.md',
    'journal.md',
    'mission.yml',
  ])
  assert.equal(await readFile(join(dir, ARCHIVES_FOLDER, 'MIS-42', 'mission.yml'), 'utf8'), declaration)
  assert.equal(
    await readFile(join(dir, ARCHIVES_FOLDER, 'MIS-42', 'journal.md'), 'utf8'),
    '# Journal — MIS-42\n',
  )
})

test('an almost empty archive folder welcomes the moved folder', async (t) => {
  const dir = await fixtures(t, {
    'MIS-42/mission.yml': 'key: MIS-42\n',
    [join(ARCHIVES_FOLDER, 'MIS-42', '.keep')]: '',
  })

  await archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE })

  assert.deepEqual((await readdir(join(dir, ARCHIVES_FOLDER, 'MIS-42'))).sort(), ['.keep', 'mission.yml'])
  await assert.rejects(stat(join(dir, 'MIS-42')), { code: 'ENOENT' })
})

test('a destination that is not a folder refuses the archiving', async (t) => {
  const dir = await fixtures(t, {
    'MIS-42/mission.yml': 'key: MIS-42\n',
    [join(ARCHIVES_FOLDER, 'MIS-42')]: 'not a folder\n',
  })

  await assert.rejects(
    archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE }),
    (error) => {
      assert.equal(error.status, 409)
      assert.match(error.message, /missions\/archives\/MIS-42 already exists and is not a folder/)
      return true
    },
  )
  assert.deepEqual(await readdir(join(dir, 'MIS-42')), ['mission.yml'])
})

test('the key is required and the folder does not leave missions/', async (t) => {
  const dir = await fixtures(t, { 'MIS-42/mission.yml': 'key: MIS-42\n' })

  await assert.rejects(
    archiveMission({ root: dir, key: '  ', folder: 'MIS-42', mission: DONE }),
    (error) => {
      assert.equal(error.status, 400)
      assert.match(error.message, /key is missing/)
      return true
    },
  )

  for (const folder of ['../MIS-42', 'a/b', 'archives']) {
    await assert.rejects(
      archiveMission({ root: dir, key: 'MIS-42', folder, mission: DONE }),
      (error) => {
        assert.equal(error.status, 409)
        assert.match(error.message, /invalid mission folder|archives folder cannot be archived/)
        return true
      },
    )
  }
  assert.deepEqual(await readdir(dir), ['MIS-42'])
})

test('two concurrent archivings: only one moves the mission', async (t) => {
  const dir = await fixtures(t, { 'MIS-42/mission.yml': 'key: MIS-42\n' })

  const results = await Promise.allSettled([
    archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE }),
    archiveMission({ root: dir, key: 'MIS-42', folder: 'MIS-42', mission: DONE }),
  ])

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  const refused = results.find((result) => result.status === 'rejected')
  assert.equal(refused.reason.status, 409)
  assert.deepEqual(await readdir(join(dir, ARCHIVES_FOLDER)), ['MIS-42'])
})

/*
 * Batch archiving: a list of folders, one answer per folder. A refusal
 * must hide neither the other refusals nor the successful archivings — the archiving
 * of a mission is independent of its neighbour's.
 */
test('archiveMany archives the done ones and refuses the others without stopping', async (t) => {
  const dir = await fixtures(t, {
    'MIS-42/mission.yml': 'key: MIS-42\n',
    'MIS-43/mission.yml': 'key: MIS-43\n',
  })

  const result = await archiveMany({
    root: dir,
    entries: [
      { key: 'MIS-42', folder: 'MIS-42', mission: DONE },
      { key: 'MIS-43', folder: 'MIS-43', mission: { key: 'MIS-43', state: 'open' } },
      { key: 'MIS-44', folder: 'MIS-44', mission: { key: 'MIS-44', state: 'done' } },
      { key: 'MIS-45', folder: 'archives', mission: { key: 'MIS-45', state: 'done' } },
    ],
  })

  assert.deepEqual(result.archived.map((entry) => entry.key), ['MIS-42'])
  assert.deepEqual(result.refused, [
    { key: 'MIS-43', error: 'MIS-43 is not done' },
    { key: 'MIS-44', error: 'mission folder MIS-44 is missing' },
    { key: 'MIS-45', error: 'the archives folder cannot be archived' },
  ])
  assert.deepEqual((await readdir(join(dir, ARCHIVES_FOLDER))).sort(), ['MIS-42'])
})

test('archiveMany of an empty list touches nothing', async (t) => {
  const dir = await fixtures(t, { 'MIS-42/mission.yml': 'key: MIS-42\n' })

  const result = await archiveMany({ root: dir, entries: [] })

  assert.deepEqual(result, { archived: [], refused: [] })
  assert.deepEqual(await readdir(dir), ['MIS-42'])
})

test('archiveMany propagates a machine failure, not a refusal', async (t) => {
  const dir = await fixtures(t, {})
  // A file in place of missions/: the creation of archives/ fails with
  // ENOTDIR — a disk failure, not a verdict on a mission.
  await writeFile(join(dir, 'file'), '')

  await assert.rejects(
    archiveMany({ root: join(dir, 'file'), entries: [{ key: 'MIS-42', folder: 'MIS-42', mission: DONE }] }),
    (error) => error.code === 'ENOTDIR' || error.code === 'EEXIST',
  )
})
