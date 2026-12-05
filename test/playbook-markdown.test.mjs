import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { renderPlaybookMarkdown } from '../lib/playbook-markdown.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/playbook/', import.meta.url))
const PAGES = ['framing.md', 'execution.md', 'review.md', 'closure.md', 'workspace.md']

async function fixture(name) {
  return readFile(new URL(`./fixtures/playbook/${name}`, import.meta.url), 'utf8')
}

test('the render numbers the six sections from 01 to 06', async () => {
  // Given
  const source = await fixture('execution.md')

  // When
  const html = renderPlaybookMarkdown(source)

  // Then
  const numbers = [...html.matchAll(/<h2 id="[^"]+"><span class="pb-doc-num">(\d{2})<\/span>/g)].map((match) => match[1])
  assert.deepEqual(numbers, ['01', '02', '03', '04', '05', '06'])
  assert.match(html, /<h2 id="before-acting"><span class="pb-doc-num">01<\/span>Before acting<\/h2>/)
  assert.match(html, /<h2 id="the-repository-sheet"><span class="pb-doc-num">06<\/span>The repository sheet<\/h2>/)
})

test('the render carries lists, a table, code, bold, italics, a link and a quote', async () => {
  // Given
  const source = await fixture('execution.md')

  // When
  const html = renderPlaybookMarkdown(source)

  // Then
  assert.match(html, /<ol><li>First step\.<\/li><li>Second step, which cites <a href="\.\.\/workflows\/execution\.md">the document<\/a>\.<\/li><\/ol>/)
  assert.match(html, /<ul><li>Known trap, <strong>in bold<\/strong> and in <em>italic<\/em>\.<\/li><\/ul>/)
  assert.match(html, /<table><thead><tr><th>Repository<\/th><th>Commands<\/th><th>Gates and traps<\/th><\/tr><\/thead><tbody>/)
  assert.match(html, /<tr><td><code>missions<\/code><\/td><td><code>npm test<\/code>, <code>node tools\/build\.mjs<\/code>/)
  assert.match(html, /<li>Check the ticket and the branch\.<\/li>/)
  assert.match(html, /<p>Document: workflows\/execution\.md<\/p>/)
  assert.match(html, /<a href="\.\.\/workflows\/execution\.md"><code>workflows\/execution\.md<\/code><\/a>/)
  assert.match(html, /<h3 id="conventions-manager-react-typescript">Conventions <code>manager<\/code> \(React \/ TypeScript\)<\/h3>/)
  assert.match(html, /<em>Reason: a hole goes unnoticed\.<\/em>/)
})

test('the render turns a checkbox into a control, never into brackets', async () => {
  // Given the review fixture, which carries the real checklist.
  const source = await fixture('review.md')

  // When
  const html = renderPlaybookMarkdown(source)

  // Then the unchecked and checked boxes become disabled controls.
  assert.match(html, /<li class="pb-doc-task"><input type="checkbox" disabled>A dated comment carries the decision/)
  assert.match(html, /<li class="pb-doc-task"><input type="checkbox" disabled checked>The journal and the checklist carry the decision/)
  assert.doesNotMatch(html, /\[[ xX]\]/)
})

test('the render covers the code block and the quote, which no page carries', () => {
  // Given an entry that carries the two constructs the contract names
  // but that are absent from the five current pages, which stay out of scope.
  const source = '```sh\nnode tools/check-playbook.mjs\n```\n\n> A quote that recalls the contract.\n'

  // When
  const html = renderPlaybookMarkdown(source)

  // Then the block is escaped and the quote rendered, without raw markdown.
  assert.match(html, /<pre class="pb-doc-pre"><code>node tools\/check-playbook\.mjs<\/code><\/pre>/)
  assert.match(html, /<blockquote><p>A quote that recalls the contract\.<\/p><\/blockquote>/)
  assert.doesNotMatch(html, /```|> A quote/)
})

test('the render escapes HTML and does not link an executable scheme', () => {
  // Given
  const source = [
    '# Title <script>alert(1)</script>',
    '',
    'A paragraph <img src=x onerror=alert(1)> and some **<b>bold</b>**.',
    '',
    '[link](javascript:alert(1)) and [relative](../workflows/execution.md).',
  ].join('\n')

  // When
  const html = renderPlaybookMarkdown(source)

  // Then
  assert.doesNotMatch(html, /<script>/)
  assert.doesNotMatch(html, /<img/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(html, /<strong>&lt;b&gt;bold&lt;\/b&gt;<\/strong>/)
  assert.doesNotMatch(html, /href="javascript:/)
  assert.match(html, /<a href="\.\.\/workflows\/execution\.md">relative<\/a>/)
})

test('a table row without a separator stays a paragraph', () => {
  // Given a page whose line starts with a pipe without forming a table.
  const source = '| not a table\nthe rest of the paragraph'

  // When
  const html = renderPlaybookMarkdown(source)

  // Then the render terminates and keeps the text, without a loop or an invented table.
  assert.equal(html, '<p>| not a table the rest of the paragraph</p>')
})

test('the five pages go through the render without leaving raw markdown', async () => {
  for (const name of PAGES) {
    // Given
    const source = await fixture(name)

    // When
    const html = renderPlaybookMarkdown(source)

    // Then
    assert.doesNotMatch(html, /(^|\n)#{1,6} /, `${name}: no raw heading`)
    assert.doesNotMatch(html, /```/, `${name}: no raw code fence`)
    assert.doesNotMatch(html, /\*\*/, `${name}: no raw bold`)
    assert.doesNotMatch(html, /\| ---/, `${name}: no raw table separator`)
    const visible = html.replace(/<code>[\s\S]*?<\/code>/g, '')
    assert.doesNotMatch(visible, /\[[ xX]\]/, `${name}: no raw checkbox outside code`)
    assert.equal((html.match(/<h2 [^>]*>/g) ?? []).length, 6, `${name}: the six sections are rendered`)
    assert.equal((html.match(/<span class="pb-doc-num">/g) ?? []).length, 6, `${name}: the six sections are numbered`)
  }
})
