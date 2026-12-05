import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  TolgeeError,
  changedFiles,
  extractCalls,
  isPresent,
  isShippedFile,
  lineOf,
  lookup,
  missingKeys,
  planImport,
} from '../lib/tolgee.js'
import { buildXliff, escapeXml } from '../lib/tolgee-xliff.js'

const TRANSLATIONS = {
  locales: ['de', 'en', 'fr'],
  languageFile: 'locales/{locale}/translations.json',
  reference: 'fr',
}

/** A fake repository: the locales on disk, the diff and the branch through a fake git. */
async function fixture(t, { files, branchFiles = files, locales, diff }) {
  const root = await mkdtemp(join(tmpdir(), 'tolgee-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [locale, table] of Object.entries(locales)) {
    const path = join(root, 'locales', locale, 'translations.json')
    await mkdir(join(root, 'locales', locale), { recursive: true })
    await writeFile(path, JSON.stringify(table))
  }
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(root, file.split('/').slice(0, -1).join('/')), { recursive: true })
    await writeFile(join(root, file), text)
  }
  const calls = []
  const run = async (command, args) => {
    calls.push([command, ...args].join(' '))
    if (args.includes('show')) {
      const spec = args.at(-1)
      const file = spec.slice(spec.indexOf(':') + 1)
      if (!Object.hasOwn(branchFiles, file)) {
        throw Object.assign(new Error(`path '${file}' does not exist`), {
          stderr: `fatal: path '${file}' does not exist in '${spec.slice(0, spec.indexOf(':'))}'`,
        })
      }
      return { stdout: branchFiles[file], stderr: '' }
    }
    if (diff instanceof Error) throw Object.assign(diff, { stderr: 'fatal: bad revision' })
    return { stdout: diff, stderr: '' }
  }
  return { root, run, calls }
}

test('only shipped files count: neither test nor Cypress', () => {
  assert.equal(isShippedFile('src/account.js'), true)
  assert.equal(isShippedFile('src/account.test.js'), false)
  assert.equal(isShippedFile('src/account.cy.ts'), false)
})

test('the t() calls deliver the key and the line, never a template', () => {
  const text = ["const a = t('account.title')", "const b = t(\"account.save\")", 'const c = t(`dynamic.${key}`)'].join('\n')
  const calls = extractCalls(text)

  assert.deepEqual(
    calls.map((call) => [call.key, lineOf(text, call.index)]),
    [
      ['account.title', 1],
      ['account.save', 2],
    ],
  )
})

test('a dotted key reads in a nested array, the flat key wins', () => {
  const table = { account: { title: 'Compte', 'with.dot': 'plate' }, 'account.title': 'exact' }

  assert.equal(lookup(table, 'account.title'), 'exact')
  assert.equal(lookup({ account: { title: 'Compte' } }, 'account.title'), 'Compte')
  assert.equal(lookup(table, 'account.missing'), undefined)
})

test('an absent, null or blank value is missing', () => {
  assert.equal(isPresent('Compte'), true)
  assert.equal(isPresent(''), false)
  assert.equal(isPresent('   '), false)
  assert.equal(isPresent(undefined), false)
  assert.equal(isPresent(0), true)
})

test('the passed diff reads base...branch and sets aside the test files', async (t) => {
  const { root, run, calls } = await fixture(t, {
    files: { 'src/account.js': '' },
    locales: { fr: {} },
    diff: 'src/account.js\nsrc/account.test.js\nsrc/login.cy.ts\n',
  })

  const files = await changedFiles({ repo: root, base: 'main', branch: 'feat/mis-171', run })

  assert.deepEqual(files, ['src/account.js'])
  assert.deepEqual(calls, [`git -C ${root} diff --name-only main...feat/mis-171`])
})

test('an absent branch is a refusal that says why', async (t) => {
  const { root, run } = await fixture(t, { files: {}, locales: { fr: {} }, diff: new Error('git failed') })

  await assert.rejects(
    () => changedFiles({ repo: root, base: 'main', branch: 'feat/mis-171', run }),
    (error) => error instanceof TolgeeError && /cannot read the diff of feat\/mis-171 against main/.test(error.message),
  )
})

test('CA4 — the key missing in de enters the file, the complete one and the out-of-diff stay out', async (t) => {
  const source = [
    "import { t } from 'i18next'",
    "export const title = t('account.title')",
    "export const save = t('account.save')",
  ].join('\n')
  const { root, run } = await fixture(t, {
    files: {
      'src/account.js': source,
      'src/account.test.js': "t('test.only')",
      'src/other.js': "t('other.key')",
    },
    locales: {
      fr: { 'account.title': 'Mon compte', 'account.save': 'Enregistrer', 'other.key': 'Autre' },
      en: { 'account.title': 'My account', 'account.save': 'Save', 'other.key': 'Other' },
      de: { 'account.save': 'Speichern', 'other.key': 'Andere' },
    },
    diff: 'src/account.js\nsrc/account.test.js\n',
  })

  const plan = await planImport({ repo: root, base: 'main', branch: 'feat/x', translations: TRANSLATIONS, run })

  assert.deepEqual(plan.keys, [
    {
      key: 'account.title',
      value: 'Mon compte',
      missing: ['de'],
      occurrences: ['src/account.js:2'],
    },
  ])
  assert.deepEqual(plan.untranslated, [])
})

test('CA4 — the keys come from the branch file, not from the worktree one', async (t) => {
  // Given: the worktree is on another revision and shows only `worktree.only`.
  const { root, run, calls } = await fixture(t, {
    files: { 'src/a.js': "t('worktree.only')\n" },
    branchFiles: { 'src/a.js': "t('branch.key')\n" },
    locales: {
      fr: { 'branch.key': 'Key' },
      en: { 'branch.key': 'Key' },
      de: {},
    },
    diff: 'src/a.js\n',
  })

  // When: the plan reads the branch.
  const plan = await planImport({ repo: root, base: 'main', branch: 'feat/x', translations: TRANSLATIONS, run })

  // Then: only the branch key is seen, with its branch line.
  assert.deepEqual(plan.keys, [
    { key: 'branch.key', value: 'Key', missing: ['de'], occurrences: ['src/a.js:1'] },
  ])
  assert.deepEqual(plan.untranslated, [])
  assert.deepEqual(plan.warnings, [])
  assert.deepEqual(
    calls.filter((call) => call.includes('show')),
    [`git -C ${root} show feat/x:src/a.js`],
  )
})

test('CA4 — a file deleted by the branch is set aside with a warning', async (t) => {
  // Given: the diff lists two files, the branch keeps only one.
  const { root, run } = await fixture(t, {
    files: { 'src/a.js': "t('a')\n", 'src/gone.js': "t('gone')\n" },
    branchFiles: { 'src/a.js': "t('a')\n" },
    locales: { fr: { a: 'A' }, en: {}, de: {} },
    diff: 'src/a.js\nsrc/gone.js\n',
  })

  // When: the plan reads the branch.
  const plan = await planImport({ repo: root, base: 'main', branch: 'feat/x', translations: TRANSLATIONS, run })

  // Then: the deleted file's key does not count, the file is reported.
  assert.deepEqual(plan.keys.map((entry) => entry.key), ['a'])
  assert.deepEqual(plan.warnings, ['src/gone.js: deleted on feat/x, skipped'])
})

test('CA5 — without an fr value, the key is listed apart and does not enter the XLIFF', async (t) => {
  const { root, run } = await fixture(t, {
    files: { 'src/help.js': "export const help = t('account.help')\n" },
    locales: {
      fr: { 'account.help': '  ' },
      en: { 'account.help': 'Help' },
      de: { 'account.help': 'Hilfe' },
    },
    diff: 'src/help.js',
  })

  const plan = await planImport({ repo: root, base: 'main', branch: 'feat/x', translations: TRANSLATIONS, run })

  assert.deepEqual(plan.keys, [])
  assert.deepEqual(plan.untranslated, [{ key: 'account.help', occurrences: ['src/help.js:1'] }])
})

test('an empty diff is a refusal, never an empty file', async (t) => {
  const { root, run } = await fixture(t, { files: { 'src/a.js': '' }, locales: { fr: {} }, diff: '' })

  await assert.rejects(
    () => planImport({ repo: root, base: 'main', branch: 'feat/x', translations: TRANSLATIONS, run }),
    (error) => error instanceof TolgeeError && error.status === 409 && /no changed source file/.test(error.message),
  )
})

test('an unreadable locale is a named refusal', async (t) => {
  const { root, run } = await fixture(t, {
    files: { 'src/a.js': "t('a')" },
    locales: {},
    diff: 'src/a.js',
  })

  await assert.rejects(
    () => planImport({ repo: root, base: 'main', branch: 'feat/x', translations: TRANSLATIONS, run }),
    (error) => error instanceof TolgeeError && /locales\/de\/translations\.json is missing for de/.test(error.message),
  )
})

test('missingKeys separates the importable keys from those to write in fr', () => {
  const calls = new Map([
    ['a', { key: 'a', occurrences: ['src/a.js:1'] }],
    ['b', { key: 'b', occurrences: ['src/b.js:2'] }],
  ])
  const locales = [
    { locale: 'fr', table: { a: 'A' } },
    { locale: 'en', table: { b: 'B' } },
  ]

  assert.deepEqual(missingKeys({ calls, locales, reference: 'fr' }), {
    keys: [{ key: 'a', value: 'A', missing: ['en'], occurrences: ['src/a.js:1'] }],
    untranslated: [{ key: 'b', occurrences: ['src/b.js:2'] }],
  })
})

test('CA3 — the XLIFF 1.2 carries source = target = fr, id = resname = key, note = occurrences', () => {
  const xliff = buildXliff({
    entries: [
      { key: 'account.title', value: 'Mon compte', occurrences: ['src/account.js:12', 'src/layout.js:3'] },
      { key: 'account.save', value: 'Enregistrer & <continuer>', occurrences: ['src/account.js:20'] },
    ],
    original: 'EX-1503',
  })

  assert.match(xliff, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n/)
  assert.match(xliff, /<xliff xmlns="urn:oasis:names:tc:xliff:document:1\.2" version="1\.2">/)
  assert.match(xliff, /<file source-language="fr" target-language="fr" original="EX-1503" datatype="plaintext">/)
  assert.match(xliff, /<trans-unit id="account\.title" resname="account\.title">/)
  assert.match(xliff, /<source>Mon compte<\/source>/)
  assert.match(xliff, /<target>Mon compte<\/target>/)
  assert.match(xliff, /<note>src\/account\.js:12, src\/layout\.js:3<\/note>/)
  assert.match(xliff, /<source>Enregistrer &amp; &lt;continuer&gt;<\/source>/)
})

test('escapeXml escapes the five XML entities', () => {
  assert.equal(escapeXml(`& < > " '`), '&amp; &lt; &gt; &quot; &apos;')
})

test('the produced XLIFF is well formed (xmllint)', { skip: !hasXmllint() }, async (t) => {
  const xliff = buildXliff({ entries: [{ key: 'a&b', value: '<x>', occurrences: ['src/a.js:1'] }] })
  const root = await mkdtemp(join(tmpdir(), 'tolgee-xliff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'import-tolgee.xliff')
  await writeFile(file, xliff)

  execFileSync('xmllint', ['--noout', file])
})

function hasXmllint() {
  try {
    execFileSync('xmllint', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

test('a split mission diffs each pair and gathers the keys', async (t) => {
  const { root } = await fixture(t, {
    files: {
      'src/p1.js': "export const one = t('account.one')\n",
      'src/p2.js': "export const two = t('account.two')\n",
    },
    locales: {
      fr: { 'account.one': 'Un', 'account.two': 'Deux' },
      en: { 'account.one': 'One' },
      de: { 'account.two': 'Zwei' },
    },
  })
  const diffs = {
    'main...feat/p1': 'src/p1.js\n',
    'feat/p1...feat/p2': 'src/p2.js\n',
  }
  const run = async (_command, args) => {
    if (args.includes('diff')) {
      const spec = args.at(-1)
      return { stdout: diffs[spec] ?? '', stderr: '' }
    }
    const spec = args.at(-1)
    const file = spec.slice(spec.indexOf(':') + 1)
    return { stdout: await (async () => {
      if (file === 'src/p1.js') return "export const one = t('account.one')\n"
      return "export const two = t('account.two')\n"
    })(), stderr: '' }
  }

  const plan = await planImport({
    repo: root,
    translations: TRANSLATIONS,
    run,
    pairs: [
      { branch: 'feat/p1', base: 'main' },
      { branch: 'feat/p2', base: 'feat/p1' },
    ],
  })

  assert.deepEqual(plan.files, ['src/p1.js', 'src/p2.js'])
  assert.deepEqual(plan.keys.map((entry) => entry.key), ['account.one', 'account.two'])
  assert.deepEqual(plan.keys[0].missing, ['de'])
  assert.deepEqual(plan.keys[1].missing, ['en'])
  assert.deepEqual(plan.untranslated, [])
})

test('a pair without a source file is a refusal that names the pair', async (t) => {
  const { root, run } = await fixture(t, {
    files: { 'src/p1.js': "t('account.one')" },
    locales: { fr: { 'account.one': 'Un' }, en: { 'account.one': 'One' }, de: { 'account.one': 'Eins' } },
    diff: 'src/p1.js\n',
  })

  await assert.rejects(
    () =>
      planImport({
        repo: root,
        translations: TRANSLATIONS,
        run: async (command, args) => {
          if (args.includes('diff') && args.at(-1) === 'feat/p1...feat/p2') return { stdout: '', stderr: '' }
          return run(command, args)
        },
        pairs: [
          { branch: 'feat/p1', base: 'main' },
          { branch: 'feat/p2', base: 'feat/p1' },
        ],
      }),
    (error) =>
      error instanceof TolgeeError &&
      error.status === 409 &&
      /no changed source file on feat\/p2 against feat\/p1/.test(error.message),
  )
})
