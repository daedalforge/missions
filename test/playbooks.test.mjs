import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { SECTIONS, checkPage, inspectPage } from '../lib/playbook-rules.js'
import {
  PLAYBOOK_PAGES,
  PlaybookError,
  listPlaybooks,
  readPlaybook,
  savePlaybook,
} from '../lib/playbooks.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const CHECKER = join(ROOT, 'tools', 'check-playbook.mjs')
const exec = promisify(execFile)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'playbooks-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await cp(join(ROOT, 'test', 'fixtures', 'playbook'), join(root, 'playbook'), { recursive: true })
  return { root, dir: join(root, 'playbook') }
}

async function pageText(dir, name) {
  return readFile(join(dir, name), 'utf8')
}

/** The bytes and the version of a file, to prove a refusal wrote nothing. */
async function fingerprint(dir, name) {
  const path = join(dir, name)
  return { source: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs }
}

async function refusal(root, dir, name, transform) {
  const text = await pageText(dir, name)
  const changed = transform(text)
  const before = await fingerprint(dir, name)
  const expected = []
  checkPage(`playbook/${name}`, changed, expected)
  return { changed, before, expected }
}

test('the list describes the five pages in path order', async (t) => {
  // Given
  const { dir } = await fixture(t)

  // When
  const pages = await listPlaybooks(dir)

  // Then
  assert.deepEqual(pages.map((page) => page.page), ['framing', 'execution', 'review', 'closure', 'workspace'])
  assert.deepEqual(pages.map((page) => page.step), ['framing', 'execution', 'review', 'closure', null])
  assert.deepEqual(pages.map((page) => page.file), [
    'playbook/framing.md',
    'playbook/execution.md',
    'playbook/review.md',
    'playbook/closure.md',
    'playbook/workspace.md',
  ])
  const states = pages.map((page) => page.stateLine)
  assert.deepEqual(states, [
    { entry: 'to-refine', exit: 'ready' },
    { entry: 'ready', exit: 'in-review' },
    { entry: 'in-review', exit: 'ready-for-prod' },
    { entry: 'ready-for-prod', exit: 'done' },
    { entry: null, exit: null },
  ])
  for (const page of pages) {
    assert.equal(page.exists, true)
    assert.equal('text' in page, false, `${page.page} does not carry its text`)
    assert.equal('maxLines' in page, false, `${page.page} does not carry the whole projection`)
    assert.match(page.title, /^[A-Z]/)
    assert.ok(page.lines > 0)
  }
})

test('a page absent from disk keeps its place with exists: false', async (t) => {
  // Given
  const { dir } = await fixture(t)
  await rm(join(dir, 'review.md'))

  // When
  const pages = await listPlaybooks(dir)

  // Then
  const review = pages.find((page) => page.page === 'review')
  assert.equal(review.exists, false)
  assert.equal(review.title, null)
  assert.equal(review.lines, 0)
})

test('the gate projection reads a step page without judging it', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const source = await pageText(dir, 'execution.md')

  // When
  const gate = inspectPage('playbook/execution.md', source)

  // Then
  assert.equal(gate.lines, (source.match(/\n/g) ?? []).length)
  assert.equal(gate.maxLines, 200)
  assert.deepEqual(gate.sections, SECTIONS.map((name) => ({ name, ok: true })))
  assert.deepEqual(gate.stateLine, { ok: true, entry: 'ready', exit: 'in-review' })
  assert.deepEqual(gate.document, { path: 'workflows/execution.md', ok: true })
})

test('the gate projection names what a page is missing', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const source = (await pageText(dir, 'execution.md'))
    .replace('## Observed traps', '## Traps')
    .replace('Entry: ready → Exit: in-review', 'Entry: done → Exit: ready')
    .replaceAll('workflows/execution.md', 'workflows/other.md')

  // When
  const gate = inspectPage('playbook/execution.md', source)

  // Then
  assert.equal(gate.sections.find((section) => section.name === '## Observed traps').ok, false)
  assert.deepEqual(gate.stateLine, { ok: false, entry: 'done', exit: 'ready' })
  assert.deepEqual(gate.document, { path: 'workflows/execution.md', ok: false })
})

test('the projection of a cross-cutting page invents neither state nor document', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const source = await pageText(dir, 'workspace.md')

  // When
  const gate = inspectPage('playbook/workspace.md', source)

  // Then
  assert.deepEqual(gate.stateLine, { ok: true, entry: null, exit: null })
  assert.deepEqual(gate.document, { path: null, ok: true })
  assert.ok(gate.sections.every((section) => section.ok))
})

test('the read returns the file text and its version', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const expected = await pageText(dir, 'execution.md')

  // When
  const page = await readPlaybook(dir, 'execution')

  // Then
  assert.equal(page.text, expected)
  assert.equal(page.file, 'playbook/execution.md')
  assert.equal(page.step, 'execution')
  assert.match(page.title, /^Execution/)
  assert.equal(page.mtimeMs, (await stat(join(dir, 'execution.md'))).mtimeMs)
  assert.equal(page.maxLines, 200)
  assert.equal(page.sections.length, SECTIONS.length)
  assert.ok(page.sections.every((section) => section.ok))
  assert.deepEqual(page.stateLine, { ok: true, entry: 'ready', exit: 'in-review' })
  assert.deepEqual(page.document, { path: 'workflows/execution.md', ok: true })
  assert.match(page.html, /<h2 id="before-acting"><span class="pb-doc-num">01<\/span>Before acting<\/h2>/)
  assert.match(page.html, /<table>/)
  assert.doesNotMatch(page.html, /## Before acting/)
})

test('an unknown page, the index and a traversal are refused with 400', async (t) => {
  // Given
  const { dir } = await fixture(t)

  // When / Then
  for (const page of ['unknown', 'README', 'index', '../projects', '../../etc/passwd']) {
    await assert.rejects(readPlaybook(dir, page), (error) => {
      assert.ok(error instanceof PlaybookError)
      assert.equal(error.status, 400)
      assert.match(error.message, /unknown playbook page/)
      return true
    })
  }
})

test('a page absent from disk is refused with 404', async (t) => {
  // Given
  const { dir } = await fixture(t)
  await rm(join(dir, 'closure.md'))

  // When / Then
  await assert.rejects(readPlaybook(dir, 'closure'), (error) => {
    assert.equal(error.status, 404)
    assert.match(error.message, /playbook\/closure\.md/)
    return true
  })
})

test('a valid page is written then reread with its new version', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const page = await readPlaybook(dir, 'execution')
  const changed = `${page.text}\nOne more line.\n`

  // When
  const saved = await savePlaybook(dir, { page: 'execution', text: changed, mtimeMs: page.mtimeMs })

  // Then
  assert.equal(await pageText(dir, 'execution.md'), changed)
  assert.notEqual(saved.mtimeMs, page.mtimeMs)
  assert.equal(saved.mtimeMs, (await stat(join(dir, 'execution.md'))).mtimeMs)
  assert.equal('text' in saved, false)
  assert.equal(saved.maxLines, 200)
  assert.deepEqual(saved.stateLine, { ok: true, entry: 'ready', exit: 'in-review' })
  assert.match(saved.html, /<table>/)
  const reread = await readPlaybook(dir, 'execution')
  assert.equal(reread.text, changed)
  assert.equal(reread.mtimeMs, saved.mtimeMs)

  // And a second save of the same version passes: the response carried it.
  const savedAgain = await savePlaybook(dir, { page: 'execution', text: changed, mtimeMs: saved.mtimeMs })
  const after = await readPlaybook(dir, 'execution')
  assert.equal(savedAgain.mtimeMs, after.mtimeMs)
  assert.equal(after.text, changed)
})

const FAULTS = [
  {
    page: 'execution',
    name: 'execution.md',
    label: 'a missing section',
    transform: (text) => text.replace("## Observed traps", '## Traps'),
  },
  {
    page: 'execution',
    name: 'execution.md',
    label: 'more than 200 lines',
    transform: (text) => `${text}${'added line\n'.repeat(120)}`,
  },
  {
    page: 'execution',
    name: 'execution.md',
    label: 'a wrong Entry → Exit line',
    transform: (text) => text.replace('Entry: ready → Exit: in-review', 'Entry: done → Exit: ready'),
  },
  {
    page: 'execution',
    name: 'execution.md',
    label: 'a missing workflow document',
    transform: (text) => text.replaceAll('workflows/execution.md', 'workflows/other.md'),
  },
  {
    page: 'workspace',
    name: 'workspace.md',
    label: 'misnumbered interdictions',
    transform: (text) => text.replace(/^14\. /m, '15. '),
  },
]

for (const fault of FAULTS) {
  test(`a save refuses a page with ${fault.label} and writes nothing`, async (t) => {
    // Given
    const { dir } = await fixture(t)
    const { changed, before, expected } = await refusal(null, dir, fault.name, fault.transform)
    assert.ok(expected.length > 0, 'the rule detects the fault')

    // When
    await assert.rejects(
      savePlaybook(dir, { page: fault.page, text: changed, mtimeMs: before.mtimeMs }),
      (error) => {
        assert.ok(error instanceof PlaybookError)
        assert.equal(error.status, 400)
        assert.match(error.message, /page invalid/)
        assert.deepEqual(error.errors, expected)
        return true
      },
    )

    // Then
    assert.deepEqual(await fingerprint(dir, fault.name), before)
  })
}

test('the host refuses exactly what the CLI refuses on the same page', async (t) => {
  // Given
  const { root, dir } = await fixture(t)
  const text = await pageText(dir, 'execution.md')
  const changed = text.replace('Entry: ready → Exit: in-review', 'Entry: ready → Exit: done')
  await writeFile(join(dir, 'execution.md'), changed)
  const page = await readPlaybook(dir, 'execution')
  const expected = []
  checkPage('playbook/execution.md', changed, expected)

  // When
  const cli = await exec(process.execPath, [CHECKER, '--root', root]).catch((error) => error)

  // Then
  assert.notEqual(cli.code, 0)
  const printed = String(cli.stderr).trim().split('\n').map((line) => line.replace(/^✖ /, ''))
  assert.deepEqual(printed, expected)
  await assert.rejects(
    savePlaybook(dir, { page: 'execution', text: changed, mtimeMs: page.mtimeMs }),
    (error) => {
      assert.deepEqual(error.errors, expected)
      return true
    },
  )
})

test('a stale version answers 409 without writing', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const page = await readPlaybook(dir, 'review')
  const before = await fingerprint(dir, 'review.md')

  // When
  await assert.rejects(
    savePlaybook(dir, { page: 'review', text: `${page.text}\nAnother version.\n`, mtimeMs: page.mtimeMs - 1000 }),
    (error) => {
      assert.ok(error instanceof PlaybookError)
      assert.equal(error.status, 409)
      assert.match(error.message, /playbook\/review\.md changed since it was read/)
      return true
    },
  )

  // Then
  assert.deepEqual(await fingerprint(dir, 'review.md'), before)
})

test('a page outside the list or an incomplete body is refused with 400', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const page = await readPlaybook(dir, 'framing')

  // When / Then
  for (const body of [
    { page: '../../etc/passwd', text: 'x', mtimeMs: page.mtimeMs },
    { page: 'README', text: 'x', mtimeMs: page.mtimeMs },
    { page: 'framing', text: 42, mtimeMs: page.mtimeMs },
    { page: 'framing', text: page.text },
  ]) {
    await assert.rejects(savePlaybook(dir, body), (error) => {
      assert.ok(error instanceof PlaybookError)
      assert.equal(error.status, 400)
      return true
    })
  }
})

test('a deleted page is never recreated by a save', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const before = await readPlaybook(dir, 'framing')
  await rm(join(dir, 'framing.md'))

  // When
  await assert.rejects(savePlaybook(dir, { page: 'framing', text: before.text, mtimeMs: before.mtimeMs }), (error) => {
    assert.equal(error.status, 404)
    return true
  })

  // Then
  await assert.rejects(stat(join(dir, 'framing.md')), { code: 'ENOENT' })
})

test('a read-only folder fails without leaving a .tmp or another page', async (t) => {
  // Given
  const { dir } = await fixture(t)
  const page = await readPlaybook(dir, 'workspace')
  const before = await fingerprint(dir, 'workspace.md')
  await chmod(dir, 0o555)

  try {
    // When
    await assert.rejects(
      savePlaybook(dir, { page: 'workspace', text: `${page.text}\nDisk refusal.\n`, mtimeMs: page.mtimeMs }),
      (error) => {
        assert.equal(error.code, 'EACCES')
        return true
      },
    )

    // Then
    assert.deepEqual(await fingerprint(dir, 'workspace.md'), before)
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [])
  } finally {
    await chmod(dir, 0o755)
  }
})

test('the perimeter is the constant derived from the page contract', async () => {
  // Given
  const expected = ['framing', 'execution', 'review', 'closure', 'workspace']

  // When
  const pages = PLAYBOOK_PAGES.map((entry) => entry.page)

  // Then
  assert.deepEqual(pages, expected)
})
