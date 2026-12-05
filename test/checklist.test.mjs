import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { CHECKLIST_LIMIT, emptyChecklist, readChecklist } from '../lib/checklist.js'

/**
 * A mission checklist: a local markdown, beside `mission.yml`.
 *
 * These tests read real files in a temporary folder. The contract is
 * that of the old system — empty form without a file, exact source with its
 * date, bounded source — and the folder always comes from the declarations, never
 * from a request key.
 */
async function fixtures(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-checklist-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  return dir
}

test('a folder without a checklist returns the empty form', async (t) => {
  const dir = await fixtures(t, { 'MIS-70/mission.yml': 'key: MIS-70\nbranch: feat/mis-70\nbase: main\n' })

  assert.deepEqual(await readChecklist(dir, 'MIS-70'), { exists: false, source: '', mtimeMs: 0 })
  assert.deepEqual(await readChecklist(dir, null), { exists: false, source: '', mtimeMs: 0 })
  assert.deepEqual(emptyChecklist(), { exists: false, source: '', mtimeMs: 0 })
})

test('the checklist reads as is, with its date', async (t) => {
  const source = '# Checklist — MIS-70\n\n## Execution\n\n- [x] The tests pass. — *test*: `npm test`\n- [ ] The PR is open.\n'
  const dir = await fixtures(t, { 'MIS-70/checklist.md': source })

  const checklist = await readChecklist(dir, 'MIS-70')
  assert.equal(checklist.exists, true)
  assert.equal(checklist.source, source)
  assert.ok(checklist.mtimeMs > 0)
})

test('the source is bounded to 200,000 characters', async (t) => {
  const dir = await fixtures(t, { 'MIS-70/checklist.md': 'a'.repeat(CHECKLIST_LIMIT) + 'too long' })

  const checklist = await readChecklist(dir, 'MIS-70')
  assert.equal(checklist.exists, true)
  assert.equal(checklist.source.length, CHECKLIST_LIMIT)
  assert.equal(checklist.source, 'a'.repeat(CHECKLIST_LIMIT))
})
