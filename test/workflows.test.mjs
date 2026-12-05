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
 * Le modèle d'une étape, contre son document et le vocabulaire du workspace.
 *
 * Un modèle cite les titres du document : c'est la seule chose qui empêche les
 * deux de diverger en silence. Tout ce qui ne peut pas être vérifié ici est une
 * erreur — une clé inconnue, un état inventé, un geste que personne n'atteint.
 */
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const MODELS = join(ROOT, 'workflows', 'model')
const { canonical } = await loadProjects(join(ROOT, 'test', 'fixtures', 'projects.yml'))
const STATES = canonical.states

const HEADINGS = [
  { level: 1, text: 'Framing' },
  { level: 2, text: "Ce qu'on fait" },
  { level: 2, text: 'Sur le tracker' },
]

/** Un modèle minimal et valide, que chaque test casse d'une seule façon. */
function modele(over = {}) {
  return {
    workflow: 'framing',
    title: 'Framing',
    document: 'workflows/framing.md',
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [
      { id: 'lire', label: 'Lire le ticket', section: "Ce qu'on fait", writer: 'session' },
    ],
    edges: [
      { from: 'to-refine', to: 'lire' },
      { from: 'lire', to: 'ready' },
    ],
    ...over,
  }
}

function valide(doc, over = {}) {
  return validateModel(doc, { headings: HEADINGS, states: STATES, workflow: 'framing', ...over })
}

function codes(result) {
  return result.errors.map((error) => error.code)
}

test('les cinq modèles du dépôt sont valides et concordent avec leurs documents', async () => {
  const { workflows } = await loadWorkflows(MODELS, { states: STATES })

  assert.equal(workflows.length, 5)
  assert.deepEqual(workflows.map((entry) => entry.workflow), [...WORKFLOWS, 'statuses'])
  for (const entry of workflows) {
    assert.deepEqual(entry.errors, [], `${entry.workflow} : ${JSON.stringify(entry.errors)}`)
    assert.deepEqual(entry.orphanSections, [])
    assert.ok(entry.kind === 'statuses' || entry.kind === 'step')
    if (entry.kind === 'statuses') {
      // Le workflow des statuses est le vocabulaire lui-même, dans son ordre.
      assert.deepEqual(entry.nodes.map((node) => node.id), STATES)
      assert.ok(entry.nodes.every((node) => node.label && node.description && node.tracker))
      continue
    }
    assert.ok(entry.nodes.length >= 10, `${entry.workflow} porte ses gestes`)
    assert.ok(entry.edges.length >= entry.nodes.length, `${entry.workflow} porte ses arcs`)
    // Chaque geste vient d'un titre du document : c'est la concordance.
    for (const node of entry.nodes) {
      assert.ok(entry.headings.includes(node.section), `${entry.workflow}/${node.id} cite « ${node.section} »`)
    }
  }
})

test('la closure laisse le merge au requester, jamais à la session', async () => {
  const { workflows } = await loadWorkflows(MODELS, { states: STATES })
  const closure = workflows.find((entry) => entry.workflow === 'closure')
  assert.ok(closure, 'le modèle de closure est chargé')

  const merger = closure.nodes.find((node) => node.id === 'merger')
  assert.ok(merger, 'le geste de merge existe')
  assert.equal(merger.writer, 'requester', 'le merge est le geste du requester')

  // Aucun geste de merge, même futur, ne peut revenir à la session.
  for (const node of closure.nodes) {
    if (/merge/i.test(`${node.id} ${node.label}`)) {
      assert.equal(node.writer, 'requester', `${node.id} ne peut pas être écrit par la session`)
    }
  }

  assert.equal(closure.nodes.find((node) => node.id === 'fermer-ticket')?.writer, 'requester')
  assert.equal(closure.nodes.find((node) => node.id === 'supprimer-branche')?.writer, 'requester')
  assert.equal(closure.nodes.find((node) => node.id === 'constater')?.writer, 'session')
})

test('un titre du document sans geste est une section orpheline, pas une erreur', () => {
  const result = valide(modele())

  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.orphanSections, ['Sur le tracker'])
})

test('une section absente du document est refusée', () => {
  const doc = modele()
  doc.nodes[0].section = 'Ce qu’on ne fait pas'
  const result = valide(doc)

  assert.deepEqual(codes(result), ['absent-section'])
  assert.equal(result.errors[0].field, 'nodes[0].section')
})

test('un état inventé, en entrée comme en sortie, est refusé', () => {
  const entree = valide(modele({ entry: 'refined' }))
  assert.ok(codes(entree).includes('unknown-state'))

  const sortie = valide(modele({ exit: ['shipped'] }))
  assert.ok(codes(sortie).includes('unknown-state'))
})

test('une clé inconnue est refusée, à la racine comme dans un geste', () => {
  const racine = valide(modele({ steps: [] }))
  assert.deepEqual(codes(racine), ['unknown-key'])
  assert.equal(racine.errors[0].field, 'steps')

  const doc = modele()
  doc.nodes[0].owner = 'moi'
  const geste = valide(doc)
  assert.deepEqual(codes(geste), ['unknown-key'])
  assert.equal(geste.errors[0].field, 'nodes[0].owner')
})

test('un id double, ou le nom d’un état, est refusé', () => {
  const doc = modele()
  doc.nodes.push({ ...doc.nodes[0] })
  assert.ok(codes(valide(doc)).includes('duplicate-id'))

  const conflit = modele()
  conflit.nodes[0].id = 'ready'
  assert.ok(codes(valide(conflit)).includes('conflicting-id'))
})

test('un écrivain inconnu est refusé', () => {
  const doc = modele()
  doc.nodes[0].writer = 'robot'
  const result = valide(doc)

  assert.deepEqual(codes(result), ['unknown-writer'])
  assert.equal(result.errors[0].field, 'nodes[0].writer')
})

test('un arc orphelin, une boucle et un double arc sont refusés', () => {
  const orphelin = valide(modele({ edges: [{ from: 'to-refine', to: 'lire' }, { from: 'lire', to: 'shipped' }] }))
  assert.ok(codes(orphelin).includes('orphan-arc'))

  const boucle = valide(modele({ edges: [{ from: 'lire', to: 'lire' }] }))
  assert.ok(codes(boucle).includes('arc-loop'))

  const double = valide(modele({
    edges: [
      { from: 'to-refine', to: 'lire' },
      { from: 'to-refine', to: 'lire' },
      { from: 'lire', to: 'ready' },
    ],
  }))
  assert.ok(codes(double).includes('duplicate-arc'))
})

test('un geste injoignable et une sortie injoignable sont refusés', () => {
  const doc = modele()
  doc.nodes.push({ id: 'oublie', label: 'Geste oublié', section: "Ce qu'on fait", writer: 'session' })
  const result = valide(doc)
  assert.ok(codes(result).includes('geste-injoignable'))

  const sansSortie = valide(modele({ edges: [{ from: 'to-refine', to: 'lire' }] }))
  assert.ok(codes(sansSortie).includes('unreachable-exit'))
})

test('saveWorkflow écrit un YAML relisible et n’écrit rien quand le modèle est invalide', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## Ce qu\'on fait\n', 'utf8')

  const saved = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', modele(), { states: STATES })
  assert.deepEqual(saved.errors, [])
  const file = join(dir, 'workflows', 'model', 'framing.yml')
  const written = await readFile(file, 'utf8')

  assert.deepEqual(parse(written), {
    workflow: 'framing',
    title: 'Framing',
    document: 'workflows/framing.md',
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [{ id: 'lire', label: 'Lire le ticket', section: "Ce qu'on fait", writer: 'session' }],
    edges: [{ from: 'to-refine', to: 'lire' }, { from: 'lire', to: 'ready' }],
  })

  const refused = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', modele({ exit: ['shipped'] }), { states: STATES })
  assert.ok(codes(refused).includes('unknown-state'))
  assert.equal(await readFile(file, 'utf8'), written, 'le fichier refusé reste intact')
})

test('saveWorkflow refuse chaque édition illisible, sans toucher au modèle ni au document', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-refus-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  const document = join(dir, 'workflows', 'framing.md')
  await writeFile(document, '# Framing\n\n## Ce qu\'on fait\n', 'utf8')

  // Given : un modèle valide écrit une première fois, et son document en place.
  assert.deepEqual((await saveWorkflow(models, 'framing', modele(), { states: STATES })).errors, [])
  const fichier = join(models, 'framing.yml')
  const yamlEcrit = await readFile(fichier, 'utf8')
  const documentEcrit = await readFile(document, 'utf8')

  // When : chaque édition illisible est enregistrée, une par une.
  const refus = [
    ['un titre vide', modele({ title: '   ' }), 'title', 'missing-title'],
    ['une entrée inconnue', modele({ entry: 'shipped' }), 'entry', 'unknown-state'],
    ['une sortie inconnue', modele({ exit: ['shipped'] }), 'exit', 'unknown-state'],
    ['une sortie en double', modele({ exit: ['ready', 'ready'] }), 'exit', 'duplicate-state'],
    ['une entrée aussi sortie', modele({ exit: ['to-refine'] }), 'exit', 'confused-exit'],
    ['une description de 281 caractères', modele({ description: 'x'.repeat(281) }), 'description', 'invalid-description'],
  ]

  // Then : chaque refus nomme son champ et son motif, et rien n’a bougé sur disque.
  for (const [cas, doc, field, code] of refus) {
    const result = await saveWorkflow(models, 'framing', doc, { states: STATES })
    assert.deepEqual(codes(result), [code], cas)
    assert.equal(result.errors[0].field, field, cas)
  }
  assert.equal(await readFile(fichier, 'utf8'), yamlEcrit, 'le modèle refusé reste intact')
  assert.equal(await readFile(document, 'utf8'), documentEcrit, 'le document refusé reste intact')
})

test('saveWorkflow ne réécrit pas le document quand le titre ne change pas', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-conserve-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  const document = join(dir, 'workflows', 'framing.md')
  await writeFile(document, '# Framing\n\n## Ce qu\'on fait\n', 'utf8')

  // Given : un document daté d’hier, que seule une écriture ferait bouger.
  const date = new Date('2026-11-12T08:00:00Z')
  await utimes(document, date, date)
  const avant = await stat(document)

  // When : le modèle est enregistré sans changer de titre.
  assert.deepEqual((await saveWorkflow(models, 'framing', modele(), { states: STATES })).errors, [])

  // Then : le document garde son contenu et sa date de modification.
  const apres = await stat(document)
  assert.equal(await readFile(document, 'utf8'), '# Framing\n\n## Ce qu\'on fait\n')
  assert.equal(apres.mtimeMs, avant.mtimeMs, 'le document n’est pas réécrit quand le titre ne change pas')
})

test('un fichier absent et un document absent sont signalés, sans lever', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-read-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const entry = await readWorkflow(join(dir, 'workflows', 'model'), 'framing', { states: STATES })
  assert.equal(entry.text, null)
  assert.deepEqual(codes(entry), ['absent-document', 'absent-file'])
})

test('un YAML cassé est un défaut du fichier, pas du panneau', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-broken-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n', 'utf8')
  await writeFile(join(dir, 'workflows', 'model', 'framing.yml'), 'nodes: [\n', 'utf8')

  const entry = await readWorkflow(join(dir, 'workflows', 'model'), 'framing', { states: STATES })
  assert.ok(codes(entry).includes('invalid-yaml'), JSON.stringify(entry.errors))
  assert.equal(entry.nodes.length, 0)
})

test('les titres d’un bloc de code ne sont pas des titres', () => {
  const headings = readHeadings('# Étude\n\n```sh\n# pas un titre\n```\n\n## Vraie section\n')
  assert.deepEqual(headings.map((heading) => heading.text), ['Étude', 'Vraie section'])
  assert.equal(headings[1].path, 'Étude › Vraie section')
})

test('fileModel ordonne les clés et retire les champs vides', () => {
  const doc = modele()
  doc.nodes[0].gate = ''
  const model = fileModel(doc)
  assert.deepEqual(Object.keys(model), ['workflow', 'title', 'document', 'entry', 'exit', 'nodes', 'edges'])
  assert.deepEqual(Object.keys(model.edges[0]), ['from', 'to'], 'un arc sans condition ne porte pas `when`')
  const ordered = YAML.stringify(model, { lineWidth: 0 })
  const positions = ['workflow:', 'title:', 'document:', 'entry:', 'exit:', 'nodes:', 'edges:'].map((key) => ordered.indexOf(key))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'les clés sortent dans l’ordre du schéma')
  assert.ok(!ordered.includes('gate:'), 'un champ vide ne s’écrit pas')
})

/** Le workflow des statuses : six états canoniques, une chaîne d'événements. */
function statuses(over = {}) {
  return {
    workflow: 'statuses',
    kind: 'statuses',
    title: 'Statuses des missions',
    document: 'workflows/statuses.md',
    entry: 'to-refine',
    exit: ['done'],
    nodes: STATES.map((id) => ({ id, label: id, description: `L'état ${id}.`, tracker: `label ${id}` })),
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

function valideStatuses(doc) {
  return validateModel(doc, { headings: [], states: STATES, workflow: 'statuses' })
}

test('un workflow de statuses valide suit le vocabulaire et son ordre', () => {
  const result = valideStatuses(statuses())

  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.orphanSections, [])
})

test('un état inconnu, un doublon ou un ordre faux sont refusés dans les statuses', () => {
  const inconnu = statuses()
  inconnu.nodes[0] = { ...inconnu.nodes[0], id: 'refined' }
  assert.ok(codes(valideStatuses(inconnu)).includes('unknown-state'))

  const double = statuses()
  double.nodes[1] = { ...double.nodes[1], id: 'to-refine' }
  assert.ok(codes(valideStatuses(double)).includes('duplicate-id'))

  const desordre = statuses()
  desordre.nodes = [desordre.nodes[1], desordre.nodes[0], ...desordre.nodes.slice(2)]
  assert.ok(codes(valideStatuses(desordre)).includes('unordered-states'))
})

test('un arc de statuses inconnu, une boucle ou un double arc sont refusés', () => {
  const orphelin = statuses({ edges: [...statuses().edges, { from: 'done', to: 'shipped' }] })
  assert.ok(codes(valideStatuses(orphelin)).includes('orphan-arc'))

  const boucle = statuses({ edges: [...statuses().edges, { from: 'ready', to: 'ready' }] })
  assert.ok(codes(valideStatuses(boucle)).includes('arc-loop'))

  const double = statuses({ edges: [...statuses().edges, { from: 'to-refine', to: 'ready' }] })
  assert.ok(codes(valideStatuses(double)).includes('duplicate-arc'))
})

test('un genre inconnu ou une clé de geste dans les statuses sont refusés', () => {
  const genre = statuses({ kind: 'autre' })
  assert.ok(codes(valideStatuses(genre)).includes('unknown-kind'))

  const doc = statuses()
  doc.nodes[0] = { ...doc.nodes[0], section: "Ce qu'on fait" }
  const cle = valideStatuses(doc)
  assert.ok(codes(cle).includes('unknown-key'))
  assert.equal(cle.errors[0].field, 'nodes[0].section')
})

test('un arc de statuses porte condition, écrivain, artefact et porte', () => {
  const doc = statuses()
  doc.edges[0] = { ...doc.edges[0], when: 'framing validé', writer: 'session', artifact: 'statut natif Todo', gate: 'accord du requester' }
  assert.deepEqual(valideStatuses(doc).errors, [])

  const boucle = statuses()
  boucle.edges[0] = { ...boucle.edges[0], writer: 'robot' }
  assert.ok(codes(valideStatuses(boucle)).includes('unknown-writer'))
})

test('les six états du modèle de statuses viennent du vocabulaire du workspace', () => {
  assert.deepEqual(STATUS_STATES.map((state) => state.id), STATES)
  for (const state of STATUS_STATES) {
    assert.ok(state.label && state.description && state.tracker, state.id)
  }
})

test('isWorkflowKey accepte les clés du dossier et refuse le reste', () => {
  assert.ok(isWorkflowKey('statuses'))
  assert.ok(isWorkflowKey('mon-workflow'))
  assert.ok(!isWorkflowKey('../main'))
  assert.ok(!isWorkflowKey('Mon-Workflow'))
  assert.ok(!isWorkflowKey('workflows/statuses'))
})

test('slugify déduit une clé lisible d’un titre libre', () => {
  // La clé est le titre, replié : accents retirés, casse basse, liaisons par
  // tirets — c'est la même fonction pour l'API et pour le panneau.
  assert.equal(slugify('Incidents ouverts'), 'incidents-ouverts')
  assert.equal(slugify('Crème brûlée'), 'creme-brulee')
  assert.equal(slugify('Œufs & Æstérisque'), 'oeufs-aesterisque')
  assert.equal(slugify('  Déjà   vu !  '), 'deja-vu', 'les bords et les doublons se replient')
  assert.equal(slugify('!!! ???'), '', 'un titre sans lettre ne produit aucune clé')
  assert.equal(slugify('A'.repeat(120)).length, 80, 'la clé tient en 80 caractères')
  assert.equal(slugify('A'.repeat(120)).endsWith('-'), false, 'la coupe ne laisse pas de tiret')
})

test('la description tient sur plusieurs lignes, en 280 caractères', () => {
  assert.equal(descriptionError('Les incidents du workspace.'), null)
  assert.equal(descriptionError(''), null, 'une description vide est permise')
  assert.equal(descriptionError('deux\nlignes'), null, 'un retour à la ligne est une description, pas un défaut')
  assert.equal(descriptionError('deux\r\nlignes'), null)
  assert.equal(descriptionError('\n'), null, 'des blancs seuls ne comptent pas')
  assert.ok(descriptionError('x'.repeat(281)))
  assert.equal(descriptionError('x'.repeat(280)), null)
})

test('le squelette du document ouvre la section d’un parcours d’steps', () => {
  assert.equal(documentStub('Incidents', 'step'), '# Incidents\n\n## Ce qu\'on fait\n')
  assert.equal(documentStub('Statuses', 'statuses'), '# Statuses\n', 'un vocabulaire de statuses ne cite aucune section')
  assert.equal(retitleDocument('# Ancien\n\n## Ce qu’on fait\n', 'Nouveau'), '# Nouveau\n\n## Ce qu’on fait\n')
  assert.equal(retitleDocument('## Sans titre\n', 'Nouveau'), '# Nouveau\n\n## Sans titre\n', 'le titre manquant s’ajoute, rien ne se perd')
})

test('saveWorkflow renomme le titre du document quand le modèle change', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-retitle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## Ce qu\'on fait\n', 'utf8')

  const saved = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', modele({ title: 'Framing renommé' }), { states: STATES })
  assert.deepEqual(saved.errors, [])

  assert.equal(
    await readFile(join(dir, 'workflows', 'framing.md'), 'utf8'),
    '# Framing renommé\n\n## Ce qu\'on fait\n',
    'le titre vit dans le modèle, le document suit',
  )
})

test('saveWorkflow n’invente pas le document d’un modèle qui n’en a pas', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-nodoc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })

  const saved = await saveWorkflow(join(dir, 'workflows', 'model'), 'framing', modele(), { states: STATES })
  assert.deepEqual(saved.errors, [])
  assert.equal(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8').catch(() => null), null, 'aucun document créé')
})

test('createWorkflow ne prend que le titre, la description et le type', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-create-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const created = await createWorkflow(models, {
    title: 'Incidents ouverts',
    description: 'Les incidents qui restent à traiter.',
    kind: 'step',
  }, { states: STATES })

  assert.deepEqual(created.errors, [])
  assert.equal(created.entry.workflow, 'incidents-ouverts', 'la clé est le slug du titre')
  assert.equal(created.entry.title, 'Incidents ouverts')
  assert.equal(created.entry.description, 'Les incidents qui restent à traiter.')
  assert.equal(created.entry.document, 'workflows/incidents-ouverts.md', 'le document suit la clé')
  assert.equal(created.entry.entry, 'to-refine', 'l’entrée part de l’état canonique')
  assert.deepEqual(created.entry.exit, ['done'], 'la sortie part de l’état final')
  assert.deepEqual(created.entry.nodes, [])

  const written = parse(await readFile(join(models, 'incidents-ouverts.yml'), 'utf8'))
  assert.equal(written.description, 'Les incidents qui restent à traiter.')
  assert.deepEqual(written.nodes, [])
  assert.deepEqual(written.edges, [])
  assert.equal(
    await readFile(join(dir, 'workflows', 'incidents-ouverts.md'), 'utf8'),
    '# Incidents ouverts\n\n## Ce qu\'on fait\n',
    'le squelette ouvre la section que le premier geste citera',
  )

  const again = await createWorkflow(models, { title: 'Incidents ouverts', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(again), ['duplicate-key'])
  assert.equal(parse(await readFile(join(models, 'incidents-ouverts.yml'), 'utf8')).title, 'Incidents ouverts')
})

test('createWorkflow refuse un titre vide, un titre sans clé et un type inconnu', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-create-refus-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const sansTitre = await createWorkflow(models, { title: '   ', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(sansTitre), ['missing-title'])

  const sansCle = await createWorkflow(models, { title: '!!! ???', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(sansCle), ['invalid-key'], 'un titre sans lettre ne produit aucune clé')

  const type = await createWorkflow(models, { title: 'Incidents', kind: 'autre' }, { states: STATES })
  assert.deepEqual(codes(type), ['unknown-kind'])
})

test('createWorkflow garde le mot de l’appelant quand il nomme sa clé ou son document', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-create-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const cle = await createWorkflow(models, {
    workflow: '../main', title: 'Fuite', kind: 'step', document: 'workflows/main.md', entry: 'to-refine', exit: ['ready'],
  }, { states: STATES })
  assert.deepEqual(codes(cle), ['invalid-key'])

  const document = await createWorkflow(models, {
    workflow: 'incidents', title: 'Incidents', kind: 'step', document: '../incidents.md', entry: 'to-refine', exit: ['ready'],
  }, { states: STATES })
  assert.deepEqual(codes(document), ['invalid-document'])

  const sortie = await createWorkflow(models, {
    workflow: 'incidents', title: 'Incidents', kind: 'step', document: 'workflows/incidents.md', entry: 'to-refine', exit: ['shipped'],
  }, { states: STATES })
  assert.deepEqual(codes(sortie), ['unknown-state'])
})

test('createWorkflow pré-remplit les six états d’un workflow de statuses', async (t) => {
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
    'un workflow de statuses est son propre vocabulaire : pas de section à ouvrir',
  )
})

test('la clé dérive du titre, accents compris, et refuse un titre vide de sens', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-slug-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const revision = await createWorkflow(models, { title: 'Révision des demandes', kind: 'step' }, { states: STATES })
  assert.deepEqual(revision.errors, [])
  assert.equal(revision.entry.workflow, 'revision-des-demandes')
  assert.equal(revision.entry.document, 'workflows/revision-des-demandes.md')

  const vide = await createWorkflow(models, { title: '---', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(vide), ['invalid-key'])
  assert.equal(await readFile(join(models, '---.yml'), 'utf8').catch(() => null), null, 'aucun modèle écrit')
  assert.equal(await readFile(join(dir, 'workflows', '---.md'), 'utf8').catch(() => null), null, 'aucun document écrit')

  const multiligne = await createWorkflow(models, { title: 'Deux\nlignes', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(multiligne), ['invalid-title'])
})

test('une collision de clé ou de document refuse la création, sans rien écrire', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-collision-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(join(dir, 'workflows'), { recursive: true })

  // Le modèle existe, le document non : le refus nomme la clé.
  await mkdir(models, { recursive: true })
  await writeFile(join(models, 'incidents.yml'), 'workflow: incidents\n', 'utf8')
  // Une date figée : une écriture, même identique, la ferait bouger.
  const date = new Date('2026-11-12T08:00:00Z')
  await utimes(join(models, 'incidents.yml'), date, date)
  const modeleAvant = await stat(join(models, 'incidents.yml'))
  const parModele = await createWorkflow(models, { title: 'Incidents', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(parModele), ['duplicate-key'])
  assert.equal(await readFile(join(dir, 'workflows', 'incidents.md'), 'utf8').catch(() => null), null)
  assert.equal((await stat(join(models, 'incidents.yml'))).mtimeMs, modeleAvant.mtimeMs, 'le modèle existant n’est pas réécrit')

  // Le document existe seul : le refus nomme le document, le modèle reste absent.
  await writeFile(join(dir, 'workflows', 'reviews.md'), '# Reviews\n', 'utf8')
  await utimes(join(dir, 'workflows', 'reviews.md'), date, date)
  const documentAvant = await stat(join(dir, 'workflows', 'reviews.md'))
  const parDocument = await createWorkflow(models, { title: 'Reviews', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(parDocument), ['duplicate-document'])
  assert.equal(await readFile(join(dir, 'workflows', 'reviews.md'), 'utf8'), '# Reviews\n', 'le document existant reste intact')
  assert.equal((await stat(join(dir, 'workflows', 'reviews.md'))).mtimeMs, documentAvant.mtimeMs, 'le document existant n’est pas réécrit')
  assert.equal(await readFile(join(models, 'reviews.yml'), 'utf8').catch(() => null), null, 'aucun modèle partiel')
})
test('un fichier ajouté au dossier apparaît dans la liste, même cassé', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-list-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  const created = await createWorkflow(join(dir, 'workflows', 'model'), {
    workflow: 'statuses', title: 'Statuses', kind: 'statuses', document: 'workflows/statuses.md', entry: 'to-refine', exit: ['done'],
  }, { states: STATES })
  assert.deepEqual(created.errors, [])
  await writeFile(join(dir, 'workflows', 'model', 'essai.yml'), 'nodes: [\n', 'utf8')

  const { workflows } = await loadWorkflows(join(dir, 'workflows', 'model'), { states: STATES })
  assert.deepEqual(workflows.map((entry) => entry.workflow), ['essai', 'statuses'])
  assert.ok(codes(workflows[0]).includes('invalid-yaml'))
  assert.equal(workflows[0].kind, 'step')
  assert.equal(workflows[1].kind, 'statuses')
})

test('le dossier dit le rangement, et chaque rangement a son document', () => {
  assert.equal(scopeOf(MODELS), 'model')
  assert.equal(scopeOf(join(ROOT, 'workflows', 'local', 'model')), 'local')
  assert.equal(scopeOf(LOCAL_MODELS_DIR), 'local', 'le dossier par défaut est local')
  assert.equal(expectedDocument('model', 'framing'), 'workflows/framing.md')
  assert.equal(expectedDocument('local', 'framing'), 'workflows/local/framing.md')
  assert.equal(LOCAL_MODEL_DIR, 'workflows/local/model')
})

test('workflowDirs rend les dossiers du paquet sans projetsFile, et les dérive du fichier sinon', async (t) => {
  // Given : un fichier de projets dans un dépôt temporaire.
  const dir = await mkdtemp(join(tmpdir(), 'workflows-dirs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const projectsFile = pathToFileURL(join(dir, 'missions', 'projects.yml'))

  // When
  const defaults = workflowDirs(undefined)
  const derived = workflowDirs(projectsFile)

  // Then : sans fichier de projets, les dossiers sont ceux que le paquet lit déjà.
  assert.equal(defaults.modelsDir.href, MODELS_DIR.href)
  assert.equal(defaults.localModelsDir.href, LOCAL_MODELS_DIR.href)
  // Avec, les deux dossiers restent à côté de `projects.yml`.
  assert.equal(derived.modelsDir.href, pathToFileURL(join(dir, 'workflows', 'model') + '/').href)
  assert.equal(derived.localModelsDir.href, pathToFileURL(join(dir, 'workflows', 'local', 'model') + '/').href)
})

test('createWorkflow écrit la création locale dans le dossier local rendu par workflowDirs', async (t) => {
  // Given : les dossiers dérivés d'un fichier de projets temporaire.
  const dir = await mkdtemp(join(tmpdir(), 'workflows-dirs-create-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { modelsDir } = workflowDirs(pathToFileURL(join(dir, 'missions', 'projects.yml')))

  // When
  const created = await createWorkflow(modelsDir, { title: 'Brouillon local', kind: 'step', local: true }, { states: STATES })

  // Then : le modèle et son document sont sous `workflows/local/`, pas sous un `undefined/`.
  assert.deepEqual(created.errors, [])
  assert.equal(created.entry.local, true)
  assert.equal(created.entry.file, 'workflows/local/model/brouillon-local.yml')
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'brouillon-local.yml'), 'utf8').then(() => true), true)
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'brouillon-local.md'), 'utf8'), '# Brouillon local\n\n## Ce qu\'on fait\n')
  assert.equal(await readFile(join(dir, 'undefined', 'local', 'model', 'brouillon-local.yml'), 'utf8').catch(() => null), null, 'aucun dossier undefined/')
})

test('validateModel refuse un document hors du dossier de son workflow', () => {
  const localHorsDossier = valide(modele({ document: 'workflows/framing.md' }), { scope: 'local' })
  assert.deepEqual(codes(localHorsDossier), ['document-outside-folder'])

  const versionneHorsDossier = valide(modele({ document: 'workflows/local/framing.md' }), { scope: 'model' })
  assert.deepEqual(codes(versionneHorsDossier), ['document-outside-folder'])

  assert.deepEqual(valide(modele({ document: 'workflows/local/framing.md' }), { scope: 'local' }).errors, [])
})

test('fileModel écrit une description multi-lignes en bloc YAML relisible', () => {
  const description = 'Une première ligne.\nUne deuxième ligne.'
  const ecrit = YAML.stringify(fileModel(modele({ description })), { lineWidth: 0 })
  assert.match(ecrit, /description: \|-/)
  assert.equal(YAML.parse(ecrit).description, description)
})

test('createWorkflow range un workflow local sous workflows/local/', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-create-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  const created = await createWorkflow(models, {
    title: 'Brouillon local',
    description: 'deux\nlignes',
    kind: 'step',
    local: true,
  }, { states: STATES })

  assert.deepEqual(created.errors, [])
  assert.equal(created.entry.local, true)
  assert.equal(created.entry.file, 'workflows/local/model/brouillon-local.yml')
  assert.equal(created.entry.document, 'workflows/local/brouillon-local.md')

  const modeleLocal = join(dir, 'workflows', 'local', 'model', 'brouillon-local.yml')
  const documentLocal = join(dir, 'workflows', 'local', 'brouillon-local.md')
  const model = parse(await readFile(modeleLocal, 'utf8'))
  assert.equal(model.document, 'workflows/local/brouillon-local.md')
  assert.equal(model.description, 'deux\nlignes')
  assert.match(await readFile(modeleLocal, 'utf8'), /description: \|-/)
  assert.equal(await readFile(documentLocal, 'utf8'), '# Brouillon local\n\n## Ce qu\'on fait\n')
  assert.equal(await readFile(join(models, 'brouillon-local.yml'), 'utf8').catch(() => null), null, 'rien dans le dossier versionné')
  assert.equal(await readFile(join(dir, 'workflows', 'brouillon-local.md'), 'utf8').catch(() => null), null, 'le document ne reste pas au niveau versionné')
})

test('createWorkflow refuse une clé ou un document déjà pris par l’autre dossier', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-collision-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')

  assert.deepEqual((await createWorkflow(models, { title: 'Incidents', kind: 'step' }, { states: STATES })).errors, [])
  const localSurVersionne = await createWorkflow(models, { title: 'Incidents', kind: 'step', local: true }, { states: STATES })
  assert.deepEqual(codes(localSurVersionne), ['duplicate-key'])
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'incidents.yml'), 'utf8').catch(() => null), null, 'aucune écriture locale')

  const autre = await mkdtemp(join(tmpdir(), 'workflows-local-collision-2-'))
  t.after(() => rm(autre, { recursive: true, force: true }))
  const autreModels = join(autre, 'workflows', 'model')
  assert.deepEqual((await createWorkflow(autreModels, { title: 'Incidents', kind: 'step', local: true }, { states: STATES })).errors, [])
  const versionneSurLocal = await createWorkflow(autreModels, { title: 'Incidents', kind: 'step' }, { states: STATES })
  assert.deepEqual(codes(versionneSurLocal), ['duplicate-key'])
  assert.equal(await readFile(join(autreModels, 'incidents.yml'), 'utf8').catch(() => null), null, 'aucune écriture versionnée')

  const troisieme = await mkdtemp(join(tmpdir(), 'workflows-local-doc-collision-'))
  t.after(() => rm(troisieme, { recursive: true, force: true }))
  await mkdir(join(troisieme, 'workflows'), { recursive: true })
  await writeFile(join(troisieme, 'workflows', 'incidents.md'), '# Incidents\n', 'utf8')
  const document = await createWorkflow(join(troisieme, 'workflows', 'model'), {
    title: 'Incidents', kind: 'step', local: true,
  }, { states: STATES })
  assert.deepEqual(codes(document), ['duplicate-document'])
})

test('createWorkflow refuse un document local qui cite le dossier versionné', async (t) => {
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

test('readWorkflow et loadWorkflows rendent le dossier local dans file et local', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-read-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await createWorkflow(models, { title: 'Local', kind: 'step', local: true }, { states: STATES })
  await createWorkflow(models, { title: 'Versionne', kind: 'step' }, { states: STATES })

  const local = join(dir, 'workflows', 'local', 'model')
  const entry = await readWorkflow(local, 'local', { states: STATES })
  assert.deepEqual(entry.errors, [])
  assert.equal(entry.local, true)
  assert.equal(entry.file, 'workflows/local/model/local.yml')
  assert.equal(entry.document, 'workflows/local/local.md')

  const { workflows } = await loadWorkflows(local, { states: STATES })
  assert.deepEqual(workflows.map((item) => item.workflow), ['local'])
  assert.equal(workflows[0].local, true)

  const versionne = await readWorkflow(models, 'versionne', { states: STATES })
  assert.equal(versionne.local, false)
  assert.equal(versionne.file, 'workflows/model/versionne.yml')
})

test('saveWorkflow déplace modèle et document entre les deux dossiers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-move-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## Ce qu\'on fait\n', 'utf8')
  assert.deepEqual((await saveWorkflow(models, 'framing', modele(), { states: STATES })).errors, [])

  // Vers le local : le modèle et son document partent ensemble, le champ
  // `document` suit la convention du dossier cible.
  const moved = await saveWorkflow(models, 'framing', modele({ title: 'Framing local', description: 'deux\nlignes' }), { states: STATES, local: true })
  assert.deepEqual(moved.errors, [])
  assert.equal(moved.moved, true)
  assert.equal(moved.local, true)
  assert.equal(moved.model.document, 'workflows/local/framing.md')
  assert.equal(await readFile(join(models, 'framing.yml'), 'utf8').catch(() => null), null, 'le modèle source a disparu')
  assert.equal(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8').catch(() => null), null, 'le document source a disparu')
  const modeleLocal = await readFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'utf8')
  assert.match(modeleLocal, /document: workflows\/local\/framing\.md/)
  assert.match(modeleLocal, /title: Framing local/)
  assert.equal(
    await readFile(join(dir, 'workflows', 'local', 'framing.md'), 'utf8'),
    '# Framing local\n\n## Ce qu\'on fait\n',
    'le titre a suivi le document dans le déplacement',
  )

  // Et le retour : recocher « Versionné » ramène les deux fichiers.
  const back = await saveWorkflow(join(dir, 'workflows', 'local', 'model'), 'framing', moved.model, { states: STATES, local: false })
  assert.deepEqual(back.errors, [])
  assert.equal(back.local, false)
  assert.equal(back.model.document, 'workflows/framing.md')
  assert.ok(await readFile(join(models, 'framing.yml'), 'utf8'))
  assert.ok(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8'))
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'utf8').catch(() => null), null)
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'framing.md'), 'utf8').catch(() => null), null)
})

test('le déplacement d’un workflow sans document n’en crée pas et ne laisse rien derrière', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-move-nodoc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(models, { recursive: true })
  assert.deepEqual((await saveWorkflow(models, 'framing', modele(), { states: STATES })).errors, [])

  const moved = await saveWorkflow(models, 'framing', modele(), { states: STATES, local: true })
  assert.deepEqual(moved.errors, [])
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'framing.md'), 'utf8').catch(() => null), null, 'aucun document inventé')
  assert.equal(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8').catch(() => null), null, 'aucun document source')
})

test('un déplacement qui collisionne est refusé avant toute écriture', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-move-collision-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const models = join(dir, 'workflows', 'model')
  await mkdir(join(dir, 'workflows', 'local', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'framing.md'), '# Framing\n\n## Ce qu\'on fait\n', 'utf8')
  assert.deepEqual((await saveWorkflow(models, 'framing', modele(), { states: STATES })).errors, [])

  // La clé cible existe déjà : rien ne bouge.
  await writeFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'workflow: framing\n', 'utf8')
  const cle = await saveWorkflow(models, 'framing', modele(), { states: STATES, local: true })
  assert.equal(cle.conflict, true)
  assert.deepEqual(codes(cle), ['duplicate-key'])
  assert.ok(await readFile(join(models, 'framing.yml'), 'utf8'), 'la source reste')
  assert.ok(await readFile(join(dir, 'workflows', 'framing.md'), 'utf8'), 'le document source reste')

  // Le document cible existe déjà : la source reste aussi.
  await rm(join(dir, 'workflows', 'local', 'model', 'framing.yml'))
  await writeFile(join(dir, 'workflows', 'local', 'framing.md'), '# Autre\n', 'utf8')
  const document = await saveWorkflow(models, 'framing', modele(), { states: STATES, local: true })
  assert.equal(document.conflict, true)
  assert.deepEqual(codes(document), ['duplicate-document'])
  assert.ok(await readFile(join(models, 'framing.yml'), 'utf8'))
})

test('saveWorkflow local refuse un document hors de workflows/local/', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workflows-local-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const local = join(dir, 'workflows', 'local', 'model')
  await mkdir(local, { recursive: true })

  const refused = await saveWorkflow(local, 'framing', modele({ document: 'workflows/framing.md' }), { states: STATES })
  assert.deepEqual(codes(refused), ['document-outside-folder'])
  assert.equal(await readFile(join(local, 'framing.yml'), 'utf8').catch(() => null), null, 'rien n’est écrit')
})


/* ------------------------------------------------------------------------- *
 * Action flows: the procedure of one node, cited by its workflow
 * ------------------------------------------------------------------------- */

const ACTIONS = join(ROOT, 'workflows', 'model', 'actions')
const ACTION_WORKFLOWS = [{
  workflow: 'review',
  nodes: [
    { id: 'split', section: 'Quand la PR est trop grosse', writer: 'session' },
  ],
}]

/** Le flow minimal, que chaque test casse d'une seule façon. */
function flux(over = {}) {
  return {
    kind: ACTION_FLOW_KIND,
    flow: 'splitting',
    title: 'Split une PR trop grosse',
    description: 'Transformer une PR trop grosse en plusieurs PR empilées.',
    workflow: 'review',
    action: 'split',
    section: 'Quand la PR est trop grosse',
    writer: 'session',
    entry: ['la PR est trop grosse pour une review sérieuse'],
    steps: ['Retrouver la PR', 'Lire les commits'],
    gate: 'le requester a confirmé le splitting',
    forbidden: ['merger une PR'],
    proof: 'la liste branches écrite par la route',
    ...over,
  }
}

function valideFlux(doc, over = {}) {
  return validateActionFlow(doc, { workflows: ACTION_WORKFLOWS, flows: [], file: 'splitting', ...over })
}

test('le flow de découpe du dépôt est valide et couvre la procédure du nœud split', async () => {
  // Given : les workflows du dépôt et le flow versionné qui cite l'un de leurs nœuds.
  const { workflows } = await loadWorkflows(MODELS, { states: STATES })
  const { actionFlows } = await loadActionFlows(ACTIONS, { workflows })

  // When
  const splitting = actionFlows.find((entry) => entry.flow === 'splitting')

  // Then : le flow est valide, lié au nœud, et porte la procédure entière.
  assert.ok(splitting, 'le flow splitting est chargé')
  assert.deepEqual(splitting.errors, [])
  assert.equal(splitting.kind, ACTION_FLOW_KIND)
  assert.equal(splitting.flow, 'splitting')
  assert.equal(splitting.workflow, 'review')
  assert.equal(splitting.action, 'split')
  assert.equal(splitting.section, 'Quand la PR est trop grosse')
  assert.equal(splitting.writer, 'session')
  assert.equal(splitting.file, 'workflows/model/actions/splitting.yml')
  assert.equal(splitting.local, false)
  assert.deepEqual(splitting.counts, { entry: 2, steps: 8, forbidden: 7 })
  const node = workflows.find((entry) => entry.workflow === 'review').nodes.find((item) => item.id === 'split')
  assert.equal(splitting.section, node.section, 'la section concorde avec le nœud')
  assert.equal(splitting.writer, node.writer, 'l’écrivain concorde avec le nœud')
  assert.ok(splitting.gate, 'la gate est renseignée')
  assert.ok(splitting.proof, 'la preuve de sortie est renseignée')

  // Les huit gestes de SPLIT_BRIEF se retrouvent dans les steps.
  const steps = splitting.steps.join('\n')
  for (const fragment of ['gh pr list', 'git log --oneline', 'confirmation explicite', 'git branch', 'pousser les branches', 'Retargéter', 'POST /missions/api/branches', 'section Review du journal']) {
    assert.match(steps, new RegExp(fragment, 'i'), `l’étape ${fragment} est transcrite`)
  }
  // Les sept interdits nomment les gestes que la session ne fait pas.
  const forbidden = splitting.forbidden.join('\n')
  for (const fragment of ['merger', 'fermer', 'libellé', 'approuver', 'main', 'force-push', 'commit nouveau']) {
    assert.match(forbidden, new RegExp(fragment, 'i'), `l’interdit ${fragment} est nommé`)
  }
})

test('un action flow valide cite un workflow et un nœud connus', () => {
  assert.deepEqual(valideFlux(flux()).errors, [])
})

test('validateActionFlow refuse chaque écart de schéma, de liste ou de lien', () => {
  const cas = [
    ['une gate vide', flux({ gate: '   ' }), 'gate', 'missing-gate'],
    ['un écrivain inconnu', flux({ writer: 'robot' }), 'writer', 'unknown-writer'],
    ['un écrivain divergent', flux({ writer: 'requester' }), 'writer', 'divergent-writer'],
    ['un workflow inconnu', flux({ workflow: 'deploy' }), 'workflow', 'unknown-workflow'],
    ['une action inconnue', flux({ action: 'deployer' }), 'action', 'unknown-action'],
    ['une section divergente', flux({ section: 'Ce qu’on constate' }), 'section', 'divergent-section'],
    ['un flow différent du fichier', flux({ flow: 'autre' }), 'flow', 'different-flow'],
    ['un genre absent', flux({ kind: undefined }), 'kind', 'unknown-kind'],
    ['une étape en double', flux({ steps: ['Lire les commits', 'lire   les commits'] }), 'steps[1]', 'duplicate-step'],
    ['une étape vide', flux({ steps: ['Retrouver la PR', ''] }), 'steps[1]', 'empty-element'],
    ['une entrée absente', flux({ entry: [] }), 'entry', 'entree-manquante'],
    ['des steps absentes', flux({ steps: [] }), 'steps', 'steps-manquantes'],
    ['des interdits absents', flux({ forbidden: [] }), 'forbidden', 'interdits-manquants'],
    ['une preuve absente', flux({ proof: ' ' }), 'proof', 'missing-proof'],
    ['une description de 281 caractères', flux({ description: 'x'.repeat(281) }), 'description', 'invalid-description'],
    ['une clé inconnue', flux({ document: 'workflows/review.md' }), 'document', 'unknown-key'],
  ]

  for (const [nom, doc, field, code] of cas) {
    const result = valideFlux(doc)
    assert.deepEqual(codes(result), [code], nom)
    assert.equal(result.errors[0].field, field, nom)
  }
})

test('un flow refuse une clé ou un couple (workflow, action) déjà pris, toutes portées confondues', () => {
  const clePrise = valideFlux(flux(), { flows: [{ flow: 'splitting', workflow: 'review', action: 'split', local: true }] })
  assert.ok(codes(clePrise).includes('duplicate-flow'), 'la clé est déjà prise')
  assert.deepEqual(codes(clePrise), ['duplicate-flow', 'duplicate-pair'], 'la même entrée prend aussi le couple')
  assert.equal(clePrise.errors[0].field, 'flow')
  assert.match(clePrise.errors[0].message, /workflows\/local\/model\/actions/)

  const pairePrise = valideFlux(flux({ flow: 'autre', title: 'Autre' }), {
    flows: [{ flow: 'splitting', workflow: 'review', action: 'split', local: false }],
    file: 'autre',
  })
  assert.deepEqual(codes(pairePrise), ['duplicate-pair'])
  assert.equal(pairePrise.errors[0].field, 'action')
})

test('fileActionFlow ordonne les treize clés et n’écrit pas une description vide', () => {
  const model = fileActionFlow(flux({ description: '   ' }))
  assert.deepEqual(Object.keys(model), ['kind', 'flow', 'title', 'workflow', 'action', 'section', 'writer', 'entry', 'steps', 'gate', 'forbidden', 'proof'])
  const ordered = YAML.stringify(model, { lineWidth: 0 })
  const keys = ['kind:', 'flow:', 'title:', 'workflow:', 'action:', 'section:', 'writer:', 'entry:', 'steps:', 'gate:', 'forbidden:', 'proof:']
  const positions = keys.map((key) => ordered.indexOf(key))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'les clés sortent dans l’ordre du schéma')
  assert.ok(YAML.stringify(fileActionFlow(flux())).includes('description:'))
})

/** Write a flow in a temporary actions directory, as a commit would. */
async function ecrireFlux(dir, doc = flux()) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'splitting.yml'), YAML.stringify(doc), 'utf8')
}

test('saveActionFlow réécrit le flow validé et n’écrit rien quand il est refusé', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'actions-save-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const actions = join(dir, 'workflows', 'model', 'actions')
  await ecrireFlux(actions)

  // Given : un flow valide sur disque, dont une étape a bougé et la gate change.
  const avant = await readFile(join(actions, 'splitting.yml'), 'utf8')

  // When : la sauvegarde d'une version valide.
  const saved = await saveActionFlow(actions, 'splitting', flux({
    title: 'Split une PR trop grosse autrement',
    steps: ['Lire les commits', 'Retrouver la PR'],
    gate: 'le requester a confirmé les bornes',
  }), { workflows: ACTION_WORKFLOWS })

  // Then : le fichier porte les treize clés dans l'ordre, et la version relue est renvoyée.
  assert.deepEqual(saved.errors, [])
  const written = await readFile(join(actions, 'splitting.yml'), 'utf8')
  const parsed = parse(written)
  assert.deepEqual(Object.keys(parsed), ['kind', 'flow', 'title', 'description', 'workflow', 'action', 'section', 'writer', 'entry', 'steps', 'gate', 'forbidden', 'proof'])
  assert.deepEqual(parsed.steps, ['Lire les commits', 'Retrouver la PR'])
  assert.equal(parsed.gate, 'le requester a confirmé les bornes')
  assert.equal(saved.local, false)

  // Et un flow refusé laisse le fichier intact.
  const refused = await saveActionFlow(actions, 'splitting', flux({ gate: '' }), { workflows: ACTION_WORKFLOWS })
  assert.deepEqual(codes(refused), ['missing-gate'])
  assert.equal(await readFile(join(actions, 'splitting.yml'), 'utf8'), written, 'le fichier refusé reste intact')
  assert.notEqual(written, avant, 'la version valide a bien été écrite')
})

test('saveActionFlow refuse un flux absent et un conflit sans écrire', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'actions-save-refus-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const actions = join(dir, 'workflows', 'model', 'actions')
  await mkdir(actions, { recursive: true })

  const absent = await saveActionFlow(actions, 'splitting', flux(), { workflows: ACTION_WORKFLOWS })
  assert.deepEqual(codes(absent), ['absent-flow'], 'un flow s’ajoute par commit, pas par le panneau')
  assert.equal(await readFile(join(actions, 'splitting.yml'), 'utf8').catch(() => null), null)

  await ecrireFlux(actions)
  const avant = await readFile(join(actions, 'splitting.yml'), 'utf8')
  const conflit = await saveActionFlow(actions, 'splitting', flux(), {
    workflows: ACTION_WORKFLOWS,
    flows: [{ flow: 'splitting-local', workflow: 'review', action: 'split', local: true }],
  })
  assert.equal(conflit.conflict, true)
  assert.deepEqual(codes(conflit), ['duplicate-pair'])
  assert.equal(await readFile(join(actions, 'splitting.yml'), 'utf8'), avant)
})

test('un flow local se lit dans son dossier, un dossier local absent ne casse rien', async (t) => {
  // Given : les dossiers d'actions dérivés d'un fichier de projets temporaire.
  const dir = await mkdtemp(join(tmpdir(), 'actions-local-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { modelsDir, localModelsDir } = actionFlowDirs(pathToFileURL(join(dir, 'missions', 'projects.yml')))

  // Then : sans dossier local, les deux lectures rendent une liste vide.
  assert.deepEqual((await loadActionFlows(modelsDir, { workflows: ACTION_WORKFLOWS })).actionFlows, [])
  assert.deepEqual((await loadActionFlows(localModelsDir, { workflows: ACTION_WORKFLOWS })).actionFlows, [])

  // When : un flow est rangé sous workflows/local/model/actions/.
  const local = fileURLToPath(localModelsDir)
  await ecrireFlux(local)

  // Then : il est listé local, avec son chemin et son document lié.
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


test('le checker sort 1 en nommant un flow orphelin sur un dossier temporaire', async (t) => {
  // Given : un dépôt temporaire complet, plus un flow dont le workflow n'existe pas.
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
  await writeFile(join(models, 'actions', 'orphelin.yml'), [
    'kind: action-flow',
    'flow: orphelin',
    'title: Flow orphelin',
    'workflow: deploy',
    'action: deployer',
    'section: Une section',
    'writer: session',
    'entry:',
    '  - une condition',
    'steps:',
    '  - une étape',
    'gate: une gate',
    'forbidden:',
    '  - un interdit',
    'proof: une preuve',
    '',
  ].join('\n'), 'utf8')

  // When : la commande du dépôt, sur ce dossier.
  const result = await promisify(execFile)(process.execPath, [join(ROOT, 'tools', 'check-workflows.mjs'), dir], { cwd: ROOT })
    .then(({ stdout }) => ({ code: 0, stdout }))
    .catch((error) => ({ code: error.code, stdout: error.stdout }))

  // Then : elle sort 1 et nomme le fichier fautif et le champ.
  assert.equal(result.code, 1, 'un flow orphelin fait échouer le checker')
  assert.match(result.stdout, /workflows\/model\/actions\/orphelin\.yml/)
  assert.match(result.stdout, /unknown-workflow/)
  assert.match(result.stdout, /action flows · 1 versionnés · 0 locaux/)
})
