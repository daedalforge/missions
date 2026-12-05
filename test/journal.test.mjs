import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { JOURNAL_LIMIT, emptyJournal, readJournal } from '../lib/journal.js'

/**
 * A mission journal: a local markdown, beside `mission.yml`.
 *
 * These tests read real files in a temporary folder. The contract is
 * that of the old system — empty form without a file, exact source with its
 * date, bounded source — and the folder always comes from the declarations, never
 * from a request key.
 */
async function fixtures(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-journal-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  return dir
}

test('a folder without a journal returns the empty form', async (t) => {
  const dir = await fixtures(t, { 'MIS-69/mission.yml': 'key: MIS-69\nbranch: feat/mis-69\nbase: main\n' })

  assert.deepEqual(await readJournal(dir, 'MIS-69'), { exists: false, source: '', mtimeMs: 0 })
  assert.deepEqual(await readJournal(dir, null), { exists: false, source: '', mtimeMs: 0 })
  assert.deepEqual(emptyJournal(), { exists: false, source: '', mtimeMs: 0 })
})

test('the journal reads as is, with its date', async (t) => {
  const source = '# Journal — MIS-69\n\n## 2026-11-11 — Framing\n\nDemande et lectures.\n'
  const dir = await fixtures(t, { 'MIS-69/journal.md': source })

  const journal = await readJournal(dir, 'MIS-69')
  assert.equal(journal.exists, true)
  assert.equal(journal.source, source)
  assert.ok(journal.mtimeMs > 0)
})

test('the source is bounded to 200,000 characters', async (t) => {
  const dir = await fixtures(t, { 'MIS-69/journal.md': 'a'.repeat(JOURNAL_LIMIT) + 'too long' })

  const journal = await readJournal(dir, 'MIS-69')
  assert.equal(journal.exists, true)
  assert.equal(journal.source.length, JOURNAL_LIMIT)
  assert.equal(journal.source, 'a'.repeat(JOURNAL_LIMIT))
})
