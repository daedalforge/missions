import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'

import { attachBranches, loadBranches, MISSION_FILE, saveDeclaration } from '../lib/branches.js'

/**
 * The branch store: one folder per mission, one `mission.yml` per folder.
 *
 * These tests write real files in a temporary folder: the file format and the
 * errors reported are part of the contract.
 */
async function fixtures(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-branches-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  return dir
}

const DECLARATION = 'key: daedalforge/missions#41\nbranch: gh-41\nbase: main\n'
const LISTED_DECLARATION = [
  'key: MIS-90',
  'branches:',
  '  - branch: fix/mis-90-p1',
  '    base: main',
  '  - branch: fix/mis-90-p2',
  '    base: fix/mis-90-p1',
  '  - branch: fix/mis-90',
  '    base: fix/mis-90-p2',
  '',
].join('\n')

test('one folder per mission: the branch and the base are read', async (t) => {
  const dir = await fixtures(t, {
    [`GH-41/${MISSION_FILE}`]: DECLARATION,
    [`EX-1184/${MISSION_FILE}`]: 'key: EX-1184\nbranch: feat/ex-1184\n',
  })

  const { index, errors } = await loadBranches(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual(index.get('daedalforge/missions#41'), { folder: 'GH-41', branch: 'gh-41', base: 'main' })
  assert.deepEqual(index.get('EX-1184'), { folder: 'EX-1184', branch: 'feat/ex-1184', base: null })
})

test('a split mission declares its pairs, the first is the branch and the base', async (t) => {
  const dir = await fixtures(t, {
    [`MIS-90/${MISSION_FILE}`]: LISTED_DECLARATION,
  })

  const { index, byProject, errors } = await loadBranches(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual(index.get('MIS-90'), {
    folder: 'MIS-90',
    branch: 'fix/mis-90-p1',
    base: 'main',
    branches: [
      { branch: 'fix/mis-90-p1', base: 'main' },
      { branch: 'fix/mis-90-p2', base: 'fix/mis-90-p1' },
      { branch: 'fix/mis-90', base: 'fix/mis-90-p2' },
    ],
  })
  assert.deepEqual(byProject.get('\u0000MIS-90').branches, index.get('MIS-90').branches)
})

test('the two forms do not mix, even when empty', async (t) => {
  const dir = await fixtures(t, {
    'A/mission.yml': 'key: A\nbranch: a\nbranches:\n  - branch: a-p1\n    base: main\n',
    'B/mission.yml': 'key: B\nbase: ""\nbranches:\n  - branch: b-p1\n    base: main\n',
  })

  const { index, errors } = await loadBranches(dir)
  assert.equal(index.size, 0)
  assert.equal(errors.length, 2)
  assert.ok(errors.every((error) => /branch\/base and branches cannot be combined/.test(error.message)))
})

test('an incomplete, duplicated or unknown-field pair list is refused', async (t) => {
  const dir = await fixtures(t, {
    'A/mission.yml': 'key: A\nbranches:\n  - branch: a-p1\n',
    'B/mission.yml': 'key: B\nbranches:\n  - branch: b-p1\n    base: main\n  - branch: b-p1\n    base: main\n',
    'C/mission.yml': 'key: C\nbranches:\n  - branch: c-p1\n    base: main\n    note: third-party\n',
    'D/mission.yml': 'key: D\nbranches: []\n',
    'E/mission.yml': 'key: E\nbranches: main\n',
  })

  const { index, errors } = await loadBranches(dir)
  assert.equal(index.size, 0)
  const message = errors.map((error) => error.message).join('\n')
  assert.match(message, /A\/mission\.yml: branches\[0\] base is missing/)
  assert.match(message, /B\/mission\.yml: branch "b-p1" is declared twice/)
  assert.match(message, /C\/mission\.yml: branches\[0\] unknown field\(s\): note/)
  assert.match(message, /D\/mission\.yml: branches must not be empty/)
  assert.match(message, /E\/mission\.yml: branches must be a list/)
})

test('a folder without mission.yml and a file at the root are ignored', async (t) => {
  const dir = await fixtures(t, {
    'GH-41/notes.md': 'not a declaration',
    'projects.yml': 'key: nope\n',
  })

  const { index, errors } = await loadBranches(dir)
  assert.equal(index.size, 0)
  assert.deepEqual(errors, [])
})

test('a missing folder is not an error, just an empty index', async (t) => {
  const dir = await fixtures(t, {})
  const { index, errors } = await loadBranches(join(dir, 'absent'))
  assert.equal(index.size, 0)
  assert.deepEqual(errors, [])
})

test('a folder passed as a URL is accepted', async (t) => {
  const dir = await fixtures(t, { [`GH-41/${MISSION_FILE}`]: DECLARATION })
  const { index, errors } = await loadBranches(pathToFileURL(`${dir}/`))
  assert.deepEqual(errors, [])
  assert.equal(index.get('daedalforge/missions#41').base, 'main')
})

test('the key is mandatory, branch and base are optional', async (t) => {
  const dir = await fixtures(t, {
    'no-key/mission.yml': 'branch: gh-1\n',
    'no-branch/mission.yml': 'key: daedalforge/missions#1\n',
    'empty/mission.yml': '',
    'list/mission.yml': '- key: a\n',
  })

  const { index, errors } = await loadBranches(dir)
  assert.deepEqual([...index.keys()], ['daedalforge/missions#1'])
  assert.deepEqual(index.get('daedalforge/missions#1'), { folder: 'no-branch', branch: null, base: null })
  assert.equal(errors.length, 3, errors.map((error) => error.message).join(' | '))
  assert.ok(errors.every((error) => error.project === 'branches'))
  assert.match(errors.map((error) => error.message).join('\n'), /no-key\/mission\.yml: key is missing/)
  assert.match(errors.map((error) => error.message).join('\n'), /list\/mission\.yml: must be a mapping/)
})

test('an unknown field is reported, not guessed', async (t) => {
  const dir = await fixtures(t, {
    'GH-41/mission.yml': 'key: daedalforge/missions#41\nbranch: gh-41\nbase: main\nbranchName: gh-41\n',
    'GH-42/mission.yml': 'key: 41\nbranch: gh-42\n',
    'GH-43/mission.yml': 'key: daedalforge/missions#43\nbranch: ""\n',
    'GH-44/mission.yml': 'key: daedalforge/missions#44\nbranch: 42\n',
    'GH-45/mission.yml': 'key: daedalforge/missions#45\nbase: [main]\n',
  })

  const { index, errors } = await loadBranches(dir)
  assert.equal(index.size, 0)
  const message = errors.map((error) => error.message).join('\n')
  assert.match(message, /unknown field\(s\): branchName/)
  assert.match(message, /key must be a non-empty string/)
  assert.match(message, /branch must be a non-empty string/)
  assert.match(message, /GH-44\/mission\.yml: branch must be a non-empty string/)
  assert.match(message, /GH-45\/mission\.yml: base must be a non-empty string/)
})

test('an unreadable folder is reported without hiding the missions', async (t) => {
  const dir = await fixtures(t, { file: 'x' })

  const { index, errors } = await loadBranches(join(dir, 'file'))
  assert.equal(index.size, 0)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].project, 'branches')
  assert.match(errors[0].message, /missions folder: ENOTDIR/)
})

test('a key declared twice reports both folders', async (t) => {
  const dir = await fixtures(t, {
    'A/mission.yml': DECLARATION,
    'B/mission.yml': DECLARATION,
  })

  const { index, errors } = await loadBranches(dir)
  assert.equal(index.size, 1)
  assert.equal(index.get('daedalforge/missions#41').branch, 'gh-41')
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /B\/mission\.yml: key "daedalforge\/missions#41" is already declared in A\/mission\.yml/)
})

test('invalid YAML does not hide the other declarations', async (t) => {
  const dir = await fixtures(t, {
    'broken/mission.yml': 'key: [\n',
    [`GH-41/${MISSION_FILE}`]: DECLARATION,
  })

  const { index, errors } = await loadBranches(dir)
  assert.equal(index.size, 1)
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /^broken\/mission\.yml: /)
})

test('attachBranches sets the declared values and null for the others', () => {
  const missions = [
    { key: 'daedalforge/missions#41', title: 'Props' },
    { key: 'EX-1184', title: 'Other' },
  ]
  const index = new Map([['daedalforge/missions#41', { folder: 'MIS-41', branch: 'gh-41', base: 'main' }]])

  const attached = attachBranches(missions, index)
  assert.deepEqual(attached, [
    { key: 'daedalforge/missions#41', title: 'Props', folder: 'MIS-41', branch: 'gh-41', base: 'main' },
    { key: 'EX-1184', title: 'Other', folder: null, branch: null, base: null },
  ])
  // The tracker list is not modified in place.
  assert.equal(missions[0].branch, undefined)
  assert.deepEqual(attachBranches(missions), [
    { key: 'daedalforge/missions#41', title: 'Props', folder: null, branch: null, base: null },
    { key: 'EX-1184', title: 'Other', folder: null, branch: null, base: null },
  ])
  assert.deepEqual(attachBranches(), [])
})

test('saveDeclaration creates the folder for a mission without a declaration', async (t) => {
  const dir = await fixtures(t, {})

  const saved = await saveDeclaration(dir, { key: 'daedalforge/missions#49', branch: 'gh-49', base: 'main' })
  assert.deepEqual(saved, {
    key: 'daedalforge/missions#49',
    folder: 'daedalforge-missions-49',
    project: null,
    branch: 'gh-49',
    base: 'main',
  })

  const { index, errors } = await loadBranches(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual(index.get(saved.key), { folder: saved.folder, branch: 'gh-49', base: 'main' })
  const text = await readFile(join(dir, saved.folder, MISSION_FILE), 'utf8')
  assert.match(text, /^key: daedalforge\/missions#49$/m)
  // The created file introduces itself: it lives outside git.
  assert.match(text, /^# Local file of the Missions panel, never versioned\.$/m)
})

test('saveDeclaration reuses the existing folder and keeps the comments', async (t) => {
  const dir = await fixtures(t, {
    [`GH-41/${MISSION_FILE}`]: '# declaration of mission 41\nkey: daedalforge/missions#41\nbranch: gh-41\n# the base follows the repository convention\nbase: main\n',
  })

  const saved = await saveDeclaration(dir, { key: 'daedalforge/missions#41', branch: 'gh-41-v2', base: 'release/1' })
  assert.equal(saved.folder, 'GH-41')
  assert.equal(saved.branch, 'gh-41-v2')

  const text = await readFile(join(dir, 'GH-41', MISSION_FILE), 'utf8')
  assert.match(text, /# declaration of mission 41/)
  assert.match(text, /# the base follows the repository convention/)
  assert.match(text, /branch: gh-41-v2/)
  assert.match(text, /base: release\/1/)

  const { index } = await loadBranches(dir)
  assert.deepEqual([...index.keys()], ['daedalforge/missions#41'])
})

test('saveDeclaration removes an emptied field and follows the Jira key', async (t) => {
  const dir = await fixtures(t, {})
  // A URL too: the module's default path is one.
  const saved = await saveDeclaration(pathToFileURL(`${dir}/`), { key: 'EX-1184', branch: ' feat/ex-1184 ', base: '' })
  assert.equal(saved.folder, 'EX-1184')
  assert.equal(saved.branch, 'feat/ex-1184')
  assert.equal(saved.base, null)

  await saveDeclaration(dir, { key: 'EX-1184', branch: '' })
  const { index } = await loadBranches(dir)
  assert.deepEqual(index.get('EX-1184'), { folder: 'EX-1184', branch: null, base: null })
})

test('saveDeclaration refuses an invalid declaration without writing anything', async (t) => {
  const dir = await fixtures(t, {})

  await assert.rejects(
    saveDeclaration(dir, {}),
    (error) => error.status === 400 && /key is missing/.test(error.message),
  )
  await assert.rejects(saveDeclaration(dir, { key: 'a#1', branch: 42 }), /branch must be a string/)
  await assert.rejects(saveDeclaration(dir, { key: 'a#1', project: 42 }), /project must be a string/)
  await assert.rejects(saveDeclaration(dir, { key: 'a#1', base: ['main'] }), /base must be a string/)

  const { index, errors } = await loadBranches(dir)
  assert.equal(index.size, 0)
  assert.deepEqual(errors, [])
})

test('saveDeclaration writes a pair list and returns the list', async (t) => {
  const dir = await fixtures(t, {})

  const saved = await saveDeclaration(dir, {
    key: 'MIS-90',
    project: 'missions',
    branches: [
      { branch: 'fix/mis-90-p1', base: 'main' },
      { branch: 'fix/mis-90-p2', base: 'fix/mis-90-p1' },
      { branch: 'fix/mis-90', base: 'fix/mis-90-p2' },
    ],
  })
  assert.deepEqual(saved, {
    key: 'MIS-90',
    folder: 'MIS-90',
    project: 'missions',
    branch: 'fix/mis-90-p1',
    base: 'main',
    branches: [
      { branch: 'fix/mis-90-p1', base: 'main' },
      { branch: 'fix/mis-90-p2', base: 'fix/mis-90-p1' },
      { branch: 'fix/mis-90', base: 'fix/mis-90-p2' },
    ],
  })

  const text = await readFile(join(dir, 'MIS-90', MISSION_FILE), 'utf8')
  const raw = parse(text)
  assert.deepEqual(raw.branches, saved.branches)
  assert.equal(raw.branch, undefined)
  assert.equal(raw.base, undefined)

  const { index, byProject, errors } = await loadBranches(dir)
  assert.deepEqual(errors, [])
  const [attached] = attachBranches([{ key: 'MIS-90', project: 'missions' }], index, byProject)
  assert.equal(attached.branch, 'fix/mis-90-p1')
  assert.equal(attached.base, 'main')
  assert.deepEqual(attached.branches, saved.branches)
})

test('saveDeclaration refuses an invalid pair list without writing anything', async (t) => {
  const dir = await fixtures(t, {})

  await assert.rejects(saveDeclaration(dir, { key: 'a#1', branches: [] }), /branches must not be empty/)
  await assert.rejects(saveDeclaration(dir, { key: 'a#1', branches: [{ branch: 'x' }] }), /branches\[0\] base is missing/)
  await assert.rejects(
    saveDeclaration(dir, { key: 'a#1', branch: 'x', branches: [{ branch: 'x', base: 'main' }] }),
    /branch\/base and branches cannot be combined/,
  )
  await assert.rejects(
    saveDeclaration(dir, { key: 'a#1', branches: [{ branch: 'x', base: 'main' }, { branch: 'x', base: 'main' }] }),
    /branch "x" is declared twice/,
  )

  assert.deepEqual(await readdir(dir), [])
})

test('saveDeclaration refuses a pair on a split mission, without writing', async (t) => {
  const dir = await fixtures(t, { [`MIS-90/${MISSION_FILE}`]: LISTED_DECLARATION })
  const path = join(dir, 'MIS-90', MISSION_FILE)
  const before = await readFile(path, 'utf8')

  await assert.rejects(
    saveDeclaration(dir, { key: 'MIS-90', branch: 'fix/mis-90', base: 'fix/mis-90-p2' }),
    /this mission declares several branches; save the list instead/,
  )
  assert.equal(await readFile(path, 'utf8'), before)
})

test('saveDeclaration for the project alone keeps the pair list', async (t) => {
  const dir = await fixtures(t, { [`MIS-90/${MISSION_FILE}`]: LISTED_DECLARATION })

  const saved = await saveDeclaration(dir, { key: 'MIS-90', folder: 'MIS-90', project: 'missions' })
  assert.equal(saved.folder, 'MIS-90')
  assert.equal(saved.project, 'missions')
  assert.equal(saved.branch, 'fix/mis-90-p1')
  assert.equal(saved.base, 'main')
  assert.deepEqual(saved.branches, parse(LISTED_DECLARATION).branches)

  const raw = parse(await readFile(join(dir, 'MIS-90', MISSION_FILE), 'utf8'))
  assert.equal(raw.project, 'missions')
  assert.deepEqual(raw.branches, parse(LISTED_DECLARATION).branches)
})

test('saveDeclaration suffixes a folder already taken by another key', async (t) => {
  // The keys `a#1` and `a-1` yield the same folder: the second receives a
  // suffix instead of overwriting the first.
  const dir = await fixtures(t, { 'a-1/mission.yml': 'key: a-1\nbranch: b\n' })

  const saved = await saveDeclaration(dir, { key: 'a#1', branch: 'x' })
  assert.equal(saved.folder, 'a-1-2')
  const { index, errors } = await loadBranches(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual(index.get('a-1'), { folder: 'a-1', branch: 'b', base: null })
  assert.equal(index.get('a#1').folder, 'a-1-2')
})

test('saveDeclaration repairs a declaration with an empty field', async (t) => {
  const dir = await fixtures(t, {
    [`GH-42/${MISSION_FILE}`]: 'key: daedalforge/missions#42\nbranch: ""\nbase: ""\n',
  })

  const saved = await saveDeclaration(dir, { key: 'daedalforge/missions#42', branch: 'gh-42', base: 'main' })
  assert.equal(saved.folder, 'GH-42')

  const text = await readFile(join(dir, 'GH-42', MISSION_FILE), 'utf8')
  // The existing file's quoting style may stay; the value itself is repaired.
  assert.equal(parse(text).branch, 'gh-42')
  assert.equal(parse(text).base, 'main')
  assert.doesNotMatch(text, /""/)

  const { index, errors } = await loadBranches(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual(index.get(saved.key), { folder: 'GH-42', branch: 'gh-42', base: 'main' })
})

test('saveDeclaration does not duplicate an existing invalid declaration', async (t) => {
  const dir = await fixtures(t, {
    [`GH-41/${MISSION_FILE}`]: 'key: daedalforge/missions#41\nnotes: keep me\n',
  })

  await assert.rejects(
    saveDeclaration(dir, { key: 'daedalforge/missions#41', branch: 'gh-41', base: 'main' }),
    /GH-41\/mission\.yml: unknown field\(s\): notes/,
  )
  assert.deepEqual(await readdir(dir), ['GH-41'])
})

test('saveDeclaration serialises two concurrent writes', async (t) => {
  const dir = await fixtures(t, {})

  // Both keys target the `a-1` folder: the second receives a suffix instead
  // of overwriting the first.
  const results = await Promise.allSettled([
    saveDeclaration(dir, { key: 'a#1', branch: 'one', base: 'main' }),
    saveDeclaration(dir, { key: 'a-1', branch: 'two', base: 'main' }),
  ])

  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'fulfilled'])
  const folders = results.map((result) => result.value.folder).sort()
  assert.deepEqual(folders, ['a-1', 'a-1-2'])
  const { index, errors } = await loadBranches(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual([...index.keys()].sort(), ['a#1', 'a-1'])
})

test('saveDeclaration does not write into an unreadable declaration folder', async (t) => {
  const dir = await fixtures(t, {})
  // `mission.yml` is a folder: the file cannot be read.
  await mkdir(join(dir, 'a-1', MISSION_FILE), { recursive: true })

  const saved = await saveDeclaration(dir, { key: 'a#1', branch: 'x', base: 'main' })
  assert.equal(saved.folder, 'a-1-2')
  const { index, errors } = await loadBranches(dir)
  // The unreadable folder is still reported, and the valid declaration is readable.
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /a-1\/mission\.yml/)
  assert.equal(index.get('a#1').folder, 'a-1-2')
})

test('saveDeclaration always derives the folder from the key', async (t) => {
  const dir = await fixtures(t, {})

  const saved = await saveDeclaration(dir, { key: '../../escape', branch: 'x', base: 'main' })
  assert.equal(saved.folder, 'escape')
  assert.deepEqual(await readdir(dir), ['escape'])
})

/** Two repositories without a declared board: a repository no longer carries a tracker. */
const PROJECTS = [
  { id: 'clienthub', name: 'Clienthub', repo: '~/projects/clienthub' },
  { id: 'backend', name: 'Backend', repo: '~/projects/backend' },
]

test('the same key in two projects is two missions', async (t) => {
  const dir = await fixtures(t, {
    'clienthub-SOC-1493/mission.yml': 'key: SOC-1493\nproject: clienthub\nbranch: feat/soc-1493\n',
    'backend-SOC-1493/mission.yml': 'key: SOC-1493\nproject: backend\nbranch: feat/soc-1493\n',
  })

  const { index, byProject, duplicates, errors } = await loadBranches(dir, { projects: PROJECTS })
  assert.deepEqual(errors, [])
  assert.equal(index.size, 1)
  assert.deepEqual([...duplicates], ['SOC-1493'])
  assert.equal(byProject.get('clienthub\u0000SOC-1493').folder, 'clienthub-SOC-1493')
  assert.equal(byProject.get('backend\u0000SOC-1493').folder, 'backend-SOC-1493')
})

test('the same key twice in one project names the folders', async (t) => {
  const dir = await fixtures(t, {
    'A/mission.yml': 'key: SOC-1493\nproject: clienthub\n',
    'B/mission.yml': 'key: SOC-1493\nproject: clienthub\n',
  })

  const { errors } = await loadBranches(dir, { projects: PROJECTS })
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /B\/mission\.yml: key "SOC-1493" is already declared in A\/mission\.yml for project clienthub/)
})

test('a folder without project stays without a repository, even alone on its board', async (t) => {
  const dir = await fixtures(t, {
    'SOC-1493/mission.yml': 'key: SOC-1493\nbranch: feat/soc-1493\n',
  })
  const single = [PROJECTS[0]]

  const { byProject, projectByKey, errors } = await loadBranches(dir, { projects: single })
  assert.deepEqual(errors, [])
  assert.equal(projectByKey.get('SOC-1493'), null)
  assert.equal(byProject.get('\u0000SOC-1493').folder, 'SOC-1493')
})

test('a folder without project stays without a repository when several repositories exist', async (t) => {
  const dir = await fixtures(t, {
    'SOC-1493/mission.yml': 'key: SOC-1493\n',
  })

  const { byProject, projectByKey, errors } = await loadBranches(dir, { projects: PROJECTS })
  assert.deepEqual(errors, [])
  assert.equal(projectByKey.get('SOC-1493'), null)
  assert.equal(byProject.get('\u0000SOC-1493').folder, 'SOC-1493')
})

test('attachBranches attaches the complete pairs of a split mission', () => {
  const pairs = [
    { branch: 'fix/mis-90-p1', base: 'main' },
    { branch: 'fix/mis-90-p2', base: 'fix/mis-90-p1' },
  ]
  const index = new Map([['MIS-90', { folder: 'MIS-90', branch: 'fix/mis-90-p1', base: 'main', branches: pairs }]])

  const [attached] = attachBranches([{ key: 'MIS-90', title: 'Split' }], index)
  assert.equal(attached.branch, 'fix/mis-90-p1')
  assert.deepEqual(attached.branches, pairs)

  // A one-pair declaration gains no field: its shape does not change.
  const [legacy] = attachBranches([{ key: 'daedalforge/missions#41' }], new Map([
    ['daedalforge/missions#41', { folder: 'M', branch: 'gh-41', base: 'main' }],
  ]))
  assert.equal(Object.hasOwn(legacy, 'branches'), false)
})

test('attachBranches follows the identity (project, key)', () => {
  const index = new Map([['SOC-1493', { folder: 'legacy', branch: 'a', base: null }]])
  const byProject = new Map([
    ['clienthub\u0000SOC-1493', { key: 'SOC-1493', project: 'clienthub', folder: 'clienthub-SOC-1493', branch: 'b', base: null }],
  ])

  const attached = attachBranches([{ key: 'SOC-1493', project: 'clienthub' }], index, byProject)
  assert.equal(attached[0].folder, 'clienthub-SOC-1493')
  assert.equal(attached[0].branch, 'b')
})

test('saveDeclaration adopts the folder without project when the project arrives', async (t) => {
  const dir = await fixtures(t, {
    'SOC-1493/mission.yml': 'key: SOC-1493\nbranch: feat/soc-1493\n',
  })

  const saved = await saveDeclaration(dir, { key: 'SOC-1493', project: 'clienthub', branch: 'feat/soc-1493', base: 'main' })
  assert.equal(saved.folder, 'SOC-1493')
  assert.equal(saved.project, 'clienthub')
  assert.equal(parse(await readFile(join(dir, saved.folder, MISSION_FILE), 'utf8')).project, 'clienthub')
})

test('saveDeclaration creates a prefixed folder when the slug is taken', async (t) => {
  const dir = await fixtures(t, {
    'SOC-1493/mission.yml': 'key: SOC-1493\nproject: backend\nbranch: feat/backend\n',
  })

  const saved = await saveDeclaration(dir, { key: 'SOC-1493', project: 'clienthub', branch: 'feat/clienthub', base: 'main' })
  assert.equal(saved.folder, 'clienthub-SOC-1493')
  const { byProject, errors } = await loadBranches(dir, { projects: PROJECTS })
  assert.deepEqual(errors, [])
  assert.equal(byProject.get('clienthub\u0000SOC-1493').folder, 'clienthub-SOC-1493')
  assert.equal(byProject.get('backend\u0000SOC-1493').folder, 'SOC-1493')
})

test('removing the project keeps the mission folder instead of creating a second one', async (t) => {
  // Given two folders for the same key, each in its own project
  const dir = await fixtures(t, {
    'clienthub-SOC-1493/mission.yml': 'key: SOC-1493\nproject: clienthub\nbranch: feat/soc-1493\nbase: main\n',
    'backend-SOC-1493/mission.yml': 'key: SOC-1493\nproject: backend\nbranch: feat/soc-1493\nbase: main\n',
  })

  // When the panel removes the project from the first folder
  const saved = await saveDeclaration(dir, {
    key: 'SOC-1493', folder: 'clienthub-SOC-1493', project: null,
  })

  // Then the declaration stays in the named folder, without a project
  assert.equal(saved.folder, 'clienthub-SOC-1493')
  assert.equal(saved.project, null)
  const { byProject, duplicates } = await loadBranches(dir, { projects: PROJECTS })
  assert.equal(byProject.get('\u0000SOC-1493').folder, 'clienthub-SOC-1493')
  assert.equal(byProject.get('backend\u0000SOC-1493').folder, 'backend-SOC-1493')
  assert.ok(duplicates.has('SOC-1493'))
  assert.equal((await readdir(dir)).length, 2)
})
