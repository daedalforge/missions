import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import YAML, { parse } from 'yaml'

import { loadProjects } from '../lib/projects.js'
import {
  ACTION_FLOW_KIND,
  ACTION_MODEL_DIR,
  LOCAL_ACTION_MODEL_DIR,
  STATUS_STATES,
  WORKFLOWS,
  actionFlowDirs,
  createWorkflow,
  descriptionError,
  documentStub,
  fileActionFlow,
  fileModel,
  isWorkflowKey,
  loadActionFlows,
  loadWorkflows,
  readActionFlow,
  readHeadings,
  retitleDocument,
  saveActionFlow,
  scopeOf,
  readWorkflow,
  saveWorkflow,
  slugify,
  expectedDocument,
  LOCAL_MODEL_DIR,
  LOCAL_MODELS_DIR,
  MODELS_DIR,
  validateActionFlow,
  validateModel,
  workflowDirs,
} from '../lib/workflows.js'

/**
 * The model of a step, against its document and the workspace vocabulary.
 *
 * A model cites the document's headings: that is the only thing that keeps the
 * two from silently diverging. Anything that cannot be checked here is an
 * error — an unknown key, an invented state, a gesture nobody reaches.
 */
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const MODELS = join(ROOT, 'workflows', 'model')
const { canonical } = await loadProjects(join(ROOT, 'test', 'fixtures', 'projects.yml'))
const STATES = canonical.states

const HEADINGS = [
  { level: 1, text: 'Framing' },
  { level: 2, text: 'What we do' },
  { level: 2, text: 'On the tracker' },
]

/** A minimal, valid model, that each test breaks in exactly one way. */
function model(over = {}) {
  return {
    workflow: 'framing',
    title: 'Framing',
    document: 'workflows/framing.md',
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [
      { id: 'read', label: 'Read the ticket', section: 'What we do', writer: 'session' },
    ],
    edges: [
      { from: 'to-refine', to: 'read' },
      { from: 'read', to: 'ready' },
    ],
    ...over,
  }
}

function valid(doc, over = {}) {
  return validateModel(doc, { headings: HEADINGS, states: STATES, workflow: 'framing', ...over })
}

function codes(result) {
  return result.errors.map((error) => error.code)
}

test('the five repository models are valid and agree with their documents', async () => {
  const { workflows } = await loadWorkflows(MODELS, { states: STATES })

  assert.equal(workflows.length, 5)
  assert.deepEqual(workflows.map((entry) => entry.workflow), [...WORKFLOWS, 'statuses'])
  for (const entry of workflows) {
    assert.deepEqual(entry.errors, [], `${entry.workflow}: ${JSON.stringify(entry.errors)}`)
    assert.deepEqual(entry.orphanSections, [])
    assert.ok(entry.kind === 'statuses' || entry.kind === 'step')
    if (entry.kind === 'statuses') {
      // The statuses workflow is the vocabulary itself, in its order.
      assert.deepEqual(entry.nodes.map((node) => node.id), STATES)
      assert.ok(entry.nodes.every((node) => node.label && node.description && node.tracker))
      continue
    }
    // Review is the short step: recording a cited validation, the split and
    // the two returns still describe eight gestures; the other steps are longer.
    assert.ok(entry.nodes.length >= 8, `${entry.workflow} carries its steps`)
    assert.ok(entry.edges.length >= entry.nodes.length, `${entry.workflow} carries its arcs`)
    // Every step comes from a heading of the document: that is the concordance.
    for (const node of entry.nodes) {
      assert.ok(entry.headings.includes(node.section), `${entry.workflow}/${node.id} cites "${node.section}"`)
    }
  }
})

test('closure leaves the merge to the requester, never to the session', async () => {
  const { workflows } = await loadWorkflows(MODELS, { states: STATES })
  const closure = workflows.find((entry) => entry.workflow === 'closure')
  assert.ok(closure, 'the closure model is loaded')

  const merger = closure.nodes.find((node) => node.id === 'merge')
  assert.ok(merger, 'the merge step exists')
  assert.equal(merger.writer, 'requester', 'the merge is the requester\'s step')

  // No merge step, even a future one, can fall back to the session.
  for (const node of closure.nodes) {
    if (/merge/i.test(`${node.id} ${node.label}`)) {
      assert.equal(node.writer, 'requester', `${node.id} cannot be written by the session`)
    }
  }

  assert.equal(closure.nodes.find((node) => node.id === 'close-ticket')?.writer, 'requester')
  assert.equal(closure.nodes.find((node) => node.id === 'delete-branch')?.writer, 'requester')
  assert.equal(closure.nodes.find((node) => node.id === 'record-delivery')?.writer, 'session')
})

test('a document heading without a step is an orphan section, not an error', () => {
  const result = valid(model())

  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.orphanSections, ['On the tracker'])
})

test('a section absent from the document is refused', () => {
  const doc = model()
  doc.nodes[0].section = 'What we do not do'
  const result = valid(doc)

  assert.deepEqual(codes(result), ['absent-section'])
  assert.equal(result.errors[0].field, 'nodes[0].section')
})

test('an invented state, as entry or as exit, is refused', () => {
  const entry = valid(model({ entry: 'refined' }))
  assert.ok(codes(entry).includes('unknown-state'))

  const exit = valid(model({ exit: ['shipped'] }))
  assert.ok(codes(exit).includes('unknown-state'))
})

test('an unknown key is refused, at the root as in a step', () => {
  const root = valid(model({ steps: [] }))
  assert.deepEqual(codes(root), ['unknown-key'])
  assert.equal(root.errors[0].field, 'steps')

  const doc = model()
  doc.nodes[0].owner = 'me'
  const step = valid(doc)
  assert.deepEqual(codes(step), ['unknown-key'])
  assert.equal(step.errors[0].field, 'nodes[0].owner')
})

test('a duplicate id, or the name of a state, is refused', () => {
  const doc = model()
  doc.nodes.push({ ...doc.nodes[0] })
  assert.ok(codes(valid(doc)).includes('duplicate-id'))

  const conflict = model()
  conflict.nodes[0].id = 'ready'
  assert.ok(codes(valid(conflict)).includes('conflicting-id'))
})

test('an unknown writer is refused', () => {
  const doc = model()
  doc.nodes[0].writer = 'robot'
  const result = valid(doc)

  assert.deepEqual(codes(result), ['unknown-writer'])
  assert.equal(result.errors[0].field, 'nodes[0].writer')
})

test('an orphan arc, a loop and a duplicate arc are refused', () => {
  const orphan = valid(model({ edges: [{ from: 'to-refine', to: 'read' }, { from: 'read', to: 'shipped' }] }))
  assert.ok(codes(orphan).includes('orphan-arc'))

  const loop = valid(model({ edges: [{ from: 'read', to: 'read' }] }))
  assert.ok(codes(loop).includes('arc-loop'))

  const duplicate = valid(model({
    edges: [
      { from: 'to-refine', to: 'read' },
      { from: 'to-refine', to: 'read' },
      { from: 'read', to: 'ready' },
    ],
  }))
  assert.ok(codes(duplicate).includes('duplicate-arc'))
})

test('an unreachable step and an unreachable exit are refused', () => {
  const doc = model()
  doc.nodes.push({ id: 'forgotten', label: 'Forgotten step', section: 'What we do', writer: 'session' })
  const result = valid(doc)
  assert.ok(codes(result).includes('step-unreachable'))

  const noExit = valid(model({ edges: [{ from: 'to-refine', to: 'read' }] }))
  assert.ok(codes(noExit).includes('unreachable-exit'))
})

test('saveWorkflow writes rereadable YAML and writes nothing when the model is invalid', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## What we do\n', 'utf8')

  const saved = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', model(), { states: STATES })
  assert.deepEqual(saved.errors, [])
  const file = join(dir, 'workflows', 'model', 'framing.yml')
  const written = await readFile(file, 'utf8')

  assert.deepEqual(parse(written), {
    workflow: 'framing',
    title: 'Framing',
    document: 'workflows/framing.md',
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [{ id: 'read', label: 'Read the ticket', section: 'What we do', writer: 'session' }],
    edges: [{ from: 'to-refine', to: 'read' }, { from: 'read', to: 'ready' }],
  })

  const refused = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', model({ exit: ['shipped'] }), { states: STATES })
  assert.ok(codes(refused).includes('unknown-state'))
  assert.equal(await readFile(file, 'utf8'), written, 'the refused file stays intact')
})

test('saveWorkflow refuses every unreadable edit, without touching the model or the document', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-refusal-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  const document = join(dir, 'workflows', 'framing.md')
  await writeFile(document, '# Framing\n\n## What we do\n', 'utf8')

  // Given: a valid model written once, and its document in place.
  assert.deepEqual((await saveWorkflow(models, 'framing', model(), { states: STATES })).errors, [])
  const file = join(models, 'framing.yml')
  const writtenYaml = await readFile(file, 'utf8')
  const writtenDocument = await readFile(document, 'utf8')

  // When: each unreadable edit is saved, one by one.
  const refusals = [
    ['an empty title', model({ title: '   ' }), 'title', 'missing-title'],
    ['an unknown entry', model({ entry: 'shipped' }), 'entry', 'unknown-state'],
    ['an unknown exit', model({ exit: ['shipped'] }), 'exit', 'unknown-state'],
    ['a duplicate exit', model({ exit: ['ready', 'ready'] }), 'exit', 'duplicate-state'],
    ['an entry that is also an exit', model({ exit: ['to-refine'] }), 'exit', 'confused-exit'],
    ['a 281-character description', model({ description: 'x'.repeat(281) }), 'description', 'invalid-description'],
  ]

  // Then: each refusal names its field and its reason, and nothing moved on disk.
  for (const [label, doc, field, code] of refusals) {
    const result = await saveWorkflow(models, 'framing', doc, { states: STATES })
    assert.deepEqual(codes(result), [code], label)
    assert.equal(result.errors[0].field, field, label)
  }
  assert.equal(await readFile(file, 'utf8'), writtenYaml, 'the refused model stays intact')
  assert.equal(await readFile(document, 'utf8'), writtenDocument, 'the refused document stays intact')
})

test('saveWorkflow does not rewrite the document when the title does not change', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-preserve-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  const document = join(dir, 'workflows', 'framing.md')
  await writeFile(document, '# Framing\n\n## What we do\n', 'utf8')

  // Given: a document dated yesterday, that only a write would move.
  const date = new Date('2026-11-12T08:00:00Z')
  await utimes(document, date, date)
  const before = await stat(document)

  // When: the model is saved without changing its title.
  assert.deepEqual((await saveWorkflow(models, 'framing', model(), { states: STATES })).errors, [])

  // Then: the document keeps its content and its modification date.
  const after = await stat(document)
  assert.equal(await readFile(document, 'utf8'), '# Framing\n\n## What we do\n')
  assert.equal(after.mtimeMs, before.mtimeMs, 'the document is not rewritten when the title does not change')
})

test('an absent file and an absent document are reported, without throwing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-read-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const entry = await readWorkflow(join(dir, 'workflows', 'model'), 'framing', { states: STATES })
  assert.equal(entry.text, null)
  assert.deepEqual(codes(entry), ['absent-document', 'absent-file'])
})

test('a broken YAML is a fault of the file, not of the panel', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-broken-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n', 'utf8')
  await writeFile(join(dir, 'workflows', 'model', 'framing.yml'), 'nodes: [\n', 'utf8')

  const entry = await readWorkflow(join(dir, 'workflows', 'model'), 'framing', { states: STATES })
  assert.ok(codes(entry).includes('invalid-yaml'), JSON.stringify(entry.errors))
  assert.equal(entry.nodes.length, 0)
})

test('headings inside a code block are not headings', () => {
  const headings = readHeadings('# Study\n\n```sh\n# not a heading\n```\n\n## Real section\n')
  assert.deepEqual(headings.map((heading) => heading.text), ['Study', 'Real section'])
  assert.equal(headings[1].path, 'Study › Real section')
})

test('fileModel orders the keys and drops empty fields', () => {
  const doc = model()
  doc.nodes[0].gate = ''
  const written = fileModel(doc)
  assert.deepEqual(Object.keys(written), ['workflow', 'title', 'document', 'entry', 'exit', 'nodes', 'edges'])
  assert.deepEqual(Object.keys(written.edges[0]), ['from', 'to'], 'an arc without a condition carries no `when`')
  const ordered = YAML.stringify(written, { lineWidth: 0 })
  const positions = ['workflow:', 'title:', 'document:', 'entry:', 'exit:', 'nodes:', 'edges:'].map((key) => ordered.indexOf(key))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'the keys come out in schema order')
  assert.ok(!ordered.includes('gate:'), 'an empty field is not written')
})

/** The statuses workflow: six canonical states, a chain of events. */
function statuses(over = {}) {
  return {
    workflow: 'statuses',
    kind: 'statuses',
    title: 'Mission statuses',
    document: 'workflows/statuses.md',
    entry: 'to-refine',
    exit: ['done'],
    nodes: STATES.map((id) => ({ id, label: id, description: `The ${id} state.`, tracker: `label ${id}` })),
    edges: [
      { from: 'to-refine', to: 'ready' },
      { from: 'ready', to: 'in-progress' },
      { from: 'in-progress', to: 'in-review' },
      { from: 'in-review', to: 'ready-for-prod' },
      { from: 'ready-for-prod', to: 'done' },
    ],
    ...over,
  }
}

function validStatuses(doc) {
  return validateModel(doc, { headings: [], states: STATES, workflow: 'statuses' })
}

test('a valid statuses workflow follows the vocabulary and its order', () => {
  const result = validStatuses(statuses())

  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.orphanSections, [])
})

test('an unknown state, a duplicate or a wrong order is refused in the statuses', () => {
  const unknown = statuses()
  unknown.nodes[0] = { ...unknown.nodes[0], id: 'refined' }
  assert.ok(codes(validStatuses(unknown)).includes('unknown-state'))

  const duplicate = statuses()
  duplicate.nodes[1] = { ...duplicate.nodes[1], id: 'to-refine' }
  assert.ok(codes(validStatuses(duplicate)).includes('duplicate-id'))

  const unordered = statuses()
  unordered.nodes = [unordered.nodes[1], unordered.nodes[0], ...unordered.nodes.slice(2)]
  assert.ok(codes(validStatuses(unordered)).includes('unordered-states'))
})

test('an unknown statuses arc, a loop or a duplicate arc are refused', () => {
  const orphan = statuses({ edges: [...statuses().edges, { from: 'done', to: 'shipped' }] })
  assert.ok(codes(validStatuses(orphan)).includes('orphan-arc'))

  const loop = statuses({ edges: [...statuses().edges, { from: 'ready', to: 'ready' }] })
  assert.ok(codes(validStatuses(loop)).includes('arc-loop'))

  const duplicate = statuses({ edges: [...statuses().edges, { from: 'to-refine', to: 'ready' }] })
  assert.ok(codes(validStatuses(duplicate)).includes('duplicate-arc'))
})

test('an unknown kind or a step key in the statuses is refused', () => {
  const kind = statuses({ kind: 'other' })
  assert.ok(codes(validStatuses(kind)).includes('unknown-kind'))

  const doc = statuses()
  doc.nodes[0] = { ...doc.nodes[0], section: 'What we do' }
  const key = validStatuses(doc)
  assert.ok(codes(key).includes('unknown-key'))
  assert.equal(key.errors[0].field, 'nodes[0].section')
})

test('a statuses arc carries a condition, a writer, an artifact and a gate', () => {
  const doc = statuses()
  doc.edges[0] = { ...doc.edges[0], when: 'framing validated', writer: 'session', artifact: 'native Todo status', gate: 'the requester\'s agreement' }
  assert.deepEqual(validStatuses(doc).errors, [])

  const loop = statuses()
  loop.edges[0] = { ...loop.edges[0], writer: 'robot' }
  assert.ok(codes(validStatuses(loop)).includes('unknown-writer'))
})

test('the six states of the statuses model come from the workspace vocabulary', () => {
  assert.deepEqual(STATUS_STATES.map((state) => state.id), STATES)
  assert.deepEqual(
    STATUS_STATES.map((state) => state.label),
    ['To refine', 'Ready', 'In progress', 'In review', 'Ready for prod', 'Done'],
  )
  for (const state of STATUS_STATES) {
    assert.ok(state.label && state.description && state.tracker, state.id)
  }
})

test('isWorkflowKey accepts the folder\'s keys and refuses the rest', () => {
  assert.ok(isWorkflowKey('statuses'))
  assert.ok(isWorkflowKey('my-workflow'))
  assert.ok(!isWorkflowKey('../main'))
  assert.ok(!isWorkflowKey('My-Workflow'))
  assert.ok(!isWorkflowKey('workflows/statuses'))
})

test('slugify derives a readable key from a free title', () => {
  // The key is the title, folded: lower case, punctuation turned into dashes,
  // the dashes on the edges removed — the same function for the API and the panel.
  assert.equal(slugify('Open incidents'), 'open-incidents')
  assert.equal(slugify('Mixed CASE title'), 'mixed-case-title')
  assert.equal(slugify('Hello & World'), 'hello-world')
  assert.equal(slugify('  Already   seen !  '), 'already-seen', 'the edges and the duplicates fold away')
  assert.equal(slugify('!!! ???'), '', 'a title without a letter produces no key')
  assert.equal(slugify('A'.repeat(120)).length, 80, 'the key fits in 80 characters')
  assert.equal(slugify('A'.repeat(120)).endsWith('-'), false, 'the cut leaves no trailing dash')
})

test('the description spans several lines, in 280 characters', () => {
  assert.equal(descriptionError('The workspace incidents.'), null)
  assert.equal(descriptionError(''), null, 'an empty description is allowed')
  assert.equal(descriptionError('two\nlines'), null, 'a line break is a description, not a fault')
  assert.equal(descriptionError('two\r\nlines'), null)
  assert.equal(descriptionError('\n'), null, 'blank characters alone do not count')
  assert.ok(descriptionError('x'.repeat(281)))
  assert.equal(descriptionError('x'.repeat(280)), null)
})

test('the document stub opens the section of a steps workflow', () => {
  assert.equal(documentStub('Incidents', 'step'), '# Incidents\n\n## What we do\n')
  assert.equal(documentStub('Statuses', 'statuses'), '# Statuses\n', 'a statuses vocabulary cites no section')
  assert.equal(retitleDocument('# Old\n\n## What we do\n', 'New'), '# New\n\n## What we do\n')
  assert.equal(retitleDocument('## Untitled\n', 'New'), '# New\n\n## Untitled\n', 'the missing title is added, nothing is lost')
})

test('saveWorkflow renames the document title when the model changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-retitle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## What we do\n', 'utf8')

  const saved = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', model({ title: 'Framing renamed' }), { states: STATES })
  assert.deepEqual(saved.errors, [])

  assert.equal(
    await readFile(join(dir, 'workflows', 'framing.md'), 'utf8'),
    '# Framing renamed\n\n## What we do\n',
    'the title lives in the model, the document follows',
  )
})

test('saveWorkflow does not invent the document of a model that has none', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-nodoc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })

  const saved = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', model(), { states: STATES })
  assert.deepEqual(saved.errors, [])
  assert.equal(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8').catch(() => null), null, 'no document created')
})

test('createWorkflow takes only the title, the description and the type', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-create-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const created = await createWorkflow(models, {
    title: 'Open incidents',
    description: 'The incidents left to handle.',
    kind: 'step',
  }, { states: STATES })

  assert.deepEqual(created.errors, [])
  assert.equal(created.entry.workflow, 'open-incidents', 'the key is the slug of the title')
  assert.equal(created.entry.title, 'Open incidents')
  assert.equal(created.entry.description, 'The incidents left to handle.')
  assert.equal(created.entry.document, 'workflows/open-incidents.md', 'the document follows the key')
  assert.equal(created.entry.entry, 'to-refine', 'the entry starts from the canonical state')
  assert.deepEqual(created.entry.exit, ['done'], 'the exit starts from the final state')
  assert.deepEqual(created.entry.nodes, [])

  const written = parse(await readFile(join(models, 'open-incidents.yml'), 'utf8'))
  assert.equal(written.description, 'The incidents left to handle.')
  assert.deepEqual(written.nodes, [])
  assert.deepEqual(written.edges, [])
  assert.equal(
    await readFile(join(dir, 'workflows', 'open-incidents.md'), 'utf8'),
    '# Open incidents\n\n## What we do\n',
    'the stub opens the section the first step will cite',
  )

  const again = await createWorkflow(models, { title: 'Open incidents', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(again), ['duplicate-key'])
  assert.equal(parse(await readFile(join(models, 'open-incidents.yml'), 'utf8')).title, 'Open incidents')
})

test('createWorkflow refuses an empty title, a title without a key and an unknown type', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-create-refusal-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const noTitle = await createWorkflow(models, { title: '   ', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(noTitle), ['missing-title'])

  const noKey = await createWorkflow(models, { title: '!!! ???', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(noKey), ['invalid-key'], 'a title without a letter produces no key')

  const type = await createWorkflow(models, { title: 'Incidents', kind: 'other' }, { states: STATES })
  assert.deepEqual(codes(type), ['unknown-kind'])
})

test('createWorkflow keeps the caller\'s word when it names its key or its document', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-create-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const key = await createWorkflow(models, {
    workflow: '../main', title: 'Leak', kind: 'step', document: 'workflows/main.md', entry: 'to-refine', exit: ['ready'],
  }, { states: STATES })
  assert.deepEqual(codes(key), ['invalid-key'])

  const document = await createWorkflow(models, {
    workflow: 'incidents', title: 'Incidents', kind: 'step', document: '../incidents.md', entry: 'to-refine', exit: ['ready'],
  }, { states: STATES })
  assert.deepEqual(codes(document), ['invalid-document'])

  const exit = await createWorkflow(models, {
    workflow: 'incidents', title: 'Incidents', kind: 'step', document: 'workflows/incidents.md', entry: 'to-refine', exit: ['shipped'],
  }, { states: STATES })
  assert.deepEqual(codes(exit), ['unknown-state'])
})

test('createWorkflow prefills the six states of a statuses workflow', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-create-statuses-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const created = await createWorkflow(models, { title: 'Statuses bis', kind: 'statuses' }, { states: STATES })

  assert.deepEqual(created.errors, [])
  assert.equal(created.entry.workflow, 'statuses-bis')
  assert.deepEqual(created.entry.nodes.map((node) => node.id), STATES)
  assert.deepEqual(created.entry.edges, [])
  assert.ok(created.entry.nodes.every((node) => node.label && node.tracker))
  assert.equal(
    await readFile(join(dir, 'workflows', 'statuses-bis.md'), 'utf8'),
    '# Statuses bis\n',
    'a statuses workflow is its own vocabulary: no section to open',
  )
})

test('the key derives from the title and refuses a meaningless title', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-slug-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const revision = await createWorkflow(models, { title: 'Revision of the requests', kind: 'step' }, { states: STATES })
  assert.deepEqual(revision.errors, [])
  assert.equal(revision.entry.workflow, 'revision-of-the-requests')
  assert.equal(revision.entry.document, 'workflows/revision-of-the-requests.md')

  const empty = await createWorkflow(models, { title: '---', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(empty), ['invalid-key'])
  assert.equal(await readFile(join(models, '---.yml'), 'utf8').catch(() => null), null, 'no model written')
  assert.equal(await readFile(join(dir, 'workflows', '---.md'), 'utf8').catch(() => null), null, 'no document written')

  const multiline = await createWorkflow(models, { title: 'Two\nlines', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(multiline), ['invalid-title'])
})

test('a key or document collision refuses the creation, without writing anything', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-collision-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(join(dir, 'workflows'), { recursive: true })

  // The model exists, the document does not: the refusal names the key.
  await mkdir(models, { recursive: true })
  await writeFile(join(models, 'incidents.yml'), 'workflow: incidents\n', 'utf8')
  // A frozen date: a write, even an identical one, would move it.
  const date = new Date('2026-11-12T08:00:00Z')
  await utimes(join(models, 'incidents.yml'), date, date)
  const modelBefore = await stat(join(models, 'incidents.yml'))
  const byModel = await createWorkflow(models, { title: 'Incidents', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(byModel), ['duplicate-key'])
  assert.equal(await readFile(join(dir, 'workflows', 'incidents.md'), 'utf8').catch(() => null), null)
  assert.equal((await stat(join(models, 'incidents.yml'))).mtimeMs, modelBefore.mtimeMs, 'the existing model is not rewritten')

  // The document exists alone: the refusal names the document, the model stays absent.
  await writeFile(join(dir, 'workflows', 'reviews.md'), '# Reviews\n', 'utf8')
  await utimes(join(dir, 'workflows', 'reviews.md'), date, date)
  const documentBefore = await stat(join(dir, 'workflows', 'reviews.md'))
  const byDocument = await createWorkflow(models, { title: 'Reviews', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(byDocument), ['duplicate-document'])
  assert.equal(await readFile(join(dir, 'workflows', 'reviews.md'), 'utf8'), '# Reviews\n', 'the existing document stays intact')
  assert.equal((await stat(join(dir, 'workflows', 'reviews.md'))).mtimeMs, documentBefore.mtimeMs, 'the existing document is not rewritten')
  assert.equal(await readFile(join(models, 'reviews.yml'), 'utf8').catch(() => null), null, 'no partial model')
})
test('a file added to the folder appears in the list, even broken', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-list-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  const created = await createWorkflow(join(dir, 'workflows', 'model'), {
    workflow: 'statuses', title: 'Statuses', kind: 'statuses', document: 'workflows/statuses.md', entry: 'to-refine', exit: ['done'],
  }, { states: STATES })
  assert.deepEqual(created.errors, [])
  await writeFile(join(dir, 'workflows', 'model', 'trial.yml'), 'nodes: [\n', 'utf8')

  const { workflows } = await loadWorkflows(join(dir, 'workflows', 'model'), { states: STATES })
  assert.deepEqual(workflows.map((entry) => entry.workflow), ['trial', 'statuses'])
  assert.ok(codes(workflows[0]).includes('invalid-yaml'))
  assert.equal(workflows[0].kind, 'step')
  assert.equal(workflows[1].kind, 'statuses')
})

test('the folder tells the scope, and each scope has its document', () => {
  assert.equal(scopeOf(MODELS), 'model')
  assert.equal(scopeOf(join(ROOT, 'workflows', 'local', 'model')), 'local')
  assert.equal(scopeOf(LOCAL_MODELS_DIR), 'local', 'the default folder is local')
  assert.equal(expectedDocument('model', 'framing'), 'workflows/framing.md')
  assert.equal(expectedDocument('local', 'framing'), 'workflows/local/framing.md')
  assert.equal(LOCAL_MODEL_DIR, 'workflows/local/model')
})

test('workflowDirs returns the package folders without projectsFile, and derives them from the file otherwise', async (t) => {
  // Given: a projects file in a temporary repository.
  const dir = await mkdtemp(join(tmpdir(), 'workflows-dirs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const projectsFile = pathToFileURL(join(dir, 'missions', 'projects.yml'))

  // When
  const defaults = workflowDirs(undefined)
  const derived = workflowDirs(projectsFile)

  // Then: without a projects file, the folders are the ones the package already reads.
  assert.equal(defaults.modelsDir.href, MODELS_DIR.href)
  assert.equal(defaults.localModelsDir.href, LOCAL_MODELS_DIR.href)
  // With it, both folders stay next to `projects.yml`.
  assert.equal(derived.modelsDir.href, pathToFileURL(join(dir, 'workflows', 'model') + '/').href)
  assert.equal(derived.localModelsDir.href, pathToFileURL(join(dir, 'workflows', 'local', 'model') + '/').href)
})

test('createWorkflow writes the local creation into the local folder returned by workflowDirs', async (t) => {
  // Given: the folders derived from a temporary projects file.
  const dir = await mkdtemp(join(tmpdir(), 'workflows-dirs-create-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { modelsDir } = workflowDirs(pathToFileURL(join(dir, 'missions', 'projects.yml')))

  // When
  const created = await createWorkflow(modelsDir, { title: 'Local draft', kind: 'step', local: true }, { states: STATES })

  // Then: the model and its document are under `workflows/local/`, not under an `undefined/`.
  assert.deepEqual(created.errors, [])
  assert.equal(created.entry.local, true)
  assert.equal(created.entry.file, 'workflows/local/model/local-draft.yml')
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'local-draft.yml'), 'utf8').then(() => true), true)
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'local-draft.md'), 'utf8'), '# Local draft\n\n## What we do\n')
  assert.equal(await readFile(join(dir, 'undefined', 'local', 'model', 'local-draft.yml'), 'utf8').catch(() => null), null, 'no undefined/ folder')
})

test('validateModel refuses a document outside its workflow folder', () => {
  const localOutsideFolder = valid(model({ document: 'workflows/framing.md' }), { scope: 'local' })
  assert.deepEqual(codes(localOutsideFolder), ['document-outside-folder'])

  const versionedOutsideFolder = valid(model({ document: 'workflows/local/framing.md' }), { scope: 'model' })
  assert.deepEqual(codes(versionedOutsideFolder), ['document-outside-folder'])

  assert.deepEqual(valid(model({ document: 'workflows/local/framing.md' }), { scope: 'local' }).errors, [])
})

test('fileModel writes a multi-line description as a rereadable YAML block', () => {
  const description = 'A first line.\nA second line.'
  const written = YAML.stringify(fileModel(model({ description })), { lineWidth: 0 })
  assert.match(written, /description: \|-/)
  assert.equal(YAML.parse(written).description, description)
})

test('createWorkflow files a local workflow under workflows/local/', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-create-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const created = await createWorkflow(models, {
    title: 'Local draft',
    description: 'two\nlines',
    kind: 'step',
    local: true,
  }, { states: STATES })

  assert.deepEqual(created.errors, [])
  assert.equal(created.entry.local, true)
  assert.equal(created.entry.file, 'workflows/local/model/local-draft.yml')
  assert.equal(created.entry.document, 'workflows/local/local-draft.md')

  const localModel = join(dir, 'workflows', 'local', 'model', 'local-draft.yml')
  const localDocument = join(dir, 'workflows', 'local', 'local-draft.md')
  const written = parse(await readFile(localModel, 'utf8'))
  assert.equal(written.document, 'workflows/local/local-draft.md')
  assert.equal(written.description, 'two\nlines')
  assert.match(await readFile(localModel, 'utf8'), /description: \|-/)
  assert.equal(await readFile(localDocument, 'utf8'), '# Local draft\n\n## What we do\n')
  assert.equal(await readFile(join(models, 'local-draft.yml'), 'utf8').catch(() => null), null, 'nothing in the versioned folder')
  assert.equal(await readFile(join(dir, 'workflows', 'local-draft.md'), 'utf8').catch(() => null), null, 'the document does not stay at the versioned level')
})

test('createWorkflow refuses a key or a document already taken by the other folder', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-collision-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  assert.deepEqual((await createWorkflow(models, { title: 'Incidents', kind: 'step' }, { states: STATES })).errors, [])
  const localOntoVersioned = await createWorkflow(models, { title: 'Incidents', kind: 'step', local: true }, { states: STATES })
  assert.deepEqual(codes(localOntoVersioned), ['duplicate-key'])
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'incidents.yml'), 'utf8').catch(() => null), null, 'no local write')

  const other = await mkdtemp(join(tmpdir(), 'workflows-local-collision-2-'))
  t.after(() => rm(other, { recursive: true, force: true }))
  const otherModels = join(other, 'workflows', 'model')
  assert.deepEqual((await createWorkflow(otherModels, { title: 'Incidents', kind: 'step', local: true }, { states: STATES })).errors, [])
  const versionedOntoLocal = await createWorkflow(otherModels, { title: 'Incidents', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(versionedOntoLocal), ['duplicate-key'])
  assert.equal(await readFile(join(otherModels, 'incidents.yml'), 'utf8').catch(() => null), null, 'no versioned write')

  const third = await mkdtemp(join(tmpdir(), 'workflows-local-doc-collision-'))
  t.after(() => rm(third, { recursive: true, force: true }))
  await mkdir(join(third, 'workflows'), { recursive: true })
  await writeFile(join(third, 'workflows', 'incidents.md'), '# Incidents\n', 'utf8')
  const document = await createWorkflow(join(third, 'workflows', 'model'), {
    title: 'Incidents', kind: 'step', local: true,
  }, { states: STATES })
  assert.deepEqual(codes(document), ['duplicate-document'])
})

test('createWorkflow refuses a local document that cites the versioned folder', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-document-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const created = await createWorkflow(models, {
    workflow: 'incidents',
    title: 'Incidents',
    kind: 'step',
    local: true,
    document: 'workflows/incidents.md',
  }, { states: STATES })

  assert.deepEqual(codes(created), ['document-outside-folder'])
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'incidents.yml'), 'utf8').catch(() => null), null)
})

test('readWorkflow and loadWorkflows report the local folder in file and local', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-read-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await createWorkflow(models, { title: 'Local', kind: 'step', local: true }, { states: STATES })
  await createWorkflow(models, { title: 'Versioned', kind: 'step' }, { states: STATES })

  const local = join(dir, 'workflows', 'local', 'model')
  const entry = await readWorkflow(local, 'local', { states: STATES })
  assert.deepEqual(entry.errors, [])
  assert.equal(entry.local, true)
  assert.equal(entry.file, 'workflows/local/model/local.yml')
  assert.equal(entry.document, 'workflows/local/local.md')

  const { workflows } = await loadWorkflows(local, { states: STATES })
  assert.deepEqual(workflows.map((item) => item.workflow), ['local'])
  assert.equal(workflows[0].local, true)

  const versioned = await readWorkflow(models, 'versioned', { states: STATES })
  assert.equal(versioned.local, false)
  assert.equal(versioned.file, 'workflows/model/versioned.yml')
})

test('saveWorkflow moves the model and the document between the two folders', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-move-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## What we do\n', 'utf8')
  assert.deepEqual((await saveWorkflow(models, 'framing', model(), { states: STATES })).errors, [])

  // Toward local: the model and its document leave together, the `document`
  // field follows the target folder's convention.
  const moved = await saveWorkflow(models, 'framing', model({ title: 'Framing local', description: 'two\nlines' }), { states: STATES, local: true })
  assert.deepEqual(moved.errors, [])
  assert.equal(moved.moved, true)
  assert.equal(moved.local, true)
  assert.equal(moved.model.document, 'workflows/local/framing.md')
  assert.equal(await readFile(join(models, 'framing.yml'), 'utf8').catch(() => null), null, 'the source model is gone')
  assert.equal(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8').catch(() => null), null, 'the source document is gone')
  const localModel = await readFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'utf8')
  assert.match(localModel, /document: workflows\/local\/framing\.md/)
  assert.match(localModel, /title: Framing local/)
  assert.equal(
    await readFile(join(dir, 'workflows', 'local', 'framing.md'), 'utf8'),
    '# Framing local\n\n## What we do\n',
    'the title followed the document through the move',
  )

  // And the return: ticking "Versioned" again brings both files back.
  const back = await saveWorkflow(join(dir, 'workflows', 'local', 'model'), 'framing', moved.model, { states: STATES, local: false })
  assert.deepEqual(back.errors, [])
  assert.equal(back.local, false)
  assert.equal(back.model.document, 'workflows/framing.md')
  assert.ok(await readFile(join(models, 'framing.yml'), 'utf8'))
  assert.ok(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8'))
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'utf8').catch(() => null), null)
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'framing.md'), 'utf8').catch(() => null), null)
})

test('moving a workflow without a document creates none and leaves nothing behind', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-move-nodoc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  assert.deepEqual((await saveWorkflow(models, 'framing', model(), { states: STATES })).errors, [])

  const moved = await saveWorkflow(models, 'framing', model(), { states: STATES, local: true })
  assert.deepEqual(moved.errors, [])
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'framing.md'), 'utf8').catch(() => null), null, 'no invented document')
  assert.equal(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8').catch(() => null), null, 'no source document')
})

test('a colliding move is refused before any write', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-move-collision-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(join(dir, 'workflows', 'local', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## What we do\n', 'utf8')
  assert.deepEqual((await saveWorkflow(models, 'framing', model(), { states: STATES })).errors, [])

  // The target key already exists: nothing moves.
  await writeFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'workflow: framing\n', 'utf8')
  const key = await saveWorkflow(models, 'framing', model(), { states: STATES, local: true })
  assert.equal(key.conflict, true)
  assert.deepEqual(codes(key), ['duplicate-key'])
  assert.ok(await readFile(join(models, 'framing.yml'), 'utf8'), 'the source stays')
  assert.ok(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8'), 'the source document stays')

  // The target document already exists: the source stays too.
  await rm(join(dir, 'workflows', 'local', 'model', 'framing.yml'))
  await writeFile(join(dir, 'workflows', 'local', 'framing.md'), '# Other\n', 'utf8')
  const document = await saveWorkflow(models, 'framing', model(), { states: STATES, local: true })
  assert.equal(document.conflict, true)
  assert.deepEqual(codes(document), ['duplicate-document'])
  assert.ok(await readFile(join(models, 'framing.yml'), 'utf8'))
})

test('saveWorkflow refuses a local document outside workflows/local/', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const local = join(dir, 'workflows', 'local', 'model')
  await mkdir(local, { recursive: true })

  const refused = await saveWorkflow(local, 'framing', model({ document: 'workflows/framing.md' }), { states: STATES })
  assert.deepEqual(codes(refused), ['document-outside-folder'])
  assert.equal(await readFile(join(local, 'framing.yml'), 'utf8').catch(() => null), null, 'nothing is written')
})


/* ------------------------------------------------------------------------- *
 * Action flows: the procedure of one node, cited by its workflow
 * ------------------------------------------------------------------------- */

const ACTIONS = join(ROOT, 'workflows', 'model', 'actions')
const ACTION_WORKFLOWS = [{
  workflow: 'review',
  nodes: [
    { id: 'split', section: 'When the PR is too big', writer: 'session' },
  ],
}]

/** The minimal flow, that each test breaks in exactly one way. */
function flow(over = {}) {
  return {
    kind: ACTION_FLOW_KIND,
    flow: 'splitting',
    title: 'Split a PR that is too big',
    description: 'Turn a PR that is too big into several stacked PRs.',
    workflow: 'review',
    action: 'split',
    section: 'When the PR is too big',
    writer: 'session',
    entry: ['the PR is too big for a serious review'],
    steps: ['Find the PR', 'Read the commits'],
    gate: 'the requester confirmed the split',
    forbidden: ['merging a PR'],
    proof: 'the branch list written by the route',
    ...over,
  }
}

function validFlow(doc, over = {}) {
  return validateActionFlow(doc, { workflows: ACTION_WORKFLOWS, flows: [], file: 'splitting', ...over })
}

test('the repository splitting flow is valid and covers the procedure of the split node', async () => {
  // Given: the repository workflows and the versioned flow that cites one of their nodes.
  const { workflows } = await loadWorkflows(MODELS, { states: STATES })
  const { actionFlows } = await loadActionFlows(ACTIONS, { workflows })

  // When
  const splitting = actionFlows.find((entry) => entry.flow === 'splitting')

  // Then: the flow is valid, linked to the node, and carries the whole procedure.
  assert.ok(splitting, 'the splitting flow is loaded')
  assert.deepEqual(splitting.errors, [])
  assert.equal(splitting.kind, ACTION_FLOW_KIND)
  assert.equal(splitting.flow, 'splitting')
  assert.equal(splitting.workflow, 'review')
  assert.equal(splitting.action, 'split')
  assert.equal(splitting.section, 'When the PR is too big')
  assert.equal(splitting.writer, 'session')
  assert.equal(splitting.file, 'workflows/model/actions/splitting.yml')
  assert.equal(splitting.local, false)
  assert.deepEqual(splitting.counts, { entry: 2, steps: 8, forbidden: 7 })
  const node = workflows.find((entry) => entry.workflow === 'review').nodes.find((item) => item.id === 'split')
  assert.equal(splitting.section, node.section, 'the section agrees with the node')
  assert.equal(splitting.writer, node.writer, 'the writer agrees with the node')
  assert.ok(splitting.gate, 'the gate is filled in')
  assert.ok(splitting.proof, 'the exit proof is filled in')

  // The eight steps of SPLIT_BRIEF are found in the steps.
  const steps = splitting.steps.join('\n')
  for (const fragment of ['gh pr list', 'git log --oneline', 'explicit confirmation', 'git branch', 'Push the branches', 'Retarget', 'POST /missions/api/branches', 'Review section of the journal']) {
    assert.match(steps, new RegExp(fragment, 'i'), `the step ${fragment} is transcribed`)
  }
  // The seven interdictions name the gestures the session does not make.
  const forbidden = splitting.forbidden.join('\n')
  for (const fragment of ['merging', 'closing', 'label', 'approving', 'main', 'force-push', 'creating a new commit']) {
    assert.match(forbidden, new RegExp(fragment, 'i'), `the interdiction ${fragment} is named`)
  }
})

test('a valid action flow cites a known workflow and node', () => {
  assert.deepEqual(validFlow(flow()).errors, [])
})

test('validateActionFlow refuses every schema, list or link mismatch', () => {
  const cases = [
    ['an empty gate', flow({ gate: '   ' }), 'gate', 'missing-gate'],
    ['an unknown writer', flow({ writer: 'robot' }), 'writer', 'unknown-writer'],
    ['a divergent writer', flow({ writer: 'requester' }), 'writer', 'divergent-writer'],
    ['an unknown workflow', flow({ workflow: 'deploy' }), 'workflow', 'unknown-workflow'],
    ['an unknown action', flow({ action: 'deploy' }), 'action', 'unknown-action'],
    ['a divergent section', flow({ section: 'What we observe' }), 'section', 'divergent-section'],
    ['a flow different from the file', flow({ flow: 'other' }), 'flow', 'different-flow'],
    ['a missing kind', flow({ kind: undefined }), 'kind', 'unknown-kind'],
    ['a duplicate step', flow({ steps: ['Read the commits', 'read   the commits'] }), 'steps[1]', 'duplicate-step'],
    ['an empty step', flow({ steps: ['Find the PR', ''] }), 'steps[1]', 'empty-element'],
    ['a missing entry', flow({ entry: [] }), 'entry', 'missing-entry'],
    ['missing steps', flow({ steps: [] }), 'steps', 'missing-steps'],
    ['missing interdictions', flow({ forbidden: [] }), 'forbidden', 'missing-interdictions'],
    ['a missing proof', flow({ proof: ' ' }), 'proof', 'missing-proof'],
    ['a 281-character description', flow({ description: 'x'.repeat(281) }), 'description', 'invalid-description'],
    ['an unknown key', flow({ document: 'workflows/review.md' }), 'document', 'unknown-key'],
  ]

  for (const [label, doc, field, code] of cases) {
    const result = validFlow(doc)
    assert.deepEqual(codes(result), [code], label)
    assert.equal(result.errors[0].field, field, label)
  }
})

test('a flow refuses an already-taken key or (workflow, action) pair, across both scopes', () => {
  const takenKey = validFlow(flow(), { flows: [{ flow: 'splitting', workflow: 'review', action: 'split', local: true }] })
  assert.ok(codes(takenKey).includes('duplicate-flow'), 'the key is already taken')
  assert.deepEqual(codes(takenKey), ['duplicate-flow', 'duplicate-pair'], 'the same entry also takes the pair')
  assert.equal(takenKey.errors[0].field, 'flow')
  assert.match(takenKey.errors[0].message, /workflows\/local\/model\/actions/)

  const takenPair = validFlow(flow({ flow: 'other', title: 'Other' }), {
    flows: [{ flow: 'splitting', workflow: 'review', action: 'split', local: false }],
    file: 'other',
  })
  assert.deepEqual(codes(takenPair), ['duplicate-pair'])
  assert.equal(takenPair.errors[0].field, 'action')
})

test('fileActionFlow orders the thirteen keys and does not write an empty description', () => {
  const written = fileActionFlow(flow({ description: '   ' }))
  assert.deepEqual(Object.keys(written), ['kind', 'flow', 'title', 'workflow', 'action', 'section', 'writer', 'entry', 'steps', 'gate', 'forbidden', 'proof'])
  const ordered = YAML.stringify(written, { lineWidth: 0 })
  const keys = ['kind:', 'flow:', 'title:', 'workflow:', 'action:', 'section:', 'writer:', 'entry:', 'steps:', 'gate:', 'forbidden:', 'proof:']
  const positions = keys.map((key) => ordered.indexOf(key))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'the keys come out in schema order')
  assert.ok(YAML.stringify(fileActionFlow(flow())).includes('description:'))
})

/** Write a flow in a temporary actions directory, as a commit would. */
async function writeFlow(dir, doc = flow()) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'splitting.yml'), YAML.stringify(doc), 'utf8')
}

test('saveActionFlow rewrites the validated flow and writes nothing when it is refused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'actions-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const actions = join(dir, 'workflows', 'model', 'actions')
  await writeFlow(actions)

  // Given: a valid flow on disk, whose step moved and whose gate changes.
  const before = await readFile(join(actions, 'splitting.yml'), 'utf8')

  // When: a valid version is saved.
  const saved = await saveActionFlow(actions, 'splitting', flow({
    title: 'Split a PR that is too big another way',
    steps: ['Read the commits', 'Find the PR'],
    gate: 'the requester confirmed the bounds',
  }), { workflows: ACTION_WORKFLOWS })

  // Then: the file carries the thirteen keys in order, and the reread version is returned.
  assert.deepEqual(saved.errors, [])
  const written = await readFile(join(actions, 'splitting.yml'), 'utf8')
  const parsed = parse(written)
  assert.deepEqual(Object.keys(parsed), ['kind', 'flow', 'title', 'description', 'workflow', 'action', 'section', 'writer', 'entry', 'steps', 'gate', 'forbidden', 'proof'])
  assert.deepEqual(parsed.steps, ['Read the commits', 'Find the PR'])
  assert.equal(parsed.gate, 'the requester confirmed the bounds')
  assert.equal(saved.local, false)

  // And a refused flow leaves the file intact.
  const refused = await saveActionFlow(actions, 'splitting', flow({ gate: '' }), { workflows: ACTION_WORKFLOWS })
  assert.deepEqual(codes(refused), ['missing-gate'])
  assert.equal(await readFile(join(actions, 'splitting.yml'), 'utf8'), written, 'the refused file stays intact')
  assert.notEqual(written, before, 'the valid version was written')
})

test('saveActionFlow refuses an absent flow and a conflict without writing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'actions-save-refusal-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const actions = join(dir, 'workflows', 'model', 'actions')
  await mkdir(actions, { recursive: true })

  const absent = await saveActionFlow(actions, 'splitting', flow(), { workflows: ACTION_WORKFLOWS })
  assert.deepEqual(codes(absent), ['absent-flow'], 'a flow is added by commit, not by the panel')
  assert.equal(await readFile(join(actions, 'splitting.yml'), 'utf8').catch(() => null), null)

  await writeFlow(actions)
  const before = await readFile(join(actions, 'splitting.yml'), 'utf8')
  const conflict = await saveActionFlow(actions, 'splitting', flow(), {
    workflows: ACTION_WORKFLOWS,
    flows: [{ flow: 'splitting-local', workflow: 'review', action: 'split', local: true }],
  })
  assert.equal(conflict.conflict, true)
  assert.deepEqual(codes(conflict), ['duplicate-pair'])
  assert.equal(await readFile(join(actions, 'splitting.yml'), 'utf8'), before)
})

test('a local flow is read from its folder, and an absent local folder breaks nothing', async (t) => {
  // Given: the action folders derived from a temporary projects file.
  const dir = await mkdtemp(join(tmpdir(), 'actions-local-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { modelsDir, localModelsDir } = actionFlowDirs(pathToFileURL(join(dir, 'missions', 'projects.yml')))

  // Then: without a local folder, both reads return an empty list.
  assert.deepEqual((await loadActionFlows(modelsDir, { workflows: ACTION_WORKFLOWS })).actionFlows, [])
  assert.deepEqual((await loadActionFlows(localModelsDir, { workflows: ACTION_WORKFLOWS })).actionFlows, [])

  // When: a flow is filed under workflows/local/model/actions/.
  const local = fileURLToPath(localModelsDir)
  await writeFlow(local)

  // Then: it is listed as local, with its path and its linked document.
  const { actionFlows } = await loadActionFlows(localModelsDir, { workflows: ACTION_WORKFLOWS })
  assert.equal(actionFlows.length, 1)
  assert.equal(actionFlows[0].flow, 'splitting')
  assert.equal(actionFlows[0].local, true)
  assert.equal(actionFlows[0].file, 'workflows/local/model/actions/splitting.yml')
  assert.deepEqual(actionFlows[0].errors, [])
  assert.equal((await readActionFlow(localModelsDir, 'splitting', { workflows: ACTION_WORKFLOWS })).local, true)
  assert.equal(scopeOf(localModelsDir), 'local')
  assert.equal(ACTION_MODEL_DIR, 'workflows/model/actions')
  assert.equal(LOCAL_ACTION_MODEL_DIR, 'workflows/local/model/actions')
})


test('the checker exits 1 naming an orphan flow on a temporary folder', async (t) => {
  // Given: a complete temporary repository, plus a flow whose workflow does not exist.
  const dir = await mkdtemp(join(tmpdir(), 'actions-checker-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'missions'), { recursive: true })
  await writeFile(join(dir, 'missions', 'projects.yml'), await readFile(join(ROOT, 'test', 'fixtures', 'projects.yml')))
  const models = join(dir, 'workflows', 'model')
  await mkdir(join(models, 'actions'), { recursive: true })
  for (const name of await readdir(join(ROOT, 'workflows', 'model'))) {
    if (!name.endsWith('.yml')) {
      continue
    }
    await writeFile(join(models, name), await readFile(join(ROOT, 'workflows', 'model', name)))
    await writeFile(join(dir, 'workflows', name.replace(/\.yml$/, '.md')), await readFile(join(ROOT, 'workflows', name.replace(/\.yml$/, '.md'))))
  }
  await writeFile(join(models, 'actions', 'orphan.yml'), [
    'kind: action-flow',
    'flow: orphan',
    'title: Orphan flow',
    'workflow: deploy',
    'action: deploy',
    'section: A section',
    'writer: session',
    'entry:',
    '  - a condition',
    'steps:',
    '  - a step',
    'gate: a gate',
    'forbidden:',
    '  - an interdiction',
    'proof: a proof',
    '',
  ].join('\n'), 'utf8')

  // When: the repository command, on this folder.
  const result = await promisify(execFile)(process.execPath, [join(ROOT, 'tools', 'check-workflows.mjs'), dir], { cwd: ROOT })
    .then(({ stdout }) => ({ code: 0, stdout }))
    .catch((error) => ({ code: error.code, stdout: error.stdout }))

  // Then: it exits 1 and names the faulty file and the field.
  assert.equal(result.code, 1, 'an orphan flow makes the checker fail')
  assert.match(result.stdout, /workflows\/model\/actions\/orphan\.yml/)
  assert.match(result.stdout, /unknown-workflow/)
  assert.match(result.stdout, /action flows · 1 versioned · 0 local/)
})
