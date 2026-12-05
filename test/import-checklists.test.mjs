import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { importChecklists } from '../tools/import-checklists.mjs'

/**
 * The migration of the old system's checklists: `checklist-manuelle.md` →
 * `checklist.md`, content copied as is, `mission.yml` reduced to the key created
 * when the folder has none.
 *
 * The tool runs once per workspace, but its contract reads here: never
 * overwriting, discovering only the folders that carry a checklist.
 */
async function fixtures(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'missions-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, content)
  }
  return root
}

test('imports a checklist into the mission folder, without touching the content', async (t) => {
  const source = await fixtures(t, {
    'EX-1184/checklist-manuelle.md': '# EX-1184 — Manual checklist\n\n- [x] Done. — *test*: `npm test`\n',
    'EX-1184/mission.md': '# A brief\n',
    'EX-999/notes.md': 'no checklist\n',
  })
  const dest = await fixtures(t, {})

  const report = await importChecklists({ from: source, to: dest })

  assert.deepEqual(report.map((line) => [line.key, line.status]), [['EX-1184', 'imported']])
  assert.equal(
    await readFile(join(dest, 'EX-1184', 'checklist.md'), 'utf8'),
    '# EX-1184 — Manual checklist\n\n- [x] Done. — *test*: `npm test`\n',
  )
  assert.equal(await readFile(join(dest, 'EX-1184', 'mission.yml'), 'utf8'), [
    '# Mission declaration EX-1184',
    '# Local file of the Missions panel, never versioned.',
    '',
    'key: EX-1184',
    '',
  ].join('\n'))
  // The old system's brief is out of scope: it does not migrate.
  await assert.rejects(readFile(join(dest, 'EX-1184', 'mission.md'), 'utf8'), { code: 'ENOENT' })
})

test('does not rewrite an already migrated checklist', async (t) => {
  const source = await fixtures(t, { 'EX-539/checklist-manuelle.md': 'ancienne version\n' })
  const dest = await fixtures(t, { 'EX-539/checklist.md': 'reworked version\n', 'EX-539/mission.yml': 'key: EX-539\nbranch: feat/ex-539\nbase: main\n' })

  const report = await importChecklists({ from: source, to: dest })

  assert.deepEqual(report.map((line) => [line.key, line.status, line.declared]), [['EX-539', 'kept', false]])
  assert.equal(await readFile(join(dest, 'EX-539', 'checklist.md'), 'utf8'), 'reworked version\n')
  assert.equal(await readFile(join(dest, 'EX-539', 'mission.yml'), 'utf8'), 'key: EX-539\nbranch: feat/ex-539\nbase: main\n')
})

test('a requested but absent key is reported, not invented', async (t) => {
  const source = await fixtures(t, { 'EX-1185/checklist-manuelle.md': 'x\n' })
  const dest = await fixtures(t, {})

  const report = await importChecklists({ from: source, to: dest, keys: ['EX-1185', 'EX-404'] })

  assert.deepEqual(report.map((line) => [line.key, line.status]), [['EX-1185', 'imported'], ['EX-404', 'absent']])
  await assert.rejects(readFile(join(dest, 'EX-404', 'checklist.md'), 'utf8'), { code: 'ENOENT' })
})

test('refuses a key that would leave the missions folder', async (t) => {
  const source = await fixtures(t, { 'EX-1185/checklist-manuelle.md': 'x\n' })
  const dest = await fixtures(t, {})

  await assert.rejects(importChecklists({ from: source, to: dest, keys: ['../evade'] }), /invalid key/)
  await assert.rejects(readFile(join(dest, '..', 'evade', 'checklist.md'), 'utf8'), { code: 'ENOENT' })
})
