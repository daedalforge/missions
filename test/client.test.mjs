import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { USAGE_ELEMENTS, actionFlowModelOf, modelOf, repositoryConflictPrompt } from '../lib/view.js'
import { MODELS_DIR, readWorkflow } from '../lib/workflows.js'
import { blockedReasonAfterWrite } from '../lib/view.js'
import { forgetToken, setBlocked } from '../lib/trackers/jira.js'

/**
 * Smoke test for the generated client bundle.
 *
 * It loads `lib/client.js` with a fake module loader and a fake React, mounts
 * the panel once, and renders every registered component. This is what catches
 * a render-time crash — the regression that made the panel blank when a
 * missing service was looked up through `ctx.get`.
 */

const SOURCE = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

/** Le corps d'une règle CSS du bundle : de quoi la juger sans la recopier. */
function regle(selector) {
  // La règle de peau est cherchée en tête de ligne : une variante sombre la
  // reprend en fin de liste, et c'est bien le corps de la peau qu'on juge.
  const tete = SOURCE.indexOf(`\n${selector} {`)
  const at = tete >= 0 ? tete + 1 : SOURCE.indexOf(`${selector} {`)
  assert.ok(at >= 0, `règle absente : ${selector}`)
  return SOURCE.slice(at + selector.length, SOURCE.indexOf('}', at))
}

/** La ligne de source qui porte un motif : de quoi juger un keyframes d'un bloc. */
function ligneDe(motif) {
  const at = SOURCE.indexOf(motif)
  assert.ok(at >= 0, `motif absent : ${motif}`)
  return SOURCE.slice(SOURCE.lastIndexOf('\n', at) + 1, SOURCE.indexOf('\n', at))
}

/** Un bloc `@keyframes` entier : le corps peut contenir d'autres accolades. */
function keyframes(nom) {
  const at = SOURCE.indexOf(`@keyframes ${nom} {`)
  assert.ok(at >= 0, `keyframes absent : ${nom}`)
  let depth = 0
  for (let index = SOURCE.indexOf('{', at); index < SOURCE.length; index += 1) {
    if (SOURCE[index] === '{') depth += 1
    if (SOURCE[index] === '}') depth -= 1
    if (depth === 0) return SOURCE.slice(at, index + 1)
  }
  assert.fail(`keyframes non fermé : ${nom}`)
}

// Minimal DOM surface: the bundle mounts one <style> and nothing else.
globalThis.document = {
  createElement: () => ({ dataset: {}, remove() {} }),
  head: { append() {} },
  addEventListener: () => {},
  removeEventListener: () => {},
}

/**
 * L'état restauré avant le premier rendu de `MissionsPanel` : la barre vide.
 * `useState` le consomme en premier, comme le ferait `sessionStorage` vide.
 */
const EMPTY_BAR = {
  query: '',
  filters: { type: null, state: null, epic: null, priority: null, project: null, missing: null },
}

function charger(storage, initialStates = [], session = undefined) {
  let captured = null
  // `sessionStorage` est injecté comme `localStorage` : chaque test tient la
  // barre de la session dans un faux stockage, sans toucher au global de Node.
  new Function('window', 'localStorage', 'sessionStorage', SOURCE)({ __ModuleLoader__: { load: (module) => { captured = module } } }, storage, session)

  const queue = [...initialStates]
  // Ce qu'un setter reçoit, dans l'ordre : de quoi prouver qu'un clic bascule
  // vraiment le panneau, pas seulement que le câblage ressemble à ça.
  const setters = []
  // Les composants gardent leur nom dans l'arbre : un test peut alors vérifier
  // quelle vue est rendue, pas seulement qu'un nœud existe. `fn` garde la
  // fonction pour la rendre pour de vrai (voir `renderTree`).
  const h = (type, props, ...children) => ({
    type: typeof type === 'function' ? type.name : type,
    fn: typeof type === 'function' ? type : null,
    props,
    children,
  })
  // Les effets sont collectés, pas exécutés : un montage de test ne doit ni
  // lancer la requête ni armer le timer de 60 s. Un test qui vise une écriture
  // de session appelle l'effet lui-même.
  const effects = []
  // Les valeurs posées par les setters, par hook : un second rendu les rejoue
  // au lieu de repartir des états de montage. C'est ce qui prouve qu'un clic
  // change bien ce que le panneau affiche.
  const updates = new Map()
  let hookIndex = 0
  const React = {
    createElement: h,
    Fragment: 'fragment',
    useState: (initial) => {
      const index = hookIndex++
      return [
        updates.has(index) ? updates.get(index) : (queue.length > 0 ? queue.shift() : (typeof initial === 'function' ? initial() : initial)),
        (next) => { updates.set(index, next); setters.push(next) },
      ]
    },
    useCallback: (fn) => fn,
    useEffect: (fn, deps) => { effects.push({ fn, deps }) },
    // Un `ref` n'a pas de nœud DOM à recevoir ici : le conteneur reste vide, ce
    // qui suffit au rendu (seul le menu ouvert lit `.contains`).
    useRef: () => ({ current: null }),
  }

  const registered = {}
  const ctx = {
    effect: (fn) => fn(),
    slots: {
      inject: (_name, fn) => fn(),
      register: (options, component) => {
        registered[options.name] = component
      },
    },
    // A cordis context throws on an unknown service: the panel must survive it.
    get: () => {
      throw new Error('service not found')
    },
  }

  const api = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  const resetHooks = () => { hookIndex = 0 }
  const reset = () => { hookIndex = 0; updates.clear() }
  return { api, ctx, registered, id: captured.id, setters, effects, queue, resetHooks, reset }
}

/** Aplatit les listes d'enfants que `Array#map` imbrique. */
function flat(children) {
  return children.reduce((all, child) => all.concat(Array.isArray(child) ? flat(child) : [child]), [])
}

/**
 * Rend un arbre comme React le ferait : chaque composant sans état est appelé
 * avec ses props, chaque nœud hôte garde ses enfants. Le panneau lui-même a des
 * hooks, on ne le rend donc pas — seulement le dashboard, qui n'en a aucun.
 */
function renderTree(node) {
  if (node === null || node === undefined || node === false) return null
  if (Array.isArray(node)) return flat(node.map(renderTree).filter((child) => child !== null))
  if (typeof node !== 'object') return node

  if (node.fn) {
    const children = node.children.length === 1 ? node.children[0] : node.children
    return renderTree(node.fn({ ...node.props, children }))
  }

  return {
    type: node.type,
    props: node.props ?? {},
    children: flat(node.children.map(renderTree).filter((child) => child !== null)),
  }
}

/** Tout le texte rendu sous un nœud, dans l'ordre du document. */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

/** Tous les nœuds d'un type donné, en profondeur d'abord. */
function findAll(node, type, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, type, found)
    return found
  }
  if (node.type === type) found.push(node)
  findAll(node.children, type, found)
  return found
}

/** Le dashboard que le panneau rend, résolu en arbre ordinaire. */
function renderDashboard(initialStates, props = {}) {
  const { api, ctx, registered, setters } = charger(undefined, initialStates)
  api.apply(ctx)

  const view = findAll(registered.main({}), 'DashboardView')[0]
  assert.ok(view, 'le panneau doit rendre DashboardView')

  return { view, tree: renderTree({ ...view, props: { ...view.props, ...props } }), setters }
}

test('le bundle charge et déclare ses slots', () => {
  const { api, ctx, registered, id } = charger()
  assert.equal(id, '@daedalforge/dsh-missions')
  assert.deepEqual(api.inject, ['slots'])

  api.apply(ctx)

  assert.deepEqual(Object.keys(registered).sort(), ['main', 'sidebar.panellist'])
})

test('chaque composant rend sans lever, même sans service uiWorkspace', () => {
  const { api, ctx, registered } = charger()
  api.apply(ctx)

  for (const [name, component] of Object.entries(registered)) {
    assert.doesNotThrow(() => component({}), `rendu de ${name}`)
  }
})

test('le volet déclare la branche et la base, et bloque sans elles', () => {
  // Le volet n'est pas enregistré comme slot : on vérifie le bundle construit,
  // seule preuve que le formulaire et l'aide de vue ont bien été inlinés.
  assert.match(SOURCE, /const DECLARE_URL = 'missions\/api\/branches'/)
  assert.match(SOURCE, /className: 'missions-declare-label' \}, 'Branch'/)
  assert.match(SOURCE, /className: 'missions-declare-label' \}, 'Base'/)
  assert.match(SOURCE, /key: mission\.key, folder: folderName, branch: branch\.trim\(\), base: base\.trim\(\)/)
  assert.match(SOURCE, /disabled: saving \|\| !dirty/)
  // Le champ est prérempli avec le nom conventionnel tant que rien n'est
  // déclaré ; une valeur déclarée reste prioritaire et rien n'est écrit avant
  // Save.
  assert.match(SOURCE, /React\.useState\(branchFieldValue\(mission\)\)/)
  assert.match(SOURCE, /function branchFieldValue\(mission = \{\}\)/)
  assert.match(SOURCE, /function suggestBranch\(mission = \{\}\)/)
  assert.match(SOURCE, /onSaved: applyDeclaration/)
  // Le volet est remonté quand la mission change : sinon Save écrirait les
  // valeurs de la mission précédente dans la suivante.
  assert.match(SOURCE, /h\(MissionDrawer, \{ key: selected\.key, mission: selected/)
  assert.match(SOURCE, /local only, nothing to commit/)
  // Un conflit d'états bloque la session : le volet doit le dire, et la note ne
  // renvoie plus au dossier pour un état qu'aucun formulaire ne corrige.
  assert.match(SOURCE, /state labels conflict/)
  assert.match(SOURCE, /Session blocked: \$\{blocker\}\./)
  assert.match(SOURCE, /role: declareNote\.error \? 'alert' : 'status'/)
  assert.match(SOURCE, /onSaved\?\.\(data\)/)
  assert.match(SOURCE, /function executionBlocker\(mission = \{\}\)/)
  assert.match(SOURCE, /Session blocked: \$\{blocker\}/)
  assert.match(SOURCE, /disabled: blocker !== null/)
  assert.match(SOURCE, /'aria-describedby': blocker \? 'missions-session-blocked' : undefined/)
})

test('le prompt de session reprend la branche et la base déclarées', () => {
  assert.match(SOURCE, /Branche : \$\{mission\.branch\} ; base : \$\{mission\.base\}\./)
})

test('le prompt de session interdit le merge et l’écriture sur main', () => {
  assert.match(SOURCE, /Garde-fou : tu ne merges jamais la PR/)
  assert.match(SOURCE, /tu n'écris jamais sur main/)
  assert.match(SOURCE, /les gestes du demandeur/)
})

test('le prompt de session nomme l’étape en cours, pas la chaîne entière', () => {
  assert.match(SOURCE, /const step = missionStep\(mission\)/)
  assert.match(SOURCE, /Étape en cours : \$\{step\} \(statut \$\{mission\.state\}\)/)
  assert.match(SOURCE, /Chaque étape se joue dans une nouvelle session/)
  // La chaîne complète invitait une session à courir plusieurs étapes.
  assert.doesNotMatch(SOURCE, /Suis le workflow du workspace/)
})

test('le bouton de session nomme l’étape courante', () => {
  assert.match(SOURCE, /const sessionLabel = step \? `Start a session — \$\{step\}` : 'Start a session'/)
  // Le nom voyage dans l'infobulle et le libellé accessible : l'icône n'a pas de texte.
  assert.match(SOURCE, /'data-tip': blocker \?\? sessionLabel/)
  assert.match(SOURCE, /'aria-label': sessionLabel,/)
})

/** Le nom accessible d'un geste du volet : les icônes n'ont plus de texte. */
function nomDuGeste(node) {
  return (node.props['aria-label'] ?? '').trim()
}

/** Le bouton d'action dont le nom accessible est exactement ce libellé. */
function boutonGeste(tree, label) {
  return findAll(tree, 'button').find((node) => nomDuGeste(node) === label) ?? null
}

/** Le bouton de session, dont le libellé finit par l'étape courante. */
function boutonSession(tree) {
  return findAll(tree, 'button').find((node) => /^Start a session/.test(nomDuGeste(node))) ?? null
}

/** Le bouton des remontées du volet, ou null quand la mission n'en rend pas. */
function boutonRemontees(tree) {
  return boutonGeste(tree, 'Check the PR feedback')
}

/** Le bouton de revue à l'aveugle du volet, ou null quand la mission n'en rend pas. */
function boutonRevueAveugle(tree) {
  return boutonGeste(tree, 'Blind review')
}

/** Le bouton de validation des collègues, ou null quand la mission n'en rend pas. */
function boutonValidation(tree) {
  return boutonGeste(tree, 'PR validated')
}

/**
 * Les gestes de la rangée du pied, dans l'ordre : le bouton lui-même, ou les
 * boutons que porte le conteneur d'infobulle d'un geste désactivable.
 */
function gestesDeLaRangee(actions) {
  const gestes = []
  for (const enfant of actions.children) {
    if (enfant === null || enfant === undefined || enfant === false) continue
    if (enfant.type === 'span') gestes.push(...findAll(enfant, 'button'))
    else gestes.push(enfant)
  }
  return gestes
}

/** Le conteneur d'infobulle d'un geste désactivable, ou `null`. */
function conteneurDe(arbre, bouton) {
  if (bouton === null || bouton === undefined) return null
  return findAll(arbre, 'span').find(
    (node) => node.props.className === 'missions-tip-anchor' && findAll(node, 'button').includes(bouton),
  ) ?? null
}

/**
 * L'infobulle d'un geste : celle de son conteneur quand il peut être désactivé,
 * celle du bouton sinon. `null` dit qu'aucune n'est posée.
 */
function infobulleDe(arbre, bouton) {
  if (bouton === null || bouton === undefined) return null
  if (bouton.props['data-tip'] !== undefined) return bouton.props['data-tip']
  const conteneur = conteneurDe(arbre, bouton)
  return conteneur === null ? null : conteneur.props['data-tip'] ?? null
}

test('le volet rend les remontées, la revue à l’aveugle et la validation en revue', () => {
  const { tree } = monterVolet({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated })
  const remontees = boutonRemontees(tree)
  assert.ok(remontees, 'le bouton des remontées doit être rendu en revue')

  // Icône seule : le nom vit dans l'infobulle et le libellé accessible.
  assert.equal(remontees.props.className, 'missions-action missions-action--icon')
  assert.equal(remontees.props.disabled, false)
  assert.equal(infobulleDe(tree, remontees), 'Check the PR feedback')
  assert.equal(remontees.props.title, undefined, 'plus de title natif')
  assert.equal(remontees.props['aria-label'], 'Check the PR feedback')
  assert.equal(textOf(remontees), '', 'le bouton ne porte plus de texte')
  assert.equal(findAll(remontees, 'svg').length, 1, 'le bouton porte une icône')

  // La validation des collègues est le geste de la revue : même rangée, à
  // côté des remontées, et c'est elle le primaire.
  const validation = boutonValidation(tree)
  assert.ok(validation, 'le bouton « PR validated » doit être rendu en revue')
  assert.equal(validation.props.className, 'missions-action missions-action--icon missions-action--primary')
  assert.equal(validation.props.disabled, false)
  assert.equal(infobulleDe(tree, validation), 'PR validated')
  assert.equal(validation.props.title, undefined, 'plus de title natif')
  assert.equal(validation.props['aria-label'], 'PR validated')
  assert.equal(textOf(validation), '', 'icône seule pour la validation aussi')
  assert.equal(findAll(validation, 'svg').length, 1, 'le bouton porte son icône')
  assert.equal(findAll(validation, 'circle').length, 1, 'la validation porte son sceau, pas le triangle de session')
  assert.equal(validation.props['aria-describedby'], undefined)
  assert.equal(typeof validation.props.onClick, 'function')

  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.ok(actions, 'le volet doit rendre la barre d’actions')
  const boutons = gestesDeLaRangee(actions)
  const iRemontees = boutons.findIndex((node) => nomDuGeste(node) === 'Check the PR feedback')
  const iAveugle = boutons.findIndex((node) => nomDuGeste(node) === 'Blind review')
  const iValidation = boutons.findIndex((node) => nomDuGeste(node) === 'PR validated')
  assert.equal(iAveugle, iRemontees + 1, 'la revue à l’aveugle suit les remontées')
  assert.equal(iValidation, iAveugle + 2, 'la découpe s’intercale entre la revue à l’aveugle et la validation')
  assert.equal(iValidation, boutons.length - 1, 'la validation est le dernier geste')
  // La session du pas n'a plus de sens : la revue est faite par les collègues.
  assert.equal(boutonSession(tree), null, 'aucune session d’étape en revue')
})

test('hors revue, le volet ne rend pas « PR validated » et garde la session d’étape', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod', 'done']) {
    const { tree } = monterVolet({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(boutonValidation(tree), null, `aucune validation pour ${state}`)
    assert.ok(boutonSession(tree), `la session d’étape reste rendue pour ${state}`)
  }
})

test('hors revue, le volet ne rend pas le bouton des remontées', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod', 'done', 'blocked', null]) {
    const { tree } = monterVolet({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(boutonRemontees(tree), null, `aucun bouton des remontées pour ${state}`)
  }
})

test('le bouton des remontées est désarmé par le même verrou que la session', () => {
  const cas = [
    [{ branch: null, base: 'main' }, 'branch is not declared, set it below or in the mission folder'],
    [{ branch: 'fix/mis-42', base: null }, 'base branch is not declared, set it below or in the mission folder'],
    [
      { branch: 'fix/mis-42', base: 'main', stateConflict: ['in-review', 'ready'] },
      'state labels conflict (in-review, ready), keep one',
    ],
  ]

  for (const [patch, message] of cas) {
    const { tree } = monterVolet({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated, ...patch })
    const bouton = boutonRemontees(tree)
    assert.ok(bouton, `le bouton reste rendu, désarmé : ${message}`)
    assert.equal(bouton.props.disabled, true)
    // L'infobulle dit pourquoi le geste est fermé ; le nom, lui, reste le geste.
    assert.equal(infobulleDe(tree, bouton), message)
    assert.equal(bouton.props['aria-label'], 'Check the PR feedback')
    assert.equal(bouton.props['aria-describedby'], 'missions-session-blocked')
    // La validation des collègues est désarmée par le même verrou.
    const validation = boutonValidation(tree)
    assert.ok(validation, `la validation reste rendue, désarmée : ${message}`)
    assert.equal(validation.props.disabled, true)
    assert.equal(infobulleDe(tree, validation), message)
    assert.equal(validation.props.title, undefined, 'plus de title natif')
    assert.equal(validation.props['aria-label'], 'PR validated')
    assert.equal(validation.props['aria-describedby'], 'missions-session-blocked')
    // Le message est bien rendu sous le bouton, et la note le cite.
    assert.match(textOf(tree), new RegExp(`Session blocked: ${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  }
})

test('le volet rend « Blind review » au travail et en revue, jamais ailleurs', () => {
  // Given une mission qui a une PR à relire, au travail puis en revue
  // When le volet rend sa rangée d'actions
  // Then le geste est là, nommé comme ses voisins, et porte son œil barré
  for (const state of ['in-progress', 'in-review']) {
    const { tree } = monterVolet({ ...MISSION, state, updatedAt: MISSION.updated })
    const bouton = boutonRevueAveugle(tree)
    assert.ok(bouton, `le bouton doit être rendu en ${state}`)
    assert.equal(bouton.props.className, 'missions-action missions-action--icon')
    assert.doesNotMatch(bouton.props.className, /--primary/)
    assert.equal(bouton.props.disabled, false)
    assert.equal(infobulleDe(tree, bouton), 'Blind review')
    assert.equal(bouton.props.title, undefined, 'plus de title natif')
    assert.equal(bouton.props['aria-label'], 'Blind review')
    assert.equal(textOf(bouton), '', 'le bouton ne porte pas de texte')
    assert.equal(findAll(bouton, 'svg').length, 1, 'le bouton porte son icône')
    assert.equal(bouton.props['aria-describedby'], undefined)
    assert.equal(typeof bouton.props.onClick, 'function')
  }

  // Then hors de ces deux états, le geste est absent : pas de PR à relire
  for (const state of ['to-refine', 'ready', 'ready-for-prod', 'done', null, 'unknown']) {
    const { tree } = monterVolet({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(boutonRevueAveugle(tree), null, `aucune revue à l'aveugle en ${state}`)
  }
})

test('la revue à l’aveugle est désarmée par le même verrou que la session', () => {
  // Given une mission au travail dont un champ déclaré manque, ou dont les
  // états se contredisent
  const cas = [
    [{ project: null }, 'repository is not declared, choose it below or in the mission folder'],
    [{ branch: null }, 'branch is not declared, set it below or in the mission folder'],
    [{ base: null }, 'base branch is not declared, set it below or in the mission folder'],
    [
      { stateConflict: ['in-progress', 'in-review'] },
      'state labels conflict (in-progress, in-review), keep one',
    ],
  ]

  // When le volet s'ouvre sur chacun de ces cas
  for (const [patch, message] of cas) {
    const { tree } = monterVolet({ ...MISSION, state: 'in-progress', updatedAt: MISSION.updated, ...patch })
    const bouton = boutonRevueAveugle(tree)
    // Then le bouton reste rendu, désarmé, son infobulle dit le verrou
    assert.ok(bouton, `le bouton reste rendu, désarmé : ${message}`)
    assert.equal(bouton.props.disabled, true)
    assert.equal(infobulleDe(tree, bouton), message)
    assert.equal(bouton.props['aria-label'], 'Blind review')
    assert.equal(bouton.props['aria-describedby'], 'missions-session-blocked')
    assert.match(textOf(tree), new RegExp(`Session blocked: ${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  }

  // Then une mission terminée ne rend pas le bouton du tout
  const { tree } = monterVolet({ ...MISSION, state: 'done', updatedAt: MISSION.updated })
  assert.equal(boutonRevueAveugle(tree), null, 'aucune revue à l’aveugle sur une mission done')
})

test('« Blind review » ouvre la session nommée avec le prompt aveugle, sans envoi', async () => {
  const { services, appels } = servicesQuiNomment()
  const { tree } = monterVolet(
    {
      ...MISSION,
      state: 'in-progress',
      repo: '~/projects/missions',
      url: 'https://github.com/daedalforge/missions/issues/42',
      updatedAt: MISSION.updated,
    },
    { services, workspaceId: 'w' },
  )

  // When le demandeur clique sur la revue à l'aveugle
  await boutonRevueAveugle(tree).props.onClick()

  // Then la session naît dans le workspace, se nomme, puis s'ouvre
  assert.deepEqual(appels.created, [{ workspaceId: 'w' }])
  assert.deepEqual(appels.renamed, ['MIS-42 · revue aveugle'])
  assert.deepEqual(appels.opened, ['s-nouvelle'])
  assert.deepEqual(appels.startSession, [], 'le chemin nommé est le seul geste')
  // Then le prompt part en brouillon seul, rien n'est envoyé
  assert.equal(appels.prompted.length, 1)
  const prompt = appels.prompted[0]
  assert.match(prompt, /^Travaille sur la mission MIS-42 — Reload onglet mission\./)
  assert.match(prompt, /gh pr list --head fix\/mis-42 --state all/)
  assert.match(prompt, /gh pr view <n>/)
  assert.match(prompt, /gh pr diff <n>/)
  assert.match(prompt, /playbook\/workspace\.md/)
  assert.match(prompt, /playbook\/execution\.md/)
  assert.match(prompt, /tu ne lis ni le journal, ni la checklist, ni l’historique de session avant ce verdict/)
  // Then ce n'est pas le prompt d'étape: aucune étape n'est jouée
  assert.doesNotMatch(prompt, /Étape en cours/)
})

test('le clic sur les remontées ouvre une session avec le prompt dédié', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push({ id, prompt: options?.prompt }) }
        : null,
  }
  const { tree } = monterVolet(
    {
      ...MISSION,
      state: 'in-review',
      repo: '~/projects/missions',
      url: 'https://github.com/daedalforge/missions/issues/42',
      updatedAt: MISSION.updated,
    },
    { services, workspaceId: 'w' },
  )

  await boutonRemontees(tree).props.onClick()
  assert.equal(captures.length, 1)
  const prompt = captures[0].prompt

  // La clé, le titre, le ticket avec ses commentaires, et le clone du projet.
  assert.match(prompt, /^Travaille sur la mission MIS-42 — Reload onglet mission\./)
  assert.match(prompt, /gh issue view 42 -R daedalforge\/missions --json [^\n]*comments/)
  assert.match(prompt, /Dépôt du projet : ~\/projects\/missions\./)
  assert.match(prompt, /Branche : fix\/mis-42 ; base : main\./)
  // La PR se retrouve par la branche ; revues et fils se lisent en ligne.
  assert.match(prompt, /gh pr list --head fix\/mis-42 --state all/)
  assert.match(prompt, /pulls\/<n>\/comments/)
  // Le tri, les cinq temps et la porte : rien ne part avant validation.
  assert.match(prompt, /corriger \/ changer le ticket \/ répondre \/ hors périmètre/)
  assert.match(prompt, /une remontée par ligne — fichier:ligne/)
  assert.match(prompt, /arrête-toi et attends la validation explicite du demandeur/)
  assert.match(prompt, /Après la validation seulement, et pour les lignes validées seules/)
  assert.match(prompt, /un commit par sujet \(`<CLÉ>: <impératif>`\)/)
  assert.doesNotMatch(prompt, /corrige sur la branche et pousse/)
  // Journal et checklist restent les preuves ; le garde-fou est complet.
  assert.match(prompt, /Journal de mission : /)
  assert.match(prompt, /Checklist de mission : /)
  assert.match(prompt, /tu ne merges jamais la PR/)
  assert.match(prompt, /tu ne touches pas aux labels/)
  assert.match(prompt, /tu ne fermes pas le ticket/)
  // Ce n'est pas le brief de l'étape : les deux prompts ne se confondent pas.
  assert.doesNotMatch(prompt, /Tu ne fais que la revue/)
})

test('« PR validated » ouvre une session avec le prompt de revue, sans relire le diff', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push(options?.prompt) }
        : null,
  }
  const { tree } = monterVolet(
    { ...MISSION, state: 'in-review', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const bouton = boutonValidation(tree)
  await bouton.props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0], /Étape en cours : revue \(statut in-review\)\./)
  assert.match(captures[0], /Tu ne fais que la revue/)
  assert.match(captures[0], /la revue du diff est celle de tes collègues/)
  assert.match(captures[0], /constates leur validation sur la PR/)
  assert.match(captures[0], /chaque critère d’acceptation porte sa preuve/)
  assert.match(captures[0], /poses le label ready-for-prod/)
  assert.match(captures[0], /sans validation des collègues/)
  assert.match(captures[0], /Playbook à lire : playbook\/revue\.md/)
  assert.doesNotMatch(captures[0], /Dépôt du projet/)
  // La relecture du diff n'est plus le geste : le brief d'hier ne revient pas.
  assert.doesNotMatch(captures[0], /chaque critère avec sa preuve, le diff/)
  assert.doesNotMatch(captures[0], /tu approuves/)
})

test('hors revue, le bouton de session garde le prompt d’hier', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push(options?.prompt) }
        : null,
  }
  const { tree } = monterVolet(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const bouton = boutonSession(tree)
  await bouton.props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0], /Étape en cours : exécution \(statut ready\)\./)
  assert.match(captures[0], /Tu ne fais que l’exécution/)
})

test('un clic sur Start a session n’écrit aucune note et ne crée qu’une session', async () => {
  const opened = []
  const connected = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? {
            connectWorkspace: (id) => connected.push(id),
            startSession: (id, options) => opened.push({ id, options }),
          }
        : null,
  }
  const { tree, setters } = monterVolet(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const bouton = boutonSession(tree)
  await bouton.props.onClick()

  // Un seul geste : startSession. connectWorkspace créerait une session blanche
  // que startSession reprendrait aussitôt, pour un aller-retour de plus. Ce faux
  // ne monte pas le contrôleur de session : le chemin de référence reste le seul
  // geste, et la session s'ouvre sans nom — le cas du shell sans contrôleur.
  assert.equal(connected.length, 0)
  assert.equal(opened.length, 1)
  assert.equal(opened[0].id, 'w')
  // Aucune note : DSH démonte le volet dès la session ouverte, la note vivait
  // moins de 50 ms et se lisait comme une erreur.
  const notes = setters.filter((value) => typeof value === 'string' && /session/i.test(value))
  assert.deepEqual(notes, [])
})

test('une session que le shell refuse laisse une note courte et lisible', async () => {
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? {
            startSession: () => {
              throw new Error('workspace/not-found')
            },
          }
        : null,
  }
  const { tree, setters } = monterVolet(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const bouton = boutonSession(tree)
  await bouton.props.onClick()

  assert.ok(setters.includes('Session not opened: workspace/not-found'))
})

/**
 * Le contrôleur de session d'un volet qui nomme : la création rend un id, le
 * renommage retient le titre, le composeur retient le brouillon, et la
 * navigation retient la session ouverte. `rename` se remplace pour juger un
 * refus du shell.
 */
function servicesQuiNomment({ rename = (title) => ({ ok: true, value: { title, seq: 4 } }) } = {}) {
  const appels = { startSession: [], created: [], renamed: [], prompted: [], opened: [], ordre: [] }
  return {
    appels,
    services: {
      getService: (name) => {
        if (name === 'uiWorkspace') {
          return {
            startSession: () => appels.startSession.push(true),
            openSession: (sessionId) => {
              appels.opened.push(sessionId)
              appels.ordre.push('open')
            },
          }
        }
        if (name === 'sessions') {
          return {
            create: async (options) => {
              appels.created.push(options)
              return 's-nouvelle'
            },
            using: async (sessionId, options, run) => run({
              binding: {
                session: {
                  rename: async (title) => {
                    appels.renamed.push(title)
                    appels.ordre.push('rename')
                    return rename(title)
                  },
                },
              },
            }),
          }
        }
        if (name === 'conversation') {
          return { input: { requestDraftInitialization: (binding, options) => appels.prompted.push(options.prompt) } }
        }
        return null
      },
    },
  }
}

test('le volet crée la session, la nomme, puis ouvre son brouillon', async () => {
  const { services, appels } = servicesQuiNomment()
  const { tree } = monterVolet(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  await boutonSession(tree).props.onClick()

  // La session naît dans le workspace de la mission, et son nom se pose avant
  // qu'elle soit publiée : la barre latérale ne la montre jamais sans titre.
  assert.deepEqual(appels.created, [{ workspaceId: 'w' }])
  assert.deepEqual(appels.renamed, ['MIS-42 · exécution'])
  assert.deepEqual(appels.opened, ['s-nouvelle'])
  // startSession crée et ouvre d'un coup, sans rendre d'identité : il ne peut
  // pas nommer, il reste donc le repli d'un shell sans contrôleur de session.
  assert.deepEqual(appels.startSession, [])
  // Le prompt reste un brouillon : il part dans le composeur, rien n'est envoyé.
  assert.equal(appels.prompted.length, 1)
  assert.match(appels.prompted[0], /Étape en cours : exécution \(statut ready\)\./)
})

test('chaque geste du volet nomme sa session', async () => {
  const cas = [
    ['la session d’étape', { state: 'ready' }, boutonSession, 'MIS-42 · exécution'],
    ['la revue validée', { state: 'in-review' }, boutonValidation, 'MIS-42 · revue'],
    ['les remontées', { state: 'in-review' }, boutonRemontees, 'MIS-42 · remontées'],
    ['la validation de la mission', { state: 'ready' }, boutonValidationMission, 'MIS-42 · validation'],
    ['la revue à l’aveugle', { state: 'in-progress' }, boutonRevueAveugle, 'MIS-42 · revue aveugle'],
    ['la session libre', { state: 'ready' }, boutonLibre, 'MIS-42 · question'],
    ['le découpage en PR', { state: 'in-review' }, (tree) => boutonGeste(tree, 'Split into several PRs'), 'MIS-42 · découpage'],
  ]

  for (const [geste, patch, trouver, titre] of cas) {
    const { services, appels } = servicesQuiNomment()
    const { tree } = monterVolet(
      { ...MISSION, ...patch, updatedAt: MISSION.updated },
      { services, workspaceId: 'w' },
    )
    const bouton = trouver(tree)
    assert.ok(bouton, `${geste} : le bouton doit être rendu`)
    await bouton.props.onClick()
    assert.deepEqual(appels.renamed, [titre], `${geste} : la session porte son nom`)
  }
})

test('un renommage refusé ne retire ni le brouillon ni la session', async () => {
  const { services, appels } = servicesQuiNomment({
    rename: () => ({ ok: false, error: { message: 'session/title-invalid' } }),
  })
  const { tree } = monterVolet(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  await boutonSession(tree).props.onClick()

  // Le shell refuse le titre ; le geste reste entier : brouillon posé, session
  // ouverte. Un nom n'est pas une condition pour travailler.
  assert.deepEqual(appels.renamed, ['MIS-42 · exécution'])
  assert.equal(appels.prompted.length, 1)
  assert.deepEqual(appels.opened, ['s-nouvelle'])
})

test('le prompt n’est plus construit en ligne dans le gabarit du volet', async () => {
  const template = await readFile(new URL('../src/client.template.js', import.meta.url), 'utf8')

  // Le volet appelle les helpers : la chaîne du prompt vit dans lib/view.js.
  assert.match(template, /const prompt = missionSessionPrompt\(mission\)/)
  assert.match(template, /const feedbackPrompt = feedbackSessionPrompt\(mission\)/)
  assert.doesNotMatch(template, /Garde-fou : tu ne merges jamais la PR/)
  assert.doesNotMatch(template, /Chaque étape se joue dans une nouvelle session/)
  // Le bundle, lui, porte bien les deux helpers et le bouton.
  assert.match(SOURCE, /function missionSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /function feedbackSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /const FEEDBACK_BRIEF =/)
  assert.match(SOURCE, /Check the PR feedback/)
  assert.match(SOURCE, /const validateLabel = 'PR validated'/)
  assert.match(SOURCE, /h\(ActionIcon, \{ name: 'validate' \}\)/)
  assert.match(SOURCE, /mission\.state === 'in-review'/)
  // La session libre suit le même chemin : son prompt vit à côté, pas en ligne.
  assert.match(template, /const freePrompt = freeSessionPrompt\(mission\)/)
  assert.match(SOURCE, /function freeSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /const FREE_BRIEF =/)
  // La session de validation suit le même chemin : prompt dans lib/view.js, bouton
  // dans le gabarit, et le libellé du geste.
  assert.match(template, /const validationPrompt = validationSessionPrompt\(mission\)/)
  assert.match(SOURCE, /function validationSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /const VALIDATION_BRIEF =/)
  assert.match(SOURCE, /const validationLabel = 'Validate the mission'/)
  assert.match(SOURCE, /h\(ActionIcon, \{ name: 'audit' \}\)/)
  assert.match(SOURCE, /stateInRange\(mission\.state, 'ready', 'in-review'\) && \(mission\.tracker === 'github' \|\| mission\.tracker === 'jira'\)/)
  // La revue à l’aveugle suit le même chemin : prompt et brief dans
  // lib/view.js, bouton et œil barré dans le gabarit.
  assert.match(template, /const blindPrompt = blindReviewPrompt\(mission\)/)
  assert.match(SOURCE, /function blindReviewPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /const BLIND_REVIEW_BRIEF =/)
  assert.match(SOURCE, /const blindLabel = 'Blind review'/)
  assert.match(SOURCE, /h\(ActionIcon, \{ name: 'blind' \}\)/)
})

/** Le bouton de session libre du volet, ou null quand la mission n'en rend pas. */
function boutonLibre(tree) {
  return boutonGeste(tree, 'Start a free session')
}

test('le volet rend « Start a free session » à toutes les étapes sauf done', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod']) {
    const { tree } = monterVolet({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.ok(boutonLibre(tree), `le bouton libre doit être rendu pour ${state}`)
  }
  // Une mission fermée ne joue aucune session : le bouton disparaît.
  const { tree } = monterVolet({ ...MISSION, state: 'done', updatedAt: MISSION.updated })
  assert.equal(boutonLibre(tree), null, 'aucune session libre sur une mission done')
})

test('le bouton libre est secondaire, titré et reste au-dessus de la session', () => {
  const { tree } = monterVolet({ ...MISSION, state: 'in-progress', updatedAt: MISSION.updated })
  const bouton = boutonLibre(tree)
  assert.ok(bouton, 'le bouton libre doit être rendu')

  // Icône seule, active : son nom voyage dans l'infobulle et le libellé
  // accessible, comme les autres gestes de la rangée.
  assert.equal(bouton.props.className, 'missions-action missions-action--icon')
  assert.doesNotMatch(bouton.props.className, /--primary/)
  assert.equal(bouton.props.disabled, false)
  assert.equal(infobulleDe(tree, bouton), 'Start a free session')
  assert.equal(bouton.props.title, undefined, 'plus de title natif')
  assert.equal(bouton.props['aria-label'], 'Start a free session')
  assert.equal(textOf(bouton), '', 'le bouton ne porte plus de texte')
  assert.equal(findAll(bouton, 'svg').length, 1, 'le bouton porte une icône')
  assert.equal(bouton.props['aria-describedby'], undefined)
  assert.equal(typeof bouton.props.onClick, 'function')

  // Il précède le bouton de session, qui reste le primaire et le dernier.
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.ok(actions, 'le volet doit rendre la barre d’actions')
  const boutons = gestesDeLaRangee(actions)
  const iLibre = boutons.findIndex((node) => nomDuGeste(node) === 'Start a free session')
  const iSession = boutons.findIndex((node) => /^Start a session/.test(nomDuGeste(node)))
  assert.ok(iLibre >= 0, 'le bouton libre est dans la barre d’actions')
  assert.ok(iSession > iLibre, 'la session d’étape reste après la session libre')
  assert.match(boutons[iSession].props.className, /missions-action--primary/)
})

test('le thème Naruto rend le bouton libre sans règle nouvelle', () => {
  const { tree } = monterVolet({ ...MISSION, state: 'in-progress', updatedAt: MISSION.updated })
  const bouton = boutonLibre(tree)
  assert.equal(bouton.props.className, 'missions-action missions-action--icon')

  // La classe suffit : le manga ne réécrit que `.missions-action` et le primaire.
  const manga = regle('.missions-panel[data-skin="paper"] .missions-action')
  assert.match(manga, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(manga, /box-shadow: 2px 2px 0 var\(--skin-shadow\)/)
  assert.match(regle('.missions-panel[data-skin="paper"] .missions-action--primary'), /background: var\(--skin-ink\)/)
})

test('la rangée du pied aligne les icônes sur une seule ligne', () => {
  const actions = regle('.missions-drawer-actions')
  assert.match(actions, /display: flex/)
  assert.match(actions, /flex-direction: row/)
  assert.match(actions, /flex-wrap: wrap/)
  assert.match(actions, /align-items: center/)
  assert.match(actions, /gap: 6px/)

  // L'icône est un carré de 34 px : la hauteur de la famille, sans texte.
  const icone = regle('.missions-action--icon')
  assert.match(icone, /width: 34px/)
  assert.match(icone, /height: 34px/)
  assert.match(icone, /padding: 0/)

  // Le focus reste visible au clavier, et le manga garde son encre.
  assert.match(regle('.missions-action:focus-visible'), /outline: 2px solid/)
  assert.match(
    regle('.missions-panel[data-skin="paper"] .missions-action:focus-visible'),
    /outline-color: var\(--skin-ink\)/,
  )

  // Le pied empile deux choses seulement : la clôture textuelle et la rangée.
  assert.match(regle('.missions-drawer-foot'), /flex-direction: column/)
})

/** Le bouton de validation de la mission, ou null quand la mission n'en rend pas. */
function boutonValidationMission(tree) {
  return boutonGeste(tree, 'Validate the mission')
}

test('le volet rend « Validate the mission » de ready à la revue, GitHub ou Jira', () => {
  // Given une mission prête, en cours ou en revue, sur les deux boards
  // When le volet rend sa rangée d'actions
  // Then le geste de validation est là, nommé comme ses voisins
  for (const tracker of ['github', 'jira']) {
    for (const state of ['ready', 'in-progress', 'in-review']) {
      const { tree } = monterVolet({ ...MISSION, state, tracker, updatedAt: MISSION.updated })
      const bouton = boutonValidationMission(tree)
      assert.ok(bouton, `le bouton de validation doit être rendu pour ${tracker} en ${state}`)
      assert.equal(bouton.props.className, 'missions-action missions-action--icon')
      assert.doesNotMatch(bouton.props.className, /--primary/)
      assert.notEqual(bouton.props.disabled, true)
      assert.equal(infobulleDe(tree, bouton), 'Validate the mission')
      assert.equal(bouton.props['aria-label'], 'Validate the mission')
      assert.equal(bouton.props.title, undefined, 'plus de title natif')
      assert.equal(textOf(bouton), '', 'le bouton ne porte pas de texte')
      assert.equal(findAll(bouton, 'svg').length, 1, 'le bouton porte une icône')
    }
  }
})

test('le bouton de validation est absent avant ready, après la revue, et sans board', () => {
  // Given chaque état hors de la fenêtre ready → in-review, puis une mission sans board
  // When le volet rend sa rangée
  // Then aucune validation n'est offerte : la fenêtre est cadrée
  for (const state of ['to-refine', 'ready-for-prod', 'done']) {
    const { tree } = monterVolet({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(boutonValidationMission(tree), null, `aucune validation en ${state}`)
  }

  const jira = monterVolet({ ...MISSION, tracker: 'jira', state: 'ready-for-prod', updatedAt: MISSION.updated }).tree
  assert.equal(boutonValidationMission(jira), null, 'aucune validation d’une board Jira après la revue')

  const sansBoard = monterVolet({ ...MISSION, state: 'in-progress', tracker: null, updatedAt: MISSION.updated }).tree
  assert.equal(boutonValidationMission(sansBoard), null, 'aucune validation sans board lisible')
})

test('le clic sur la validation ouvre une session avec le prompt de validation, sans envoi', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push({ id, options }) }
        : null,
  }
  const { tree } = monterVolet(
    {
      ...MISSION,
      state: 'ready',
      repo: '~/projects/missions',
      url: 'https://github.com/daedalforge/missions/issues/42',
      updatedAt: MISSION.updated,
    },
    { services, workspaceId: 'w' },
  )

  // When le demandeur clique sur la validation
  await boutonValidationMission(tree).props.onClick()

  // Then une session est préremplie avec le prompt de validation seul
  assert.equal(captures.length, 1)
  assert.equal(captures[0].id, 'w')
  assert.deepEqual(Object.keys(captures[0].options), ['prompt'])
  const prompt = captures[0].options.prompt
  assert.match(prompt, /Tu ne fais que la validation du besoin de la mission/)
  assert.match(prompt, /gh issue view 42 -R daedalforge\/missions --json [^\n]*comments/)
  // Then le ticket est la seule source : ni dossier, ni journal, ni checklist,
  // ni dépôt, ni playbook
  assert.doesNotMatch(prompt, /Playbook à lire|Journal de mission|Checklist de mission|Dépôt du projet/)
  assert.match(prompt, /Type : feat/)
  assert.match(prompt, /Priorité : high/)
  // Then ce n'est pas le prompt d'étape : aucune étape n'est jouée
  assert.doesNotMatch(prompt, /Étape en cours/)
})

test('le clic sur la validation d’une mission Jira ouvre le prompt des routes du panneau', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push({ id, options }) }
        : null,
  }
  const { tree } = monterVolet(
    {
      ...MISSION,
      key: 'EX-1207',
      folder: 'EX-1207',
      state: 'ready',
      tracker: 'jira',
      repo: '~/projects/backend',
      url: 'https://example.atlassian.net/browse/EX-1207',
      updatedAt: MISSION.updated,
    },
    { services, workspaceId: 'w' },
  )

  await boutonValidationMission(tree).props.onClick()

  assert.equal(captures.length, 1)
  assert.deepEqual(Object.keys(captures[0].options), ['prompt'])
  const prompt = captures[0].options.prompt
  // Then le ticket se lit par la route hôte, jamais par `gh`
  assert.match(prompt, /curl -sS "\$DSH_WEB_URL\/missions\/api\/ticket\?key=EX-1207"/)
  assert.doesNotMatch(prompt, /gh issue view/)
  // Then les écritures passent par les routes, une correction ciblée à la fois
  assert.match(prompt, /\/missions\/api\/ticket\/body/)
  assert.match(prompt, /\/missions\/api\/ticket\/comment/)
  assert.match(prompt, /expectedUpdated/)
  // Then aucun fichier local, aucune étape
  assert.doesNotMatch(prompt, /Journal de mission|Checklist de mission|Dépôt du projet|Playbook à lire/)
  assert.doesNotMatch(prompt, /Étape en cours/)
})

test('chaque geste de la rangée ne porte que son icône, nommée', () => {
  const { tree } = monterVolet({
    ...MISSION,
    state: 'in-review',
    url: 'https://github.com/daedalforge/missions/issues/42',
    updatedAt: MISSION.updated,
  })
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  const gestes = gestesDeLaRangee(actions)
  assert.deepEqual(gestes.map(nomDuGeste), [
    'Pin',
    'Open on the tracker',
    'Validate the mission',
    'Start a free session',
    'Check the PR feedback',
    'Blind review',
    'Split into several PRs',
    'PR validated',
  ])

  for (const geste of gestes) {
    assert.equal(textOf(geste), '', `${nomDuGeste(geste)} ne porte pas de texte visible`)
    const icones = findAll(geste, 'svg')
    assert.equal(icones.length, 1, `${nomDuGeste(geste)} porte une seule icône`)
    assert.equal(icones[0].props['aria-hidden'], 'true', 'l’icône reste décorative')
    assert.equal(geste.props.title, undefined, `${nomDuGeste(geste)} ne porte plus de title natif`)
    assert.equal(infobulleDe(tree, geste), nomDuGeste(geste), `${nomDuGeste(geste)} garde le même nom en infobulle`)
    assert.match(geste.props.className, /missions-action--icon/)
  }
  // La validation des collègues est l'action primaire, et la dernière.
  assert.match(gestes.at(-1).props.className, /missions-action--primary/)
  assert.equal(gestes.at(-1).props['aria-label'], 'PR validated')
})

test('la session bloquée dit pourquoi dans son infobulle, son nom ne change pas', () => {
  const bloqueArbre = monterVolet({ ...MISSION, branch: null, base: null, updatedAt: MISSION.updated }).tree
  const bloque = boutonSession(bloqueArbre)
  assert.equal(bloque.props.disabled, true)
  assert.equal(bloque.props.title, undefined, 'plus de title natif')
  assert.equal(infobulleDe(bloqueArbre, bloque), 'branch is not declared, set it below or in the mission folder')
  assert.equal(bloque.props['aria-label'], 'Start a session — exécution')
  assert.equal(bloque.props['aria-describedby'], 'missions-session-blocked')

  // Débloquée, l'infobulle reprend le libellé du geste.
  const libreArbre = monterVolet({ ...MISSION, updatedAt: MISSION.updated }).tree
  const libre = boutonSession(libreArbre)
  assert.equal(infobulleDe(libreArbre, libre), 'Start a session — exécution')
  assert.equal(libre.props['aria-describedby'], undefined)
})

test('le clic sur la session libre ouvre une session avec le prompt libre, sans envoi', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push({ id, options }) }
        : null,
  }
  const { tree } = monterVolet(
    {
      ...MISSION,
      state: 'in-progress',
      repo: '~/projects/missions',
      url: 'https://github.com/daedalforge/missions/issues/42',
      updatedAt: MISSION.updated,
    },
    { services, workspaceId: 'w' },
  )

  await boutonLibre(tree).props.onClick()
  assert.equal(captures.length, 1)
  assert.equal(captures[0].id, 'w')
  // Le préremplissage seul : le prompt, rien d'autre, aucun envoi.
  assert.deepEqual(Object.keys(captures[0].options), ['prompt'])
  const prompt = captures[0].options.prompt

  // L'identité, le ticket au CLI et le statut en information.
  assert.match(prompt, /^Travaille sur la mission MIS-42 — Reload onglet mission\./)
  assert.match(prompt, /gh issue view 42 -R daedalforge\/missions --json [^\n]*comments/)
  assert.match(prompt, /Statut du ticket : in-progress \(information seule\)\./)
  assert.match(prompt, /Dépôt du projet : ~\/projects\/missions\./)
  // Journal et checklist sont nommés en lecture seule.
  assert.match(prompt, /Journal de mission : /)
  assert.match(prompt, /Checklist de mission : /)
  // Ce n'est pas le prompt d'étape : ni étape, ni avancement du ticket.
  assert.match(prompt, /Session libre/)
  assert.match(prompt, /aucune étape du workflow/)
  assert.doesNotMatch(prompt, /Étape en cours/)
  assert.doesNotMatch(prompt, /Tu ne fais que l’exécution/)
})

test('sans branche, la session libre reste active quand la session d’étape est bloquée', () => {
  const { tree } = monterVolet({
    ...MISSION,
    state: 'to-refine',
    branch: null,
    base: null,
    updatedAt: MISSION.updated,
  })

  const libre = boutonLibre(tree)
  assert.ok(libre, 'le bouton libre doit être rendu en cadrage sans branche')
  assert.equal(libre.props.disabled, false)
  assert.equal(infobulleDe(tree, libre), 'Start a free session')
  assert.equal(libre.props['aria-describedby'], undefined)

  // L'étape, elle, reste fermée : la note du pied la concerne.
  const session = boutonSession(tree)
  assert.equal(session.props.disabled, true)
  assert.match(textOf(tree), /Session blocked: branch is not declared/)
})

test('le volet lit le journal de mission, sans dépendance de rendu', () => {
  assert.match(SOURCE, /const JOURNAL_URL = 'missions\/api\/journal'/)
  // L'onglet s'appelle Journal : la section ne répète pas le titre, elle garde
  // le chemin et la date.
  assert.match(SOURCE, /className: 'missions-journal-meta' \}/)
  assert.match(SOURCE, /className: 'missions-journal-text', tabIndex: 0 \}, journal\.source/)
  assert.match(SOURCE, /No journal yet — it is written at cadrage\./)
  assert.match(SOURCE, /mission\.folder \? `missions\/\$\{mission\.folder\}\/journal\.md`/)
  assert.match(SOURCE, /Journal de mission : \$\{journalPath\}/)
  // Le journal n'est pas dans la liste : le volet le demande à l'ouverture.
  assert.match(SOURCE, /fetch\(`\$\{JOURNAL_URL\}\?key=\$\{encodeURIComponent\(mission\.key\)\}&project=\$\{encodeURIComponent\(mission\.project \?\? ''\)\}`/)
})

test('le volet découpe le détail en trois onglets', () => {
  assert.match(SOURCE, /const DRAWER_TABS = \[\n\s+\{ id: 'details', label: 'Details' \},\n\s+\{ id: 'journal', label: 'Journal' \},\n\s+\{ id: 'checklist', label: 'Checklist' \},\n\s+\]/)
  // Le volet s'ouvre sur Details : c'est l'onglet qui porte l'existant.
  assert.match(SOURCE, /const \[section, setSection\] = React\.useState\('details'\)/)
  assert.match(SOURCE, /className: 'missions-drawer-tabs', role: 'tablist'/)
  assert.match(SOURCE, /'aria-selected': section === entry\.id \? 'true' : 'false'/)
  assert.match(SOURCE, /'aria-controls': section === entry\.id \? 'missions-drawer-panel' : undefined/)
  // Chaque onglet du volet compte le geste qui l'ouvre, puis l'ouvre.
  assert.match(SOURCE, /onClick: \(\) => \{ track\(`mission\.tab\.\$\{entry\.id\}`\); setSection\(entry\.id\) \}/)
  assert.match(SOURCE, /role: 'tabpanel'/)
  assert.match(SOURCE, /'aria-labelledby': `missions-drawer-tab-\$\{section\}`/)
  // Un seul panneau, un id stable : aucun aria-controls ne pointe dans le vide.
  assert.match(SOURCE, /id: 'missions-drawer-panel'/)
  // Journal et checklist défilent : la zone elle-même prend le focus clavier.
  assert.match(SOURCE, /h\('pre', \{ className: 'missions-journal-text', tabIndex: 0 \}/)
  // Les deux thèmes stylent la barre : le défaut et le manga.
  assert.match(SOURCE, /\.missions-drawer-tabs \{/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer-tabs \{/)
  // Le panneau est déjà séparé par le trait des onglets : aucun bloc ne
  // rajoute une bordure haute, propriétés comprises.
  assert.match(SOURCE, /\.missions-drawer-panel \.missions-props, \.missions-drawer-panel \.missions-journal, \.missions-drawer-panel \.missions-checklist \{ padding-top: 0; border-top: 0; \}/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer-panel \.missions-props \{ border-top: 0; \}/)
  // Un seul bloc à la fois : le panneau ne rend que la section active.
  assert.match(SOURCE, /const panelContent = section === 'journal' \? journalPanel : section === 'checklist' \? checklistPanel : detailsPanel/)
})

test('le volet range l’existant dans Details, chaque fichier dans son onglet', () => {
  const details = SOURCE.indexOf('const detailsPanel')
  const journal = SOURCE.indexOf('const journalPanel')
  const checklist = SOURCE.indexOf('const checklistPanel')
  const actions = SOURCE.indexOf("className: 'missions-drawer-actions'")
  assert.ok(details > 0 && details < journal && journal < checklist, 'ordre des panneaux')
  // Propriétés et déclaration sont dans Details, pas dans les onglets.
  assert.ok(SOURCE.indexOf("className: 'missions-props'") > details)
  assert.ok(SOURCE.indexOf("className: 'missions-props'") < journal)
  assert.ok(SOURCE.indexOf("className: 'missions-declare'") > details)
  assert.ok(SOURCE.indexOf("className: 'missions-declare'") < journal)
  // Le journal n'est rendu que par son panneau.
  assert.ok(SOURCE.indexOf("className: 'missions-journal-text'") > journal)
  assert.ok(SOURCE.indexOf("className: 'missions-journal-text'") < checklist)
  // La checklist n'est rendue que par le sien.
  assert.ok(SOURCE.indexOf('h(ChecklistBlocks, { blocks: checklistView.blocks })') > checklist)
  // Les actions restent hors du panneau : accessibles depuis les trois onglets.
  assert.ok(actions > checklist)
})

test('le journal et la checklist prennent la hauteur restante du volet', () => {
  // Le modificateur n'est posé que hors Details : le volet garde son défilement
  // pour les propriétés et les champs.
  assert.match(SOURCE, /const filling = section !== 'details'/)
  assert.match(SOURCE, /className: filling \? 'missions-drawer missions-drawer--fill' : 'missions-drawer'/)
  // La hauteur se propage du panneau à la section puis à la zone.
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-drawer-panel \{ flex: 1; min-height: 120px; \}/)
  // Sans align-content, la grille étire ses lignes sur toute la hauteur.
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-checklist-body \{ align-content: start; \}/)
  // Les zones défilantes prennent le focus : c'est elles que le clavier fait défiler.
  assert.match(SOURCE, /h\('pre', \{ className: 'missions-journal-text', tabIndex: 0 \}/)
  assert.match(SOURCE, /h\('div', \{ className: 'missions-checklist-body', tabIndex: 0 \}/)
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-drawer-panel > section \{ display: flex; flex-direction: column; flex: 1; min-height: 0; \}/)
  // Plus de hauteur fixe héritée : la zone prend la place disponible.
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-journal-text, \.missions-drawer--fill \.missions-checklist-body \{ max-height: none; flex: 1; min-height: 0; \}/)
})

test('le bundle cantonne done à l’onglet Done, jamais à la liste ouverte', () => {
  assert.match(SOURCE, /const STATE_ORDER = \['in-progress', 'in-review', 'ready', 'to-refine', 'ready-for-prod', 'done'\]/)
  assert.match(SOURCE, /STATE_FILTER_ORDER = \['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done'\]/)
  assert.match(SOURCE, /done: 'done'/)
  // Done est un onglet déclaré entre Missions et Repositories, pas un filtre, et
  // il porte le compte des closes déclarées : sa pastille a sa route à part.
  assert.match(SOURCE, /\{ id: 'done', label: 'Done', source: 'tracker', badge: 'done' \},/)
  // Tasks ne lit pas le tracker et ne porte aucun compte.
  assert.match(SOURCE, /\{ id: 'tasks', label: 'Tasks', source: 'host', badge: 'tasks' \},/)
  assert.match(SOURCE, /const DONE_COUNT_URL = 'missions\/api\/done\/count'/)
  // La liste ouverte ne relit plus done, même si un filtre le nomme : seul le
  // périmètre Done passe `allowDone`.
  assert.match(SOURCE, /if \(!allowDone && mission\.state === 'done'\) return false/)
  assert.match(SOURCE, /query: '', allowDone \}\)/)
  assert.match(SOURCE, /sortMissions\(filterMissions\(missions, \{ \.\.\.filters, query: '', allowDone \}\)\)/)
  // L'index des checklists se lit pour les deux onglets, Done compris.
  assert.match(SOURCE, /if \(tab !== 'missions' && tab !== 'done'\) return undefined/)
  // Done lit les closes par son propre appel et dit son vide propre.
  assert.match(SOURCE, /\?done=1/)
  assert.match(SOURCE, /No done mission declared on this machine\./)
})

test('l’onglet Done rend l’arbre de Missions, son vide et son pied', () => {
  const doneMission = {
    key: 'MIS-6', title: 'mission close', state: 'done', type: 'bug', priority: 'high',
    project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z',
  }
  const openMission = {
    key: 'MIS-7', title: 'mission ouverte', state: 'in-review', type: 'story', priority: 'normal',
    project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z',
  }
  const states = (missions) => [
    EMPTY_BAR,
    dashboardView(DASH_MISSIONS.filter((mission) => mission.state !== 'done')),
    'done',
    '',
    { ...EMPTY_BAR.filters },
    null,
    'default',
    null,
    EMPTY_BAR,
    { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w' },
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
  ]

  // L'onglet Done reçoit le même arbre que Missions, paramétré pour son
  // périmètre : les closes passent le budget, les libellés disent l'onglet.
  const panel = monter(states([openMission, doneMission]))
  const view = findAll(panel, 'MissionsView')[0]
  assert.ok(view, 'l’onglet Done porte la même vue, nourrie par sa lecture')
  assert.equal(view.props.allowDone, true)
  assert.equal(view.props.label, 'Done outline')
  assert.equal(view.props.footLabel, 'done')
  assert.equal(view.props.emptyText, 'No done mission declared on this machine.')
  assert.ok('checklists' in view.props, 'l’index des checklists suit l’onglet Done')
  assert.ok('selected' in view.props, 'le volet ouvert gouverne l’arbre de Done')

  const rendu = renderTree(view)
  // Le champ de l'arbre de Done garde son libellé, son raccourci et son compte.
  const champs = findAll(rendu, 'input').filter((node) => node.props.type === 'search')
  assert.equal(champs.length, 1, 'un seul champ de recherche')
  assert.equal(champs[0].props['aria-label'], 'Done outline')
  assert.equal(
    textOf(findAll(rendu, 'span').find((node) => node.props.className === 'missions-wb-kbd')),
    '⌘K',
    'le raccourci du champ suit l’arbre de Done',
  )
  const lignes = findAll(rendu, 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(lignes.length, 1, 'seule la mission close est dans l’arbre')
  assert.match(textOf(lignes[0]), /mission close/)
  assert.doesNotMatch(textOf(lignes[0]), /mission ouverte/)
  assert.deepEqual(
    findAll(rendu, 'div').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-card')),
    [],
    'Done ne monte aucune carte',
  )

  // Le statut est figé en Done : aucun select de tri, aucune « All open states ».
  assert.equal(
    findAll(rendu, 'select').filter((node) => /^Filter by /.test(node.props['aria-label'] ?? '')).length,
    0,
    'aucun select de tri dans la barre de Done',
  )
  const text = textOf(rendu)
  assert.doesNotMatch(text, /Sort/)
  assert.doesNotMatch(text, /All open states/)
  // Le pied dit le périmètre de l'onglet, jamais celui de la liste ouverte.
  assert.match(text, /1 done/)
  assert.doesNotMatch(text, /1 open/)

  // L'ouverte reste absente même sous une requête qui la nomme : la vue
  // filtre son périmètre avant le matcher, pas après.
  const nommee = renderTree({ ...view, props: { ...view.props, query: 'mission ouverte' } })
  assert.doesNotMatch(textOf(nommee), /mission ouverte/)
  assert.doesNotMatch(textOf(nommee), /MIS-7/)
  assert.deepEqual(
    findAll(nommee, 'div').filter((node) => node.props.className === 'missions-tree-row'),
    [],
    'aucune ligne ne répond à la requête',
  )
  // Le pied compte le périmètre de l'onglet, pas les lignes que la requête garde.
  assert.match(textOf(nommee), /1 done/)
  // Le compte du champ, lui, dit les lignes rendues sur celles du périmètre.
  assert.match(
    textOf(findAll(nommee, 'span').find((node) => node.props.className === 'missions-wb-count')),
    /0 of 1/,
  )

  const empty = textOf(renderTree(monter(states([]))))
  assert.match(empty, /No done mission declared on this machine\./)
})

test('l’onglet Done cherche dans la checklist comme Missions', () => {
  // Given une seule mission close dont trois lignes de checklist parlent de
  // « session » : la requête ne touche que la checklist, pas les champs.
  const checklists = {
    'MIS-1': {
      counts: { total: 5, checked: 2, partial: 0, open: 3 },
      lines: [
        { text: 'The session key still restores the tab', state: 'open' },
        { text: 'A session timeout is documented', state: 'checked' },
        { text: 'Session writes one journal line', state: 'checked' },
        { text: 'The suite is green', state: 'open' },
        { text: 'The README names the tab', state: 'open' },
      ],
    },
  }
  const { vue } = monterDone({ checklists, missions: [BATCH_DONE[0]] })

  // When la requête porte sur la checklist
  const rendu = renderTree({ ...vue, props: { ...vue.props, query: 'session' } })

  // Then la ligne de checklist porte la mission, avec deux ancres et le reste
  const ligne = findAll(rendu, 'div').find((node) => node.props.className === 'missions-tree-row')
  assert.ok(ligne, 'la mission de la ligne trouvée est dans l’arbre de Done')
  assert.match(textOf(ligne), /MIS-1/)
  const ancres = findAll(ligne, 'div').filter((node) => node.props.className === 'missions-tree-anchor')
  assert.equal(ancres.length, 2, 'deux ancres au plus')
  assert.match(textOf(ancres[0]), /The session key still restores the tab/)
  assert.match(textOf(ligne), /checklist 2 \/ 5/)
  assert.match(
    textOf(findAll(ligne, 'div').find((node) => node.props.className === 'missions-tree-overflow')),
    /\+1/,
  )
  // Le lot compte les lignes de l'arbre : une mission répond, une seule clé.
  assert.equal(boutonLot(rendu).props['aria-label'], 'Archive 1 mission')
})

test('l’onglet Done garde les filtres de l’arbre, sans statut ni bande', () => {
  // Given la barre close active par un filtre de priorité
  const { vue, setters } = monterDone({ filters: { priority: ['high'] } })

  // Then la barre de l'arbre est là, ses chips aussi, sans select ni bande
  const rendu = renderTree(vue)
  const text = textOf(rendu)
  for (const chip of ['Type', 'Epic', 'Repository', 'Priority', 'Missing']) {
    assert.match(text, new RegExp(chip), `le chip ${chip} est rendu`)
  }
  assert.deepEqual(findAll(rendu, 'select'), [])
  assert.doesNotMatch(text, /All open states/)
  assert.deepEqual(
    findAll(rendu, 'div').filter((node) => node.props.className === 'missions-band'),
    [],
    'aucune bande d’états dans une vue close',
  )

  // Then Clear remet la barre close à son état de Done, pas à zéro état
  const clear = findAll(rendu, 'button').find((node) => node.props.className === 'missions-clear')
  assert.ok(clear, 'la barre active porte Clear')
  clear.props.onClick()
  assert.ok(
    setters.some((value) => value && typeof value === 'object' && Array.isArray(value.state) && value.state.join() === 'done'),
    'Clear garde le statut figé de Done',
  )
})

test('l’onglet Done garde le clavier et le volet de l’arbre', () => {
  // Given un volet ouvert sur une mission close, et une requête en cours
  const { vue, setters } = monterDone({ selected: { key: 'MIS-1' }, query: 'mis' })
  const brut = findAll(vue.fn({ ...vue.props }), 'Workbench')[0]
  assert.equal(brut.props.drawerOpen, true, 'le volet ouvert gouverne l’arbre de Done')

  // When Échap tombe, le volet se ferme et la requête reste en place
  const volet = renderTree(brut)
  const avant = setters.length
  volet.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.equal(setters.length, avant, 'Échap ne vide pas la requête quand le volet est ouvert')

  // Then sans volet, le même Échap vide la requête
  const libre = renderTree(findAll(vue.fn({ ...vue.props, selected: null }), 'Workbench')[0])
  libre.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.ok(setters.slice(avant).includes(''), 'sans volet, Échap vide la requête')
})

test('l’onglet Done ouvre la mission close au clavier', () => {
  // Given le curseur sur la première close, une flèche le déplace d'une ligne
  const { vue } = monterDone({ query: 'mis' })
  const poses = []
  const noter = (entry) => poses.push(entry)
  const ouverts = []
  const brut = findAll(vue.fn({ ...vue.props, onSelect: (mission, from) => ouverts.push([mission.key, from]) }), 'Workbench')[0]
  const suivant = renderTree({ ...brut, props: { ...brut.props, cursor: 'mission:MIS-1', onCursor: noter } })
  suivant.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.deepEqual(poses.map((entry) => entry.id), ['mission:MIS-2'], 'la flèche descend d’une ligne')

  // When Entrée tombe sur la ligne surlignée
  const entree = renderTree({ ...brut, props: { ...brut.props, cursor: 'mission:MIS-1' } })
  entree.props.onKeyDown({ key: 'Enter', preventDefault() {} })

  // Then la mission close s'ouvre, comme en Missions
  assert.deepEqual(ouverts, [['MIS-1', 'row']], 'Entrée ouvre la mission close')
})

test('la signature du lot trie les clés des lignes rendues', () => {
  // Given trois closes dont une épinglée : l'ordre d'affichage change, la
  // signature non — c'est elle qui arme le geste, pas l'ordre des lignes.
  const missions = [{ ...BATCH_DONE[2], pinned: true }, BATCH_DONE[0], BATCH_DONE[1]]
  const { vue } = monterDone({ missions })
  const bouton = findAll(vue.fn({ ...vue.props }), 'ArchiveBatchButton')[0]
  assert.ok(bouton, 'le lot est monté dans la barre')
  assert.deepEqual(bouton.props.keys.slice().sort(), ['MIS-1', 'MIS-2', 'MIS-3'])
  assert.equal(bouton.props.signature, 'MIS-1\nMIS-2\nMIS-3', 'la signature est triée')

  // Then une requête resserre les clés, et la signature suit les lignes rendues.
  const serre = findAll(vue.fn({ ...vue.props, query: 'alpha' }), 'ArchiveBatchButton')[0]
  assert.deepEqual(serre.props.keys.slice().sort(), ['MIS-1', 'MIS-2'])
  assert.equal(serre.props.signature, 'MIS-1\nMIS-2')
})

test('les erreurs du bandeau ont une clé unique par ligne', () => {
  assert.ok(SOURCE.includes('key: `${error.project}-${index}`'))
})

test('le thème Naruto rend le bandeau et les images embarquées', () => {
  const { api, ctx, registered } = charger({ getItem: () => 'manga', setItem: () => {} })
  api.apply(ctx)
  const tree = registered.main({})
  const flat = JSON.stringify(tree)
  assert.match(flat, /"data-theme":"manga"/)
  assert.match(flat, /missions-hero/)
  assert.match(flat, /missions-hero-frame/)
  assert.match(flat, /data:image\/webp;base64,/)
  assert.match(SOURCE, /Naruto theme/)
  assert.match(flat, /DashboardView/)
  assert.doesNotMatch(flat, /DashboardQueue/)
  assert.doesNotMatch(SOURCE, /missions-drawer--empty \{ display: none; \}/)
  assert.match(SOURCE, /\[data-skin="paper"\] \.missions-card\[data-interactive="true"\]:hover \{[^}]*background: color-mix/)
  assert.doesNotMatch(SOURCE, /\[data-skin="paper"\] \.missions-card\[data-interactive="true"\]:hover \{[^}]*translateY/)
})

test('le compteur de l’onglet porte l’anneau de la peau papier, pas une pastille pâle', () => {
  const ring = regle('.missions-panel[data-skin="paper"] .missions-tab-count')
  // Le trait, la taille et le chiffre sont ceux de l'anneau cerclé de la peau.
  assert.match(ring, /display: grid/)
  assert.match(ring, /width: 24px/)
  assert.match(ring, /height: 24px/)
  assert.match(ring, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(ring, /border-radius: 50%/)
  assert.match(ring, /font: 700 11px\/1 var\(--skin-mono\)/)
  // Un compteur d'onglet n'a pas d'état : l'accent du panneau remplace la
  // teinte que les groupes portaient autrefois.
  assert.match(ring, /background: var\(--skin-accent\)/)
  // La pastille du thème par défaut ne bouge pas.
  assert.match(regle('.missions-tab-count'), /border-radius: 9px/)
  // En thème sombre, le chiffre reste en encre sombre sur l'orange, comme la
  // marque du titre : c'est le bloc, pas seulement l'entrée de la liste, qui
  // doit porter la couleur.
  for (const prefix of [':root[data-ds-dark-theme]', 'body[data-ds-dark-theme]']) {
    const at = SOURCE.indexOf(`${prefix} .missions-panel[data-skin="paper"] .missions-tab-count,`)
    assert.ok(at >= 0, `sélecteur sombre manquant : ${prefix}`)
    assert.match(SOURCE.slice(at, SOURCE.indexOf('}', at)), /color: var\(--skin-accent-ink\)/)
  }
})

test('le thème Naruto finit le formulaire de branche et le menu des filtres', () => {
  const manga = (name) => regle(`.missions-panel[data-skin="paper"] ${name}`)

  // Le formulaire du volet suivait le thème par défaut : champs blancs, bordure
  // grise. Il prend le cadre encre, le fond page-2 et l'ombre papier.
  for (const field of ['.missions-declare-input', '.missions-declare-save']) {
    assert.match(manga(field), /border: 1\.5px solid var\(--skin-ink\)/)
    assert.match(manga(field), /background: var\(--skin-page-2\)/)
    assert.match(manga(field), /box-shadow: [12]px [12]px 0 var\(--skin-shadow\)/)
  }
  assert.match(manga('.missions-declare'), /border-top: 1\.5px solid var\(--skin-ink\)/)
  // Le menu des filtres garde la teinte du thème ; les accents d'état, eux,
  // ont quitté le bundle avec `StatusFilter`.
  assert.match(manga('.missions-status-option:hover'), /background: color-mix\(in srgb, var\(--skin-ink\) 8%, transparent\)/)
  // Le vide des cartes a quitté le bundle : ni bandeau pointillé, ni état vide
  // héros, les deux seules classes `missions-empty*` du chemin cartes.
  assert.doesNotMatch(SOURCE, /missions-empty/)
  // L'aide d'erreur repasse au corail clair en thème sombre : le corail profond
  // du thème clair tomberait à 2,6:1 sur le fond sombre.
  const darkError = SOURCE.slice(SOURCE.indexOf(':root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-declare-note--error,'))
  assert.match(darkError.slice(0, darkError.indexOf('}')), /color: var\(--skin-danger\)/)
})

/** Une ligne complète, telle que `missions/api/list` la renvoie. */
const MISSION = {
  key: 'MIS-42', project: 'missions', projectName: 'Missions', title: 'Reload onglet mission',
  type: 'feat', state: 'in-progress', priority: 'high', epic: null, points: null,
  updated: '2026-11-11T10:00:00Z', folder: '/w/missions/MIS-42', branch: 'fix/mis-42', base: 'main',
  tracker: 'github',
}

test('chaque carte porte un repère de priorité qui se lit sans la couleur', () => {
  // Cinq cartes, un niveau chacune, plus l'absence : le repère doit exister
  // partout, et le niveau doit se lire dans la forme (barres allumées), pas
  // seulement dans la couleur.
  const priorities = ['urgent', 'high', 'normal', 'low', null]
  const missions = priorities.map((priority, index) => ({
    ...MISSION, key: `MIS-6${index}`, priority, updatedAt: MISSION.updated,
  }))
  const view = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)

  const list = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(list, 'le panneau doit rendre MissionsView')
  const tree = renderTree({ ...list, props: list.props })
  const marks = findAll(tree, 'span').filter((node) => node.props.className === 'missions-prio')

  assert.equal(marks.length, 5)
  assert.deepEqual(marks.map((mark) => mark.props['data-priority']), ['urgent', 'high', 'normal', 'low', 'none'])
  assert.deepEqual(marks.map((mark) => mark.props['aria-label']), [
    'Priority: Urgent', 'Priority: High', 'Priority: Normal', 'Priority: Low', 'No priority',
  ])

  // Le nombre de barres allumées porte le niveau : 3 pour high, 2 pour normal,
  // 1 pour low ; urgent et l'absence n'ont pas de barres.
  const lit = (mark) => findAll(mark, 'rect').filter((rect) => rect.props.className === 'prio-bar').length
  assert.deepEqual(marks.map(lit), [0, 3, 2, 1, 0])
  // Urgent : un carré et un point d'exclamation.
  assert.equal(findAll(marks[0], 'rect').filter((rect) => rect.props.className === 'prio-chip').length, 1)
  assert.equal(findAll(marks[0], 'rect').filter((rect) => rect.props.className === 'prio-mark').length, 2)
  // Sans priorité : un carré pointillé, jamais un vide.
  assert.equal(findAll(marks[4], 'rect').filter((rect) => rect.props.className === 'prio-none').length, 1)

  // Chaque repère est annoncé : rôle, nom accessible et infobulle.
  assert.deepEqual(marks.map((mark) => mark.props.role), ['img', 'img', 'img', 'img', 'img'])
  assert.deepEqual(marks.map((mark) => mark.props.title), marks.map((mark) => mark.props['aria-label']))

  // Les barres éteintes restent des barres (elles gardent leur classe) et la
  // hauteur croît de gauche à droite : le niveau se lit même sans couleur.
  const bars = (mark) => findAll(mark, 'rect').filter((rect) => String(rect.props.className).startsWith('prio-bar'))
  assert.deepEqual(bars(marks[3]).map((rect) => rect.props.className), [
    'prio-bar', 'prio-bar prio-bar--off', 'prio-bar prio-bar--off',
  ])
  assert.deepEqual(bars(marks[1]).map((rect) => rect.props.height), [4.5, 7.5, 10.5])

  // Le CSS porte le rendu : éteintes discrètes, pointillé lisible, orange de
  // manga contrasté en thème sombre, et aucun voile sur l'absence.
  assert.match(SOURCE, /\.missions-prio \.prio-bar--off \{ opacity: \.22; \}/)
  assert.ok(SOURCE.includes('.prio-none { fill: none; stroke: currentColor; stroke-width: 1.25; stroke-dasharray: 2.4 2; }'))
  assert.ok(SOURCE.includes('body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-prio[data-priority="high"] { color: var(--skin-accent); }'))
  assert.ok(!SOURCE.includes('.missions-prio[data-priority="none"] { opacity: .55; }'))
  // Le remplissage est la seule chose qui rend les barres visibles : sans lui
  // elles prennent le noir par défaut et disparaissent en thème sombre.
  assert.ok(SOURCE.includes('.missions-prio .prio-bar, .missions-prio .prio-mark { fill: currentColor; }'))
})

test('une carte statique n’est pas un bouton, une carte active l’est', () => {
  const { tree } = renderDigest()
  const widgets = findAll(tree, 'article').filter((node) => /missions-card--widget/.test(node.props.className ?? ''))
  assert.equal(widgets.length, 6, 'les six widgets sont des cartes')
  for (const carte of widgets) {
    assert.equal(carte.props.role, undefined, 'pas de rôle de bouton')
    assert.equal(carte.props.tabIndex, undefined, 'pas dans l’ordre de tabulation')
    assert.equal(carte.props['data-interactive'], undefined, 'aucune affordance de contrôle')
    assert.equal(carte.props.onClick, undefined, 'aucun clic')
  }
})

test('la carte d’un workflow est un bouton natif, actif et pressé', () => {
  const { rendered, setters } = montrerWorkflows([workflowEntry(), statutsEntry()])
  const cartes = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(cartes.length, 2)
  assert.equal(cartes[0].type, 'button')
  assert.equal(cartes[0].props['data-interactive'], 'true')
  assert.equal(cartes[0].props.role, undefined, 'le bouton natif porte déjà le rôle')
  assert.equal(cartes[0].props.tabIndex, undefined, 'le bouton natif est déjà dans l’ordre')
  assert.equal(cartes[0].props['aria-pressed'], true, 'la carte choisie est pressée')
  assert.equal(cartes[1].props['aria-pressed'], false)
  // Le contrat de la carte active survit sur le pick : le clic choisit l'étape.
  cartes[1].props.onClick()
  assert.ok(setters.includes('statuts'), 'le clic du pick change l’étape choisie')
})

test('les deux listes qui gardent une carte passent par la même coque', () => {
  // Une seule coque est construite : la classe du cadre n'apparaît qu'au
  // montage de `Card`, et deux sites l'appellent — la liste des missions n'est
  // plus un article, elle est un arbre.
  assert.equal((SOURCE.match(/className: \['missions-card', `missions-card--\$\{variant\}`/g) ?? []).length, 1)
  assert.equal((SOURCE.match(/h\(Card, \{/g) ?? []).length, 3, 'le dashboard et les deux types de la liste Workflows passent par Card')

  // Dashboard : les six widgets, sans interaction.
  const { tree: dashboard } = renderDigest()
  const widgets = findAll(dashboard, 'article').filter((node) => /missions-card--widget/.test(node.props.className ?? ''))
  assert.equal(widgets.length, 6, 'les six widgets passent par Card')

  // Workflows : les deux cartes de choix, boutons natifs.
  const { rendered } = montrerWorkflows([workflowEntry(), statutsEntry()])
  const picks = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(picks.length, 2, 'les cartes de workflow passent par Card')

  // Les deux variantes partagent le cadre et ne peignent que leur géométrie.
  for (const carte of [...widgets, ...picks]) {
    assert.match(carte.props.className, /^missions-card missions-card--(widget|pick)( |$)/)
  }
})

test('les panneaux statiques ne sont pas des cartes', () => {
  // Workflows : le dock et ses panneaux sont des surfaces de lecture, pas des
  // cartes — ils gardent leur propre cadre et ne portent aucune classe de carte.
  const { rendered } = montrerWorkflows([workflowEntry(), statutsEntry()])
  const panels = findAll(rendered, 'div').filter((node) => /^(wf-panel|wf-card|wf-panel-head)( |$)/.test(node.props.className ?? ''))
  assert.ok(panels.length > 0, 'les panneaux Workflows sont rendus')
  for (const panel of panels) assert.doesNotMatch(panel.props.className, /missions-card/)

  // Repositories : une ligne reste une ligne, jamais une carte.
  const scan = montrerRepositories(scanReady(REPO_SCAN))
  const rows = findAll(scan.inner, 'li').filter((li) => /missions-repo-rowitem/.test(li.props.className ?? ''))
  assert.ok(rows.length > 0, 'les lignes Repositories sont rendues')
  for (const row of rows) assert.doesNotMatch(row.props.className, /missions-card/)

  // Usage : le rapport se lit en listes, aucune carte n'y entre.
  const { inner } = monterUsage()
  const porteurs = (node, found = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return found
    if (Array.isArray(node)) {
      for (const child of node) porteurs(child, found)
      return found
    }
    if (/missions-card/.test(node.props?.className ?? '')) found.push(node)
    porteurs(node.children, found)
    return found
  }
  assert.deepEqual(porteurs(inner), [], 'Usage ne porte aucune carte')
})

test('le cadre de carte est commun, le pick garde sa géométrie et son affordance', () => {
  // Une seule coque : la classe de widget ne peint plus son propre cadre.
  assert.match(SOURCE, /^\.missions-card \{ display: flex/m)
  assert.doesNotMatch(SOURCE, /^\.missions-dash-card \{/m, 'la coque du dashboard a rejoint le cadre commun')
  assert.match(regle('.missions-card--pick'), /width: 100%/)
  // Le survol, le focus et l'état pressé n'existent que sur une carte active.
  assert.match(SOURCE, /\.missions-card\[data-interactive="true"\]:hover/)
  assert.match(SOURCE, /\.missions-card\[data-interactive="true"\]:focus-visible/)
  assert.match(SOURCE, /\.missions-card\[data-interactive="true"\]\[aria-pressed="true"\]/)
  assert.doesNotMatch(SOURCE, /\.wf-pick[ ,{]/, 'la carte pick a quitté sa coque locale')
})

test('la peau papier encadre les deux variantes restantes, sans coin replié', () => {
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-card \{/)
  // Plus de variante mission : le coin replié a quitté la peau papier.
  assert.doesNotMatch(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-card--mission/)
  assert.doesNotMatch(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-card::after/)
})

test('la sélection d’une carte pick se peint aussi en peau papier', () => {
  // Le cadre papier pose sa bordure et son ombre sur toute carte, et il est
  // écrit après la règle générique de l'état pressé (à spécificité égale) :
  // sans règle papier propre, la sélection du pick disparaît (CA4).
  const cadre = SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-card {')
  const pressee = SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-card[data-interactive="true"][aria-pressed="true"] {')
  assert.ok(cadre >= 0, 'la peau papier peint ses cartes')
  assert.ok(pressee > cadre, 'la règle pressée vient après le cadre papier')
  const reglePressee = regle('.missions-panel[data-skin="paper"] .missions-card[data-interactive="true"][aria-pressed="true"]')
  assert.match(reglePressee, /border-color: var\(--skin-accent-strong\)/)
  assert.match(reglePressee, /background: color-mix\(in srgb, var\(--skin-accent\) 22%, var\(--skin-page-2\)\)/)
  assert.match(reglePressee, /box-shadow: 3px 3px 0 var\(--skin-accent-strong\)/)
  // La règle générique (0,3,0) perd contre le cadre papier (0,3,0) qui la suit :
  // la règle papier doit donc porter une spécificité plus forte — une classe
  // et trois attributs (0,5,0) — et non recopier la coque telle quelle.
  const generique = SOURCE.indexOf('.missions-card[data-interactive="true"][aria-pressed="true"] {')
  assert.ok(generique >= 0 && generique < pressee, 'la règle générique reste en amont')
})

test('le montage lit l’ouvert et les deux comptes ; Done et le résumé paient leur lecture, le bouton et le tick forcent', () => {
  // Le panneau est remonté à chaque changement de vue : forcer au montage
  // paierait tout le trajet tracker à chaque retour sur Missions. Le cache
  // serveur de 60 s est lu ; le bouton Refresh et le tick de 60 s forcent.
  assert.match(SOURCE, /const load = React\.useCallback\(\(\{ silent = false, refresh = false \} = \{\}\) => \{/)
  assert.match(SOURCE, /const loadDone = React\.useCallback\(\(\{ silent = false, refresh = false \} = \{\}\) => \{/)
  assert.match(SOURCE, /const loadDoneCount = React\.useCallback\(\(\) => \{/)
  assert.match(SOURCE, /const loadSummary = React\.useCallback\(\(\{ refresh = false \} = \{\}\) => \{/)
  assert.match(SOURCE, /const url = refresh \? `\$\{LIST_URL\}\?refresh=1` : LIST_URL/)
  assert.match(SOURCE, /const url = `\$\{LIST_URL\}\?done=1\$\{refresh \? '&refresh=1' : ''\}`/)
  assert.match(SOURCE, /const url = refresh \? `\$\{REPOSITORIES_SUMMARY_URL\}\?refresh=1` : REPOSITORIES_SUMMARY_URL/)
  // Le montage appelle load(), le compte de Done, celui des dépôts et celui
  // des tâches, sans option ; les lignes closes et le résumé attendent
  // l'ouverture de leur onglet, et le compte des dépôts se relit au tick quel
  // que soit l'onglet.
  assert.match(SOURCE, /React\.useEffect\(\(\) => \{\n\s+load\(\)\n\s+loadDoneCount\(\)\n\s+loadRepositoryCount\(\)\n\s+loadTaskCount\(\)\n\s+\}, \[load, loadDoneCount, loadRepositoryCount, loadTaskCount\]\)/)
  assert.match(SOURCE, /if \(tab !== 'done'\) return undefined\n\s+loadDone\(\)/)
  assert.match(SOURCE, /if \(tab !== 'dashboard'\) return undefined\n\s+loadSummary\(\)\n\s+return undefined\n\s+\}, \[tab, loadSummary\]\)/)
  // Le tick suit le périmètre de la vue ouverte : le Dashboard relit son
  // résumé, Done relit le clos, les vues tracker lisent l'ouvert, et Settings
  // n'en relit aucune.
  assert.match(SOURCE, /if \(tab === 'dashboard'\) loadSummary\(\)\n\s+else if \(tab === 'done'\) loadDone\(\{ silent: true, refresh: true \}\)\n\s+else if \(trackerTab\) load\(\{ silent: true, refresh: true \}\)/)
  assert.match(SOURCE, /loadRepositoryCount\(\)\n\s+\}, REFRESH_MS\)/)
  assert.match(SOURCE, /doneTab \? loadDone\(\{ refresh: true \}\) : load\(\{ refresh: true \}\)/)
  // Deux lectures savent forcer — la liste ouverte et le résumé du Dashboard ;
  // aucune ne part sans que la fonction ait reçu `refresh`.
  assert.equal((SOURCE.match(/\?refresh=1/g) ?? []).length, 2)
})

test('un refresh garde la vue montée : le châssis et le loader, jamais un écran vide', () => {
  // L'état de départ reproduit un clic sur Refresh : des missions déjà là et un
  // chargement en cours. La liste survit — la barre d'outils avec elle — et le
  // corps porte le loader.
  const view = { loading: true, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)

  const panel = registered.main({})
  const list = findAll(panel, 'MissionsView')[0]
  assert.ok(list, 'MissionsView reste rendu pendant la lecture')
  assert.equal(list.props.loading, true)
  assert.equal(findAll(panel, 'PanelLoader').length, 0, 'le panneau ne remplace plus la vue par un loader')

  const tree = renderTree({ ...list, props: { ...list.props } })
  // Le corps porte le loader, la barre d'outils reste au-dessus : la recherche
  // et la commande ne disparaissent pas sous la main.
  const loader = findAll(tree, 'div').filter((node) => node.props.className === 'missions-loader')
  assert.equal(loader.length, 1)
  assert.equal(loader[0].props.role, 'status')
  const toolbar = findAll(tree, 'div').filter((node) => node.props.className === 'missions-toolbar')
  assert.equal(toolbar.length, 1)
  // Le champ n'est plus dans la barre : il est la première ligne de l'arbre,
  // qui garde sa place pendant la lecture.
  assert.equal(findAll(toolbar[0], 'input').length, 0)
  const champ = findAll(tree, 'input').find((node) => node.props.className === 'missions-wb-input')
  assert.ok(champ, 'le champ de l’arbre reste rendu pendant la lecture')
  assert.equal(
    findAll(tree, 'div').filter((node) => node.props.className === 'missions-loader').length,
    1,
    'le corps porte le loader, le champ reste',
  )

  // Le bouton-icône est là, désactivé et annoncé occupé, mais sans texte : le
  // nom accessible porte tout le libellé.
  const button = findAll(toolbar[0], 'button').find((node) => node.props.className === 'missions-icon-btn')
  assert.ok(button, 'le bouton-icône vit dans la barre d’outils')
  assert.equal(button.props['aria-label'], 'Refresh')
  assert.equal(button.props['data-tip'], 'Refresh')
  assert.equal(button.props.title, undefined, 'plus de title natif')
  assert.equal(button.props.disabled, true)
  assert.equal(button.props['aria-busy'], 'true')
  assert.equal(textOf(button), '', 'l’icône est son seul contenu')
  assert.equal(findAll(button, 'svg')[0].props['aria-hidden'], 'true')
})

test('le montage initial ouvre sur le dashboard, en chargement, et le polling reste silencieux', () => {
  const { api, ctx, registered } = charger()
  api.apply(ctx)
  const flat = JSON.stringify(registered.main({}))
  // Sans session, le panneau atterrit sur le dashboard : c'est lui qui porte le
  // chargement, pas le loader de la liste.
  assert.match(flat, /"type":"DashboardView"/)
  assert.match(flat, /"loading":true/)
  assert.doesNotMatch(flat, /"type":"PanelLoader"/)
  // Seul un chargement non silencieux lève l'état de chargement : le timer de
  // 60 s recharge sans vider la liste ni afficher le loader.
  assert.match(SOURCE, /if \(!silent\) setView/)
  assert.match(SOURCE, /load\(\{ silent: true, refresh: true \}\)/)
  assert.doesNotMatch(SOURCE, /missions-btn-spinner/)
})

test('le loader et le bouton de la liste ne débordent pas sur le Dashboard', () => {
  // Un refresh lancé depuis Missions ne doit pas remplacer le Dashboard par le
  // loader si l'on change d'onglet pendant la requête : le Dashboard est hors
  // périmètre, garde ses lignes et ne porte aucune commande de la liste.
  const view = { loading: true, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'dashboard'])
  api.apply(ctx)

  const panel = registered.main({})
  assert.equal(findAll(panel, 'MissionsView').length, 0)
  const dashboard = findAll(panel, 'DashboardView')[0]
  assert.ok(dashboard)
  const tree = renderTree({ ...dashboard, props: { ...dashboard.props } })
  assert.equal(findAll(tree, 'PanelLoader').length, 0)
  assert.doesNotMatch(JSON.stringify(panel), /"title":"Refresh"/)
})

test('aucune commande ne reste dans l’en-tête : le sélecteur de thème est seul', () => {
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions'])
  api.apply(ctx)
  const panel = registered.main({})

  const actions = findAll(panel, 'div').filter((node) => node.props.className === 'missions-actions')
  assert.equal(actions.length, 1)
  assert.equal(findAll(actions[0], 'button').length, 0, 'plus aucun bouton dans .missions-actions')
  assert.equal(findAll(actions[0], 'ThemeSelect').length, 1, 'le sélecteur de thème reste, seul')
  assert.doesNotMatch(JSON.stringify(actions[0]), /"aria-label":"Refresh"/)
})

test('la liste commande son rafraîchissement, en icône accessible', () => {
  const view = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)

  const list = findAll(registered.main({}), 'MissionsView')[0]
  const tree = renderTree({ ...list, props: { ...list.props } })
  const toolbar = findAll(tree, 'div').filter((node) => node.props.className === 'missions-toolbar')
  const button = findAll(toolbar[0], 'button').find((node) => node.props.className === 'missions-icon-btn')

  assert.ok(button)
  assert.equal(button.props['aria-label'], 'Refresh')
  assert.equal(button.props['data-tip'], 'Refresh')
  assert.equal(textOf(button), '')
  assert.equal(findAll(button, 'svg').length, 1)
  assert.equal(findAll(button, 'svg')[0].props['aria-hidden'], 'true')
  assert.equal(button.props.disabled, false)
  // Le clic est câblé sur la lecture forcée, pas sur un simple re-rendu.
  assert.match(String(button.props.onClick), /refresh: true/)
})

test('l’icône de rafraîchissement suit le thème, comme le loader', () => {
  const view = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const icon = (theme) => {
    const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'missions'])
    api.apply(ctx)
    const list = findAll(registered.main({}), 'MissionsView')[0]
    const tree = renderTree({ ...list, props: { ...list.props, theme, onNew: null } })
    return findAll(tree, 'svg').filter((node) => String(node.props.className ?? '').startsWith('missions-icon-'))
  }

  const arrow = icon('default')
  assert.equal(arrow.length, 1)
  assert.equal(arrow[0].props.className, 'missions-icon-arrow')
  assert.equal(arrow[0].props['aria-hidden'], 'true')

  const shuriken = icon('manga')
  assert.equal(shuriken.length, 1)
  assert.equal(shuriken[0].props.className, 'missions-icon-shuriken')
  assert.equal(shuriken[0].props['aria-hidden'], 'true')
})

/** Les sommets d'un tracé SVG, dans l'ordre du document. */
function sommets(d) {
  const nombres = String(d).match(/-?\d+(?:\.\d+)?/g).map(Number)
  const points = []
  for (let i = 0; i < nombres.length; i += 2) points.push({ x: nombres[i], y: nombres[i + 1] })
  return points
}

/** La boîte d'un tracé : sa largeur, sa hauteur et le centre de ses deux extrêmes. */
function boite(d) {
  const points = sommets(d)
  const xs = points.map((point) => point.x)
  const ys = points.map((point) => point.y)
  const [x1, x2] = [Math.min(...xs), Math.max(...xs)]
  const [y1, y2] = [Math.min(...ys), Math.max(...ys)]
  return { largeur: x2 - x1, hauteur: y2 - y1, centreX: (x1 + x2) / 2, centreY: (y1 + y2) / 2 }
}

test('le bouton de création tamponne un sceau au plus en manga et garde le plus nu en default', () => {
  // Given : la vue Missions montée, le geste de création branché.
  const view = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)
  const vue = findAll(registered.main({}), 'MissionsView')[0]
  const bouton = (theme) => {
    const tree = renderTree({ ...vue, props: { ...vue.props, onNew: () => {}, theme } })
    const node = findAll(tree, 'button').find((entry) => entry.props['aria-label'] === 'Create a mission')
    assert.ok(node, 'le bouton de création est monté')
    return node
  }

  // When : chaque thème rend son bouton.
  const manga = bouton('manga')
  const defaut = bouton('default')

  // Then : le manga porte un sceau de papier, une tache d'accent et deux traits.
  const sceau = findAll(manga, 'svg')
  assert.equal(sceau.length, 1, 'un seul svg par bouton')
  assert.equal(sceau[0].props.className, 'missions-icon-seal')
  assert.equal(sceau[0].props.viewBox, '0 0 24 24')
  assert.equal(sceau[0].props.width, 15)
  assert.equal(sceau[0].props.height, 15)
  assert.equal(sceau[0].props['aria-hidden'], 'true')
  assert.equal(findAll(sceau[0], 'rect').length, 0, 'aucun rect : le sceau n’est pas un rouleau')

  const dessins = findAll(sceau[0], 'path')
  assert.equal(dessins.length, 4, 'le papier, la tache et les deux traits du plus')
  const [papier, tache] = dessins
  assert.ok(sommets(papier.props.d).length >= 20, 'le papier est un chemin d’au moins 20 sommets')
  assert.equal(papier.props.fill, 'var(--skin-page-3)', 'le papier de la peau')
  assert.equal(papier.props.stroke, 'currentColor', 'le contour prend l’encre du bouton')
  assert.equal(papier.props.strokeWidth, 1.4)
  assert.equal(tache.props.fill, 'var(--skin-accent-strong)', 'la tache prend l’accent de la peau')
  const teintes = dessins.flatMap((node) => [node.props.fill, node.props.stroke]).filter(Boolean)
  assert.ok(
    teintes.every((teinte) => teinte === 'currentColor' || /^var\(--skin-[a-z0-9-]+\)$/.test(teinte)),
    'aucune couleur en dur',
  )

  // Then : les deux traits du plus sont peints en dernier, longs, épais et centrés.
  const traits = dessins.slice(2)
  assert.deepEqual(traits.map((node) => node.props.fill), ['currentColor', 'currentColor'], 'aucun autre nœud ne recouvre les traits')
  const boites = traits.map((node) => boite(node.props.d))
  assert.equal(boites.filter((box) => box.hauteur > box.largeur).length, 1, 'un trait vertical')
  assert.equal(boites.filter((box) => box.largeur > box.hauteur).length, 1, 'un trait horizontal')
  for (const box of boites) {
    assert.ok(Math.max(box.largeur, box.hauteur) >= 11, 'le trait mesure au moins 11 unités de long')
    assert.ok(Math.min(box.largeur, box.hauteur) >= 2.4, 'le trait mesure au moins 2,4 unités d’épaisseur')
    assert.ok(Math.abs(box.centreX - 12) <= 0.5, 'le trait est centré sur l’abscisse du milieu')
    assert.ok(Math.abs(box.centreY - 12) <= 0.5, 'le trait est centré sur l’ordonnée du milieu')
  }
  assert.doesNotMatch(SOURCE, /missions-icon-scroll|missions-scroll-body/, 'aucun reste du parchemin')

  const plusSimple = findAll(defaut, 'svg')
  assert.equal(plusSimple.length, 1, 'un seul svg par bouton')
  assert.equal(String(plusSimple[0].props.className ?? '').startsWith('missions-icon-'), false, 'aucune classe d’icône animée')
  assert.equal(plusSimple[0].props.viewBox, '0 0 24 24')
  assert.equal(plusSimple[0].props.strokeWidth, 2)
  assert.deepEqual(findAll(plusSimple[0], 'path').map((node) => node.props.d), ['M12 5v14', 'M5 12h14'])
})

test('le sceau se tamponne des deux côtés, sauf en mouvement réduit', () => {
  // Given : le bundle que le panneau sert et les tests lisent.
  // When : on lit la règle du sceau, son animation et sa variante de mouvement.
  const css = regle('.missions-icon-seal')
  const animation = /animation: ([\w-]+) (\d+(?:\.\d+)?)s [\w-]+ infinite;/.exec(css)
  const frames = SOURCE.slice(
    SOURCE.indexOf('@keyframes missions-seal-stamp'),
    SOURCE.indexOf('@media (prefers-reduced-motion: reduce) { .missions-icon-seal'),
  )

  // Then : la boucle est nommée, déclarée, de 6 s, et tamponne des deux côtés sans tourner.
  assert.ok(animation, 'le sceau déclare son animation')
  assert.equal(animation[1], 'missions-seal-stamp')
  assert.equal(Number(animation[2]), 6, 'la boucle dure 6 s')
  assert.match(SOURCE, /@keyframes missions-seal-stamp \{/, 'le keyframes nommé est déclaré')
  assert.match(frames, /scale\(1\.32\) rotate\(-10deg\)/, 'le premier tampon part à gauche')
  assert.match(frames, /scale\(1\.32\) rotate\(10deg\)/, 'le second tampon part à droite')
  assert.match(frames, /scale\(\.95\) rotate\(0deg\)/, 'chaque tampon s’écrase de 5 %')
  const echelles = [...frames.matchAll(/scale\(([\d.]+)\)/g)].map((match) => Number(match[1]))
  assert.equal(Math.round((Math.max(...echelles) - 1) * 100), 32, 'l’amplitude est de 32 %')
  assert.doesNotMatch(frames, /rotate\(360deg\)/, 'le sceau ne tourne pas en continu')
  // Aucun palier : les deux tampons s'enchaînent sans temps mort (retour du
  // demandeur du 14/11/2026), et la boucle se referme sans saut.
  const images = [...frames.matchAll(/([\d.]+)%(?:\s*,\s*([\d.]+)%)?\s*\{([^}]*)\}/g)]
    .map((match) => ({ pourcentages: [match[1], match[2]].filter(Boolean), transform: match[3].trim() }))
  assert.ok(images.length >= 7, 'la boucle est décrite par ses images clés')
  assert.ok(images.every((image) => image.pourcentages.length === 1), 'aucun palier : une image clé par instant')
  for (let i = 1; i < images.length; i += 1) {
    assert.notEqual(images[i].transform, images[i - 1].transform, 'le sceau ne s’arrête pas entre deux images clés')
  }
  assert.equal(images.at(-1).transform, images[0].transform, 'la boucle se referme sans saut')
  assert.match(css, /overflow: visible/, 'le sceau levé n’est pas rogné')
  assert.match(css, /transform-box: view-box/)
  assert.match(css, /transform-origin: center/)
  assert.match(
    SOURCE,
    /@media \(prefers-reduced-motion: reduce\) \{ \.missions-icon-seal \{ animation: none; \} \}/,
    'le mouvement réduit coupe l’animation',
  )
})

const PANEL_ERROR = { project: 'panel', message: 'tracker unreachable' }

test('le bandeau d’erreurs suit la lecture, pas l’onglet', () => {
  // Dashboard et Missions lisent le même tracker : le bandeau les couvre tous
  // les deux. Workflows lit ses propres fichiers : il n'en porte pas.
  const view = { loading: false, missions: [], errors: [PANEL_ERROR], workspaceId: 'w', workspaceRoot: '/w' }
  const mount = (tab) => {
    const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, tab])
    api.apply(ctx)
    return registered.main({})
  }

  for (const tab of ['dashboard', 'missions']) {
    const panel = mount(tab)
    const banner = findAll(panel, 'div').filter((node) => node.props.className === 'missions-errors')
    assert.equal(banner.length, 1, `bandeau attendu sur ${tab}`)
    assert.equal(banner[0].props.role, 'alert')
    assert.match(textOf(banner[0]), /tracker unreachable/)
    // Le rétablissement vit dans le bandeau, qui porte le seul Retry.
    const retry = findAll(banner[0], 'button')
    assert.equal(retry.length, 1)
    assert.equal(textOf(retry[0]), 'Retry')
    assert.match(String(retry[0].props.onClick), /refresh: true/)
  }

  // Settings lit ce que sa section lit : Workflows n'a pas de bandeau tracker,
  // et la section Usage non plus.
  const workflows = monter([EMPTY_BAR, view], memorySession({ 'missions.tab': 'workflows' }))
  assert.equal(findAll(workflows, 'div').filter((node) => node.props.className === 'missions-errors').length, 0)
  assert.doesNotMatch(JSON.stringify(workflows), /missions-errors/)
  assert.doesNotMatch(JSON.stringify(workflows), /"title":"Refresh"/)
})

test('une lecture en échec ne se déguise pas en file vide', () => {
  const view = { loading: false, missions: [], errors: [PANEL_ERROR], workspaceId: 'w', workspaceRoot: '/w' }

  // Dashboard : le message d'accueil serait un mensonge, le digest se tait et
  // le bandeau du panneau dit ce qui a échoué.
  const dash = (() => {
    const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'dashboard'])
    api.apply(ctx)
    const node = findAll(registered.main({}), 'DashboardView')[0]
    return renderTree({ ...node, props: { ...node.props } })
  })()
  assert.doesNotMatch(textOf(dash), /No mission is assigned to you yet\./)
  assert.equal(findAll(dash, 'PanelLoader').length, 0)

  // Missions : la barre reste, le corps se tait (le bandeau parle) et l'icône
  // est retirée — ce serait une seconde commande pour le même geste.
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)
  const node = findAll(registered.main({}), 'MissionsView')[0]
  const tree = renderTree({ ...node, props: { ...node.props } })
  assert.doesNotMatch(textOf(tree), /No open missions assigned to you\./)
  // Le rafraîchissement disparaît : il n'a rien à relire. La création, elle,
  // reste offerte — un listage en échec ne ferme pas le formulaire.
  assert.equal(findAll(tree, 'button').some((button) => button.props['aria-label'] === 'Refresh'), false)
  assert.equal(findAll(tree, 'button').some((button) => button.props['aria-label'] === 'Create a mission'), true)
})

test('l’icône de rafraîchissement est servie par les deux thèmes', () => {
  const base = regle('.missions-icon-btn')
  assert.match(base, /width: 32px/)
  assert.match(base, /height: 32px/)
  assert.match(regle('.missions-icon-btn:focus-visible'), /outline:/)

  // Naruto : la même commande, au trait d'encre et à l'ombre portée.
  const manga = regle('.missions-panel[data-skin="paper"] .missions-icon-btn')
  assert.match(manga, /1\.5px solid var\(--skin-ink\)/)
  assert.match(manga, /var\(--skin-shadow\)/)
  // Les deux ancrages du thème sombre sont couverts.
  assert.match(SOURCE, /:root\[data-ds-dark-theme\] \.missions-panel\[data-skin="paper"\] \.missions-icon-btn/)
  assert.match(SOURCE, /body\[data-ds-dark-theme\] \.missions-panel\[data-skin="paper"\] \.missions-icon-btn/)
  // Comme le spinner, l'animation du shuriken s'éteint si l'on demande moins de mouvement.
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{ \.missions-icon-shuriken \{ animation: none; \} \}/)
})

test('la source d’un onglet est déclarée dans TABS, pas recopiée', () => {
  // L'ajout d'un onglet (MIS-116) ne doit pas obliger à réécrire les conditions.
  assert.match(SOURCE, /\{ id: 'dashboard', label: 'Dashboard', source: 'tracker' \},/)
  assert.match(SOURCE, /\{ id: 'missions', label: 'Missions', source: 'tracker', badge: 'missions' \},/)
  // Done porte le compte des closes déclarées : son badge est nommé, lui aussi.
  assert.match(SOURCE, /\{ id: 'done', label: 'Done', source: 'tracker', badge: 'done' \},/)
  // Tasks ne lit pas le tracker et ne porte aucun compte.
  assert.match(SOURCE, /\{ id: 'tasks', label: 'Tasks', source: 'host', badge: 'tasks' \},/)
  // Repositories lit l'hôte et porte le compte de la racine : son badge est
  // nommé, pas un booléen, pour que chaque onglet dise quel compte il porte.
  assert.match(SOURCE, /\{ id: 'repositories', label: 'Repositories', source: 'host', badge: 'repositories' \},/)
  // Settings ne déclare pas de périmètre : ses sections portent le leur.
  assert.match(SOURCE, /\{ id: 'settings', label: 'Settings' \},/)
  assert.match(SOURCE, /\{ id: 'usage', label: 'Usage', source: 'host' \},/)
  assert.match(SOURCE, /\{ id: 'workflows', label: 'Workflows', source: 'files' \},/)
  // La barre ne rend plus Usage ni Workflows : TABS n'en garde aucune trace.
  const start = SOURCE.indexOf('const TABS = [')
  const tabs = SOURCE.slice(start, SOURCE.indexOf(']', start))
  assert.equal(tabs.includes("'usage'"), false)
  assert.equal(tabs.includes("'workflows'"), false)
  // Le périmètre de Settings se lit dans sa section, pas dans l'onglet.
  assert.match(SOURCE, /const tabSource = tab === 'settings' \? settingsSection\.source : TABS\.find/)
  assert.match(SOURCE, /const activeErrors = doneTab \? doneView\.errors : errors/)
  assert.match(SOURCE, /const failed = activeErrors\.length > 0/)
  // Le bandeau et le bouton ne se décident plus sur un id d'onglet.
  assert.doesNotMatch(SOURCE, /tab === 'missions' && errors/)
})

/**
 * Le jeu de données du dashboard, à dates fixes : sans elles, un âge dépendrait
 * du jour où la suite tourne.
 */
const DASH_NOW = Date.parse('2026-11-11T12:00:00Z')
const DASH_MISSIONS = [
  { key: 'MIS-1', title: 'reload onglet mission', state: 'in-review', type: 'bug', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-02T12:00:00Z' },
  { key: 'MIS-2', title: 'thème manga', state: 'ready', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-10T12:00:00Z' },
  { key: 'MIS-3', title: 'export CSV du planning', state: 'in-progress', type: 'story', priority: 'urgent', project: 'socle', projectName: 'Socle', updatedAt: '2026-10-31T12:00:00Z', points: 5 },
  { key: 'MIS-4', title: 'densité compacte', state: 'in-progress', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-07T12:00:00Z', points: 3 },
  { key: 'MIS-5', title: 'statut non mappé', state: null, type: 'story', priority: 'high', project: 'socle', projectName: 'Socle', updatedAt: '2026-11-05T12:00:00Z' },
  // Une mission close ne doit ni s'afficher ni compter : le tracker ne devrait
  // pas l'envoyer, mais la section ne dépend pas de cette promesse. Elle reste
  // un bug de priorité haute, pour que les widgets aient à l'exclure.
  { key: 'MIS-6', title: 'mission close', state: 'done', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z' },
  // Un bug et une story prêts pour la prod, plus anciens que les missions en
  // cours : les quatre cartes les laissent dehors, le périmètre les compte
  // encore.
  { key: 'MIS-7', title: 'prête à partir', state: 'ready-for-prod', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T12:00:00Z' },
  { key: 'MIS-8', title: 'livraison urgente', state: 'ready-for-prod', type: 'story', priority: 'urgent', project: 'socle', projectName: 'Socle', updatedAt: '2026-09-01T12:00:00Z' },
  // Deux missions bloquées, les plus anciennes des candidates de leur carte :
  // les quatre lentilles les laissent dehors — un bug par son label, une story
  // par sa dépendance — alors que rien ne les a fermées.
  { key: 'MIS-9', title: 'bug bloqué', state: 'in-review', type: 'bug', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-09-15T12:00:00Z', blocked: true, blockedByLabel: true, blockers: [] },
  { key: 'MIS-10', title: 'story bloquée', state: 'ready', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-09-20T12:00:00Z', blocked: true, blockedByLabel: false, blockers: [{ key: 'MIS-77', title: 'Contrat', state: 'ready', url: null }] },
]

function dashboardView(missions, loading = false) {
  return {
    loading,
    count: missions.filter((mission) => mission.state !== 'done').length,
    missions,
    errors: [],
    workspaceId: 'w',
    workspaceRoot: '/w',
  }
}

/**
 * La liste ouverte avant sa première réponse : rien n'est encore prouvé, donc
 * la pastille de Missions attend son compte comme les deux autres.
 */
function vueSansReponse() {
  return { loading: true, count: null, missions: [], errors: [], workspaceId: null, workspaceRoot: null }
}

/**
 * Les états de la liste ouverte publiés par une lecture : ses setters sont
 * fonctionnels, on les rejoue sur l'état de départ comme React le ferait.
 */
function vuesPubliees(setters, base) {
  return setters
    .filter((next) => typeof next === 'function')
    .map((update) => update(base))
    .filter((next) => next !== null && typeof next === 'object')
}

/**
 * Un `sessionStorage` en mémoire : l'onglet et la barre y écrivent, comme dans
 * la fenêtre, sans toucher au global de Node.
 */
function memorySession(entries = {}) {
  const map = new Map(Object.entries(entries))
  return {
    entries: map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

/** Le panneau monté tel quel, avec sa session et ses états initiaux. */
function monter(initialStates, session) {
  const { api, ctx, registered } = charger(undefined, initialStates, session)
  api.apply(ctx)
  return registered.main({})
}

/**
 * Les seize hooks de `WorkflowsView`, dans l'ordre de leur déclaration : le
 * harnais compte les `useState` par index, donc un état de test se construit
 * par nom — jamais par position, sinon un hook ajouté déplace tout le reste.
 */
const WORKFLOW_HOOKS = [
  'view', 'step', 'draft', 'chosen', 'status', 'saving', 'arc', 'version',
  'baseline', 'selectedArc', 'tab', 'creating', 'form', 'formErrors', 'creatingBusy', 'exitText',
]

/** L'état initial de `WorkflowsView`, par défaut sur l'onglet Informations. */
function workflowStateValues(draft, patch = {}) {
  const base = {
    view: {
      loading: false,
      error: null,
      workflows: [draft],
      writers: ['demandeur', 'session', 'outil'],
      states: ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done'],
    },
    step: draft.workflow,
    draft,
    chosen: null,
    status: null,
    saving: false,
    arc: { from: '', to: '', when: '' },
    version: 0,
    baseline: draft,
    selectedArc: null,
    tab: 'infos',
    creating: false,
    form: { title: '', description: '', kind: 'etape', local: false },
    formErrors: {},
    creatingBusy: false,
    exitText: (draft.exit ?? []).join(', '),
  }
  return WORKFLOW_HOOKS.map((name) => (name in patch ? patch[name] : base[name]))
}

/** L'état du panneau ouvert sur le graphe, pour les tests qui cliquent un nœud. */
function workflowStates(draft, chosen = null) {
  return workflowStateValues(draft, {
    view: { loading: false, error: null, workflows: [draft], writers: ['demandeur', 'session', 'outil'], states: [] },
    step: 'review',
    chosen,
    tab: 'graphe',
  })
}

/** L'état du panneau ouvert sur Informations, pour les tests de création. */
function workflowPanelStates(draft, patch = {}) {
  return workflowStateValues(draft, patch)
}

test('sans onglet retenu, le panneau ouvre sur le dashboard', () => {
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())

  assert.equal(findAll(tree, 'DashboardView').length, 1, 'le panneau doit atterrir sur le dashboard')
  assert.equal(findAll(tree, 'MissionsView').length, 0)
})

test("l'onglet rangé par la session est rouvert au montage", () => {
  // « missions.tab » vient de `TAB_KEY` : la clé est le contrat, pas un détail.
  const session = memorySession({ 'missions.tab': 'missions' })
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)

  assert.equal(findAll(tree, 'MissionsView').length, 1, 'le panneau doit rouvrir sur la liste')
  assert.equal(findAll(tree, 'DashboardView').length, 0)
})

/** L'effet qui range la vue dans la session, retrouvé par ce qu'il appelle. */
function tabEffect(effects) {
  const found = effects.find(({ fn }) => String(fn).includes('writeStoredView('))
  assert.ok(found, "le panneau doit persister l'onglet, pas seulement le lire")
  return found
}

test("le panneau range l'onglet ouvert dans la session", () => {
  const session = memorySession()
  const { api, ctx, registered, effects } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions'], session)
  api.apply(ctx)
  registered.main({})

  // L'onglet vaut « missions » : l'effet doit l'écrire, pas le laisser filer.
  tabEffect(effects).fn()
  assert.equal(session.entries.get('missions.tab'), 'missions')
  // L'effet de l'onglet n'écrit que sa clé : la barre garde la sienne.
  assert.equal(session.entries.has('missions.filters'), false)
})

test("revenir sur le dashboard retire la clé de l'onglet", () => {
  const session = memorySession({ 'missions.tab': 'missions' })
  const { api, ctx, registered, effects } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], session)
  api.apply(ctx)
  registered.main({})

  tabEffect(effects).fn()
  assert.equal(session.entries.has('missions.tab'), false, 'le repos ne laisse pas de clé derrière lui')
})

test("un onglet rangé qui n'existe plus retombe sur le dashboard", () => {
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'epics' }))

  assert.equal(findAll(tree, 'DashboardView').length, 1)
})

test('le dashboard rend les quatre cartes, dans l’ordre', () => {
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], { now: DASH_NOW })

  const cards = findAll(tree, 'article')
  assert.equal(cards.length, 4, 'quatre cartes : les bugs, les stories, l’en-cours, la file')

  const [bugs, stories, flight, queue] = cards
  assert.match(textOf(bugs), /Bugs/, 'les bugs passent en premier')
  assert.match(textOf(stories), /High-priority stories/)
  assert.match(textOf(flight), /In flight/)
  assert.match(textOf(queue), /Needs you/)

  // Les deux nouveaux widgets prennent les missions que la file et l'en-cours
  // laissent de côté, et les trient comme eux : la plus ancienne d'abord.
  const keysOf = (card) => findAll(card, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  assert.deepEqual(keysOf(bugs), ['MIS-1', 'MIS-4'], 'les bugs non résolus, sans le bug clos')
  assert.deepEqual(keysOf(stories), ['MIS-3', 'MIS-5', 'MIS-2'], 'urgent et high, tous états, la plus ancienne d’abord')
  assert.equal(findAll(bugs, 'span').filter((span) => span.props.className === 'missions-rowverb').length, 0)
  assert.equal(findAll(stories, 'span').filter((span) => span.props.className === 'missions-rowverb').length, 0)

  // La file : un rang par état (in-review, ready), puis la mission sans état
  // connu en dernier — celle qui demande un arbitrage.
  const queueRows = findAll(queue, 'button').filter((button) => button.props['data-state'] !== undefined)
  assert.deepEqual(
    queueRows.map((button) => button.props['data-state']),
    ['in-review', 'ready', null],
  )
  assert.deepEqual(
    findAll(queue, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf),
    ['MIS-1', 'MIS-2', 'MIS-5'],
  )

  // Les verbes ne vivent que dans la file, et suivent l'état.
  const verbs = findAll(queue, 'span').filter((span) => span.props.className === 'missions-rowverb').map(textOf)
  assert.deepEqual(verbs, ['Review→', 'Start→', 'Open→'])

  // Le nom accessible porte le verbe affiché, pas seulement la clé et l'âge.
  assert.match(queueRows[1].props['aria-label'], /thème manga, 1 d, Start$/)
  assert.equal(findAll(flight, 'span').filter((span) => span.props.className === 'missions-rowverb').length, 0)

  // L'en-cours ne garde que les missions in-progress, la plus ancienne d'abord.
  assert.deepEqual(
    findAll(flight, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf),
    ['MIS-3', 'MIS-4'],
  )

  // Le pied additionne les points et reprend l'âge de la plus ancienne.
  assert.match(textOf(findAll(flight, 'div').find((node) => node.props.className === 'missions-card-foot')), /8 pts in flight · oldest 11 d/)
})

test('le pied du Dashboard écrit la demi-pointe et ne met le pluriel qu’au-delà de 1', () => {
  // Given deux missions en cours qui valent 0.5 et 2.
  const missions = [
    { ...DASH_MISSIONS[2], key: 'MIS-10', points: 0.5 },
    { ...DASH_MISSIONS[3], key: 'MIS-11', points: 2 },
  ]
  const pieds = (view) => findAll(view, 'div')
    .filter((node) => node.props.className === 'missions-card-foot')
    .map(textOf)

  // When le Dashboard additionne les deux.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })

  // Then le total vaut 2.5 et porte le pluriel.
  assert.ok(pieds(tree).some((text) => /2\.5 pts in flight/.test(text)), `le pied somme les demi-points : ${pieds(tree).join(' | ')}`)

  // La demi-pointe seule reste au singulier.
  const seule = renderDashboard([EMPTY_BAR, dashboardView([{ ...DASH_MISSIONS[2], key: 'MIS-12', points: 0.5 }]), 'dashboard'], { now: DASH_NOW })
  assert.ok(pieds(seule.tree).some((text) => /0\.5 pt in flight/.test(text)), `la demi-pointe seule reste au singulier : ${pieds(seule.tree).join(' | ')}`)
})

test('la bande compte toutes les ouvertures, bloquées et prêtes à partir incluses', () => {
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], { now: DASH_NOW })

  // 9 missions ouvertes, 3 dans la file, 2 projets. Les widgets se recoupent :
  // dix lignes rendues pour cinq missions distinctes, et le périmètre compte
  // les missions, pas les occurrences : les deux prêts pour la prod comme les
  // deux bloquées y entrent, seule une mission close sort de son compte.
  const rendered = findAll(tree, 'button').filter((button) => button.props['data-state'] !== undefined)
  const scope = findAll(tree, 'span').find((span) => span.props.className === 'missions-sect-scope')
  assert.equal(textOf(scope), '3 need you · 9 open · 2 projects')
  assert.equal(rendered.length, 10)
  // Les deux bloquées comptent au périmètre sans tenir une ligne du digest :
  // aucune ligne rendue ne porte leur clé.
  const cles = findAll(tree, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  assert.deepEqual(cles.filter((cle) => cle === 'MIS-9' || cle === 'MIS-10'), [], 'aucune ligne bloquée ne doit être rendue')
})

test('un bug prêt pour la production ne prend plus la tête du digest', () => {
  // Given un bug prêt à partir, le plus ancien, et deux bugs à raffiner plus
  // récents.
  const missions = [
    { key: 'MIS-7', title: 'prête à partir', state: 'ready-for-prod', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T12:00:00Z' },
    { key: 'MIS-8', title: 'revoir la recherche', state: 'to-refine', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-01T12:00:00Z' },
    { key: 'MIS-9', title: 'corriger le filtre', state: 'to-refine', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-02T12:00:00Z' },
  ]

  // When l'onglet Dashboard est rendu.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const bugs = findAll(tree, 'article')[0]

  // Then la carte ne liste pas le prêt à partir, compte deux bugs et nomme la
  // borne au lieu de promettre tous les bugs non résolus.
  const keys = findAll(bugs, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  const meta = textOf(findAll(bugs, 'span').find((span) => span.props.className === 'missions-card-meta'))
  assert.deepEqual(keys, ['MIS-8', 'MIS-9'])
  assert.equal(meta, '2')
  assert.match(textOf(bugs), /Unresolved, not ready to ship\. Oldest first\./)
  assert.doesNotMatch(textOf(bugs), /Unresolved, assigned to you/)
})

test('une story urgente prête pour la production ne prend plus la tête du digest', () => {
  // Given une story urgente prête à partir, la plus ancienne, une story haute
  // prête et une story haute en revue, plus récentes.
  const missions = [
    { key: 'MIS-20', title: 'livraison urgente', state: 'ready-for-prod', type: 'story', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-09-01T12:00:00Z' },
    { key: 'MIS-21', title: 'thème manga', state: 'ready', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-01T12:00:00Z' },
    { key: 'MIS-22', title: 'export CSV', state: 'in-review', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-02T12:00:00Z' },
  ]

  // When l'onglet Dashboard est rendu.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const stories = findAll(tree, 'article')[1]

  // Then la carte ne liste pas la story prête à partir, compte deux stories et
  // nomme la borne.
  const keys = findAll(stories, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  const meta = textOf(findAll(stories, 'span').find((span) => span.props.className === 'missions-card-meta'))
  assert.deepEqual(keys, ['MIS-21', 'MIS-22'])
  assert.equal(meta, '2')
  assert.match(textOf(stories), /Urgent or high, not ready to ship\. Oldest first\./)
})

test('le prêt pour la prod ne déplace ni l’en-cours ni la file, et le périmètre le compte', () => {
  // Given une mission par état du parcours.
  const missions = [
    { key: 'MIS-30', title: 'à raffiner', state: 'to-refine', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-01T00:00:00Z' },
    { key: 'MIS-31', title: 'prête à démarrer', state: 'ready', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-02T00:00:00Z' },
    { key: 'MIS-32', title: 'en cours', state: 'in-progress', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T00:00:00Z' },
    { key: 'MIS-33', title: 'en revue', state: 'in-review', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-03T00:00:00Z' },
    { key: 'MIS-34', title: 'prête à partir', state: 'ready-for-prod', type: 'story', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-09-01T00:00:00Z' },
    { key: 'MIS-35', title: 'sans état connu', state: null, type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-04T00:00:00Z' },
  ]

  // When le Dashboard est rendu.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const [, , flight, queue] = findAll(tree, 'article')

  // Then l'en-cours ne garde que l'in-progress, la file les quatre états qui
  // attendent un geste — sans le prêt pour la prod — et le périmètre compte
  // les six missions ouvertes.
  const keys = (card) => findAll(card, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  assert.deepEqual(keys(flight), ['MIS-32'])
  assert.deepEqual(keys(queue), ['MIS-33', 'MIS-31', 'MIS-30', 'MIS-35'])
  const scope = textOf(findAll(tree, 'span').find((span) => span.props.className === 'missions-sect-scope'))
  assert.equal(scope, '4 need you · 6 open · 1 project')
})

test('la carte Bugs écarte un bug bloqué, fût-il le plus ancien de sa famille', () => {
  // Given un bug en revue bloqué par la seule étiquette, le plus ancien, deux
  // bugs à raffiner non bloqués et un bug en cours qu'une mission encore hors
  // revue retient — une dépendance arrivée en revue ne bloque plus l'hôte.
  const missions = [
    { key: 'MIS-50', title: 'bloqué par étiquette', state: 'in-review', type: 'bug', priority: 'urgent', blocked: true, blockedByLabel: true, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-01T00:00:00Z' },
    { key: 'MIS-51', title: 'revoir la recherche', state: 'to-refine', type: 'bug', priority: 'normal', blocked: false, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-11-01T00:00:00Z' },
    { key: 'MIS-52', title: 'corriger le filtre', state: 'to-refine', type: 'bug', priority: 'normal', blocked: false, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-11-02T00:00:00Z' },
    { key: 'MIS-53', title: 'bloqué par dépendance', state: 'in-progress', type: 'bug', priority: 'normal', blocked: true, blockedByLabel: false, blockers: [{ key: 'MIS-54', title: 'Contrat', state: 'in-progress', url: null }], project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T00:00:00Z' },
  ]

  // When l'onglet Dashboard est rendu.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const bugs = findAll(tree, 'article')[0]

  // Then la carte ne liste que les deux bugs à raffiner, son compte vaut deux
  // lignes — le bloqué ne prend pas la tête du digest.
  const keys = findAll(bugs, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  const meta = textOf(findAll(bugs, 'span').find((span) => span.props.className === 'missions-card-meta'))
  assert.deepEqual(keys, ['MIS-51', 'MIS-52'])
  assert.equal(meta, '2')
})

test('les deux causes du blocage tiennent la même porte sur le digest', () => {
  // Given une story en cours dont la dépendance n'a pas atteint la revue, une
  // story en revue bloquée par la seule étiquette, une story en revue dont la
  // dépendance est arrivée en revue, et une mission saine à raffiner.
  const missions = [
    { key: 'MIS-60', title: 'en cours retenue', state: 'in-progress', type: 'story', priority: 'high', blocked: true, blockedByLabel: false, blockers: [{ key: 'MIS-64', title: 'Contrat', state: 'ready', url: null }], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-01T00:00:00Z' },
    { key: 'MIS-61', title: 'en revue retenue', state: 'in-review', type: 'story', priority: 'high', blocked: true, blockedByLabel: true, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-02T00:00:00Z' },
    { key: 'MIS-62', title: 'dépendance revue', state: 'in-review', type: 'story', priority: 'high', blocked: false, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T00:00:00Z' },
    { key: 'MIS-63', title: 'saine à raffiner', state: 'to-refine', type: 'bug', priority: 'normal', blocked: false, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-10-02T00:00:00Z' },
  ]

  // When le Dashboard est rendu.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const [, , flight, queue] = findAll(tree, 'article')

  // Then In flight ne montre aucune des deux stories bloquées, Needs you montre
  // les deux non bloquées, et les comptes des cartes valent leurs lignes.
  const keys = (card) => findAll(card, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  const meta = (card) => textOf(findAll(card, 'span').find((span) => span.props.className === 'missions-card-meta'))
  assert.deepEqual(keys(flight), [])
  assert.deepEqual(keys(queue), ['MIS-62', 'MIS-63'])
  assert.equal(meta(flight), '0')
  assert.equal(meta(queue), '2')
})

test('une carte vide le dit sans mentir, et le total du panneau ne perd rien', () => {
  // Given deux missions en cours bloquées — l'une par l'étiquette, l'autre par
  // sa dépendance — sans aucune mission en cours non bloquée, et une mission
  // à raffiner bloquée, qu'une file laisserait passer.
  const missions = [
    { key: 'MIS-70', title: 'en cours bloquée', state: 'in-progress', type: 'story', priority: 'high', blocked: true, blockedByLabel: true, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-01T00:00:00Z' },
    { key: 'MIS-71', title: 'en cours retenue', state: 'in-progress', type: 'bug', priority: 'normal', blocked: true, blockedByLabel: false, blockers: [{ key: 'MIS-72', title: 'Contrat', state: 'ready', url: null }], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-02T00:00:00Z' },
    { key: 'MIS-73', title: 'à raffiner bloquée', state: 'to-refine', type: 'bug', priority: 'normal', blocked: true, blockedByLabel: true, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-03T00:00:00Z' },
  ]

  // When l'onglet Dashboard est rendu.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const flight = findAll(tree, 'article')[2]

  // Then la carte porte son état vide et son compte zéro.
  const empty = (card) => textOf(findAll(card, 'p').find((node) => node.props.className === 'missions-card-empty'))
  assert.equal(empty(flight), 'Nothing in progress is unblocked.')
  assert.equal(textOf(findAll(flight, 'span').find((span) => span.props.className === 'missions-card-meta')), '0')

  // Then la ligne de tête garde les trois missions bloquées dans les ouvertes,
  // mais n'en met aucune dans ce qui attend un geste du demandeur.
  const scope = textOf(findAll(tree, 'span').find((span) => span.props.className === 'missions-sect-scope'))
  assert.equal(scope, '0 need you · 3 open · 1 project')
})

test('une carte vide nomme la borne, même quand des missions bloquées ou prêtes à partir existent', () => {
  // Given un bug et une story prêts à partir, plus trois missions bloquées —
  // dont une par l'étiquette et une par sa dépendance — qui épuisent à elles
  // seules les quatre familles du digest.
  const missions = [
    { key: 'MIS-40', title: 'prête à partir', state: 'ready-for-prod', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T12:00:00Z' },
    { key: 'MIS-41', title: 'livraison urgente', state: 'ready-for-prod', type: 'story', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-09-01T12:00:00Z' },
    { key: 'MIS-42', title: 'bug bloqué', state: 'to-refine', type: 'bug', priority: 'normal', blocked: true, blockedByLabel: true, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-02T12:00:00Z' },
    { key: 'MIS-43', title: 'story bloquée', state: 'in-review', type: 'story', priority: 'high', blocked: true, blockedByLabel: false, blockers: [{ key: 'MIS-74', title: 'Contrat', state: 'ready', url: null }], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-03T12:00:00Z' },
    { key: 'MIS-44', title: 'en cours bloquée', state: 'in-progress', type: 'bug', priority: 'normal', blocked: true, blockedByLabel: true, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: '2026-09-04T12:00:00Z' },
  ]

  // When l'onglet Dashboard est rendu.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const [bugs, stories, flight, queue] = findAll(tree, 'article')

  // Then les quatre cartes sont vides et disent leur borne, sans promettre un
  // inventaire que le blocage ou le prêt à partir contredirait.
  const empty = (card) => textOf(findAll(card, 'p').find((node) => node.props.className === 'missions-card-empty'))
  assert.equal(empty(bugs), 'No unblocked bug before its release.')
  assert.equal(empty(stories), 'No unblocked high-priority story before its release.')
  assert.equal(empty(flight), 'Nothing in progress is unblocked.')
  assert.equal(empty(queue), 'Nothing unblocked is waiting on you.')
})

test('cliquer une ligne ouvre la mission dans l’onglet Missions', () => {
  const { tree, setters } = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], { now: DASH_NOW })

  const row = findAll(tree, 'button').find((button) => textOf(button).includes('MIS-2'))
  row.props.onClick()

  // Le panneau reçoit la mission puis bascule d'onglet : le dashboard choisit ce
  // que l'onglet montre, il ne route pas.
  assert.ok(setters.some((next) => next === 'missions'), 'le clic doit basculer sur l’onglet Missions')
  assert.ok(setters.some((next) => next && next.key === 'MIS-2'), 'le clic doit sélectionner la mission')
})

test('la sortie « Open Missions » ouvre l’onglet sans sélection', () => {
  const { tree, setters } = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], { now: DASH_NOW })

  const link = findAll(tree, 'button').find((button) => textOf(button).includes('Open Missions'))
  link.props.onClick()

  assert.ok(setters.some((next) => next === 'missions'))
  assert.ok(setters.some((next) => next === null), 'la sortie ne garde aucune mission sélectionnée')
})

test('une carte plafonne à dix lignes, compte le tout et lie le reste', () => {
  // 14 bugs en file, 12 stories hautes en vol : les quatre cartes débordent.
  const missions = []
  for (let index = 0; index < 14; index += 1) {
    // Une date distincte par rang : la file trie la plus ancienne d'abord, et
    // l'ordre attendu ne doit pas dépendre du départage par clé.
    missions.push({ key: `Q-${index}`, title: `file ${index}`, state: 'ready', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: new Date(Date.UTC(2026, 10, 1) + index * 3600000).toISOString() })
  }
  for (let index = 0; index < 12; index += 1) {
    missions.push({ key: `F-${index}`, title: `vol ${index}`, state: 'in-progress', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: new Date(Date.UTC(2026, 9, 1) + index * 3600000).toISOString(), points: 2 })
  }
  // Deux bloquées, les plus anciennes du plateau : un bug en cours et une
  // story haute en cours à deux points. Elles sont hors de la lentille, donc
  // ni l'en-tête ni le pied ne les voient ; l'en-tête garde en revanche, par
  // convention, les lignes non bloquées qu'il ne rend pas.
  missions.push({ key: 'B-0', title: 'bug bloqué', state: 'in-progress', type: 'bug', priority: 'normal', blocked: true, blockedByLabel: true, blockers: [], project: 'missions', projectName: 'Missions', updatedAt: new Date(Date.UTC(2026, 8, 1)).toISOString() })
  missions.push({ key: 'S-0', title: 'story bloquée', state: 'in-progress', type: 'story', priority: 'high', points: 2, blocked: true, blockedByLabel: false, blockers: [{ key: 'Q-0', title: 'file 0', state: 'ready', url: null }], project: 'missions', projectName: 'Missions', updatedAt: new Date(Date.UTC(2026, 8, 2)).toISOString() })
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const [bugs, stories, flight, queue] = findAll(tree, 'article')

  const rows = (card) => findAll(card, 'button').filter((button) => button.props['data-state'] !== undefined)
  for (const [name, card] of [['file', queue], ['en-cours', flight], ['bugs', bugs], ['stories', stories]]) {
    assert.equal(rows(card).length, 10, `${name} s’arrête à dix lignes`)
  }
  const keys = (card) => findAll(card, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  assert.deepEqual(keys(queue), ['Q-0', 'Q-1', 'Q-2', 'Q-3', 'Q-4', 'Q-5', 'Q-6', 'Q-7', 'Q-8', 'Q-9'])
  assert.deepEqual(keys(flight), ['F-0', 'F-1', 'F-2', 'F-3', 'F-4', 'F-5', 'F-6', 'F-7', 'F-8', 'F-9'])
  assert.deepEqual(keys(bugs), ['Q-0', 'Q-1', 'Q-2', 'Q-3', 'Q-4', 'Q-5', 'Q-6', 'Q-7', 'Q-8', 'Q-9'])
  assert.deepEqual(keys(stories), ['F-0', 'F-1', 'F-2', 'F-3', 'F-4', 'F-5', 'F-6', 'F-7', 'F-8', 'F-9'])

  // Le compte de l'en-tête reste le total : le plafond ne réécrit pas la donnée.
  const meta = (card) => textOf(findAll(card, 'span').find((span) => span.props.className === 'missions-card-meta'))
  assert.equal(meta(queue), '14')
  assert.equal(meta(flight), '12')
  assert.equal(meta(bugs), '14')
  assert.equal(meta(stories), '12')

  // Le pied des cartes à note dit ce qui reste ; celui d'In flight porte ses
  // points, lignes cachées comprises — elles courent aussi. Le lien porte le
  // total non bloqué de la lentille, et peut donc ouvrir plus de lignes : les
  // bloquées de son cadre — états, type, priorité — s'y ajoutent.
  const foot = (card) => textOf(findAll(card, 'div').find((node) => node.props.className === 'missions-card-foot'))
  assert.match(foot(queue), /4 more waiting/)
  assert.match(foot(queue), /View all 14/)
  assert.match(foot(flight), /24 pts in flight/)
  assert.match(foot(flight), /View all 12/)
  assert.match(foot(bugs), /4 more bugs/)
  assert.match(foot(bugs), /View all 14/)
  assert.match(foot(stories), /2 more stories/)
  assert.match(foot(stories), /View all 12/)
})

test('une carte qui tient en dix lignes n’a ni compte ni lien', () => {
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], { now: DASH_NOW })
  const [, , flight, queue] = findAll(tree, 'article')

  // Rien à annoncer, rien à ouvrir : la file n'a même pas de pied.
  assert.equal(findAll(queue, 'p').length, 1, 'seul le sous-titre reste')
  assert.equal(findAll(tree, 'button').filter((button) => textOf(button).includes('View all')).length, 0)
  // L'en-cours garde son pied — les points et l'âge — mais sans lien.
  assert.match(textOf(findAll(flight, 'div').find((node) => node.props.className === 'missions-card-foot')), /8 pts in flight · oldest 11 d/)
})

test('dix lignes pile : la carte est pleine, mais complète', () => {
  // Le plafond se joue à une ligne près : dix tient, onze déborde. Un `>=`
  // dans `widgetFoot` ne se verrait que sur ce cas-là.
  const missions = []
  for (let index = 0; index < 10; index += 1) {
    missions.push({
      key: `T-${index}`,
      title: `en cours ${index}`,
      state: 'in-progress',
      project: 'missions',
      projectName: 'Missions',
      points: 1,
      updatedAt: new Date(Date.UTC(2026, 10, 1) + index * 3600000).toISOString(),
    })
  }
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const flight = findAll(tree, 'article').find((article) => textOf(findAll(article, 'h3')[0]) === 'In flight')
  assert.ok(flight, 'la carte In flight doit être rendue')
  const rows = findAll(flight, 'button').filter((button) => button.props['data-state'] === 'in-progress')

  assert.equal(rows.length, 10, 'dix lignes rendues')
  const links = findAll(flight, 'button').filter((button) => textOf(button).includes('View all'))
  assert.equal(links.length, 0, 'aucun lien : la carte ne cache rien')
  // Les points restent comptés sur la liste entière ; aucun reste à annoncer.
  const foot = textOf(findAll(flight, 'div').find((node) => node.props.className === 'missions-card-foot'))
  assert.match(foot, /10 pts in flight/)
  assert.doesNotMatch(foot, /more/)
})

/** Le digeste du scan tel que la route le rend : trois lignes à problèmes. */
const DASH_SUMMARY = {
  root: '/Users/moi/projects',
  count: 5,
  durationMs: 1904,
  scannedAt: '2026-11-11T09:00:00Z',
  errors: [],
  repositories: [
    { name: 'missions', kind: 'clone', branch: 'feat/mis-192', upstream: 'origin/main', ahead: 3, behind: 0, dirty: 0, error: null, lastCommit: { sha: 'a1b2c3d', date: '2026-11-11T08:00:00Z', subject: 'MIS-191' }, main: null },
    { name: 'missions-mis-192', kind: 'worktree', branch: 'feat/mis-192', upstream: 'origin/main', ahead: 3, behind: 0, dirty: 0, error: null, lastCommit: { sha: 'a1b2c3d', date: '2026-11-11T08:00:00Z', subject: 'MIS-191' }, main: { name: 'missions', path: '/Users/moi/projects/missions' } },
    { name: 'missions-mis-100', kind: 'worktree', branch: 'feat/mis-100', upstream: null, ahead: 0, behind: 0, dirty: 2, error: null, lastCommit: { sha: 'd4e5f6a', date: '2026-10-01T09:00:00Z', subject: 'MIS-100' }, main: { name: 'missions', path: '/Users/moi/projects/missions' } },
    { name: 'retard', kind: 'clone', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 2, dirty: 0, error: null, lastCommit: { sha: 'c3d4e5f', date: '2026-11-11T06:00:00Z', subject: 'main' }, main: null },
    { name: 'casse', kind: 'clone', branch: null, upstream: null, ahead: 0, behind: 0, dirty: 0, error: 'not a git repository', lastCommit: null, main: null },
  ],
}

/** Le dashboard monté avec le digeste du scan. */
function renderDigest(props = {}) {
  const missions = DASH_MISSIONS.map((mission) => (
    mission.key === 'MIS-1' ? { ...mission, branch: 'feat/mis-192' } : mission
  ))
  const { tree, setters } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], {
    now: DASH_NOW,
    summary: DASH_SUMMARY,
    ...props,
  })
  const section = (title) => findAll(tree, 'section').find((node) => {
    const head = findAll(node, 'h2')[0]
    return head !== undefined && textOf(head) === title
  })
  return { tree, setters, section, missions }
}

test('le dashboard ajoute Repositories, et les quatre cartes ne bougent pas', () => {
  const { tree, section } = renderDigest()

  const sections = findAll(tree, 'section')
  assert.deepEqual(sections.map((node) => textOf(findAll(node, 'h2')[0])), ['Missions', 'Repositories'])
  assert.equal(findAll(tree, 'article').length, 6, 'quatre cartes pour Missions, deux pour Repositories')

  // La section Missions garde ses quatre cartes, dans l'ordre et avec leurs
  // lignes : le digeste s'ajoute, il ne réordonne rien.
  const [, , flight, queue] = findAll(section('Missions'), 'article')
  assert.deepEqual(
    findAll(section('Missions'), 'article').map((card) => textOf(findAll(card, 'h3')[0])),
    ['Bugs', 'High-priority stories', 'In flight', 'Needs you'],
  )
  const keys = (card) => findAll(card, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf)
  assert.deepEqual(keys(queue), ['MIS-1', 'MIS-2', 'MIS-5'])
  assert.deepEqual(keys(flight), ['MIS-3', 'MIS-4'])
  assert.match(textOf(findAll(flight, 'div').find((node) => node.props.className === 'missions-card-foot')), /8 pts in flight · oldest 11 d/)

  // La nouvelle section porte son périmètre et sa sortie.
  const scope = (title) => textOf(findAll(findAll(section(title), 'header')[0], 'span').find((span) => span.props.className === 'missions-sect-scope'))
  assert.equal(scope('Repositories'), '5 repositories · 3 to fix')
  const links = findAll(tree, 'button').filter((button) => button.props.className === 'missions-sect-link').map(textOf)
  assert.deepEqual(links, ['Open Missions→', 'Open Repositories→'])
})

test('les branches à pousser portent leur avance, et leur clic ouvre le dépôt', () => {
  const ouverts = []
  const { section, tree } = renderDigest({ onOpenRepository: (repository) => ouverts.push(repository) })
  const card = findAll(section('Repositories'), 'article').find((node) => textOf(findAll(node, 'h3')[0]) === 'Branches to push')
  const rows = findAll(card, 'button').filter((button) => button.props['data-reason'] !== undefined)

  // Une seule ligne pour la branche tenue par le clone et le worktree, et
  // c'est le worktree qui la porte. La close n'en est pas, la mission sans
  // branche non plus.
  assert.equal(rows.length, 1)
  assert.deepEqual(findAll(card, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf), ['MIS-1'])
  assert.deepEqual(findAll(card, 'span').filter((span) => span.props.className === 'missions-rowwhy').map(textOf), ['+3 commits'])
  assert.match(textOf(findAll(card, 'div').find((node) => node.props.className === 'missions-card-foot')), /0 never pushed · 3 commits ahead · scanned 3 h ago/)

  rows[0].props.onClick()
  assert.equal(ouverts.length, 1)
  assert.equal(ouverts[0].name, 'missions-mis-192')

  // La sortie de section ouvre l'onglet Repositories, comme les cartes ouvrent
  // la liste : le digeste route par le panneau.
  const sortie = findAll(tree, 'button').find((button) => textOf(button) === 'Open Repositories→')
  sortie.props.onClick()
  assert.ok(findAll(tree, 'section').length === 2)
})

test('les dépôts à réparer disent leur raison la plus grave et l’âge du dernier commit', () => {
  const { section } = renderDigest()
  const card = findAll(section('Repositories'), 'article').find((node) => textOf(findAll(node, 'h3')[0]) === 'Checkouts to fix')
  const rows = findAll(card, 'button').filter((button) => button.props['data-reason'] !== undefined)

  // Une raison par ligne, de la plus grave à la moins grave, puis par nom.
  assert.deepEqual(rows.map((row) => row.props['data-reason']), ['error', 'behind', 'dirty'])
  assert.deepEqual(findAll(card, 'span').filter((span) => span.props.className === 'missions-rowwhy').map(textOf), ['unreadable', '2 behind', '2 dirty'])
  assert.deepEqual(findAll(card, 'span').filter((span) => span.props.className === 'missions-rowkey').map(textOf), ['casse', 'retard', 'missions-mis-100'])
  // L'âge du dernier commit : rien à lire pour l'entrée illisible, six heures
  // pour le retard, et un dépôt qui dort depuis plus d'un mois est marqué.
  const ages = findAll(card, 'span').filter((span) => span.props.className === 'missions-rowage')
  assert.deepEqual(ages.map(textOf), ['', '6 h', '41 d'])
  assert.equal(ages[2].props['data-quiet'], 'true')
  assert.match(textOf(findAll(card, 'div').find((node) => node.props.className === 'missions-card-foot')), /1 cold clone · scanned 3 h ago/)
})

test('un scan en échec garde la section, nomme l’échec et propose Retry', () => {
  const essais = []
  const { tree, section } = renderDigest({ summary: null, summaryError: 'permission denied', onRetrySummary: () => essais.push('retry') })

  // Aucune ligne n'a jamais été lue : les cartes ne prétendent pas un zéro.
  const alert = findAll(section('Repositories'), 'div').find((node) => node.props.className === 'missions-sect-error')
  assert.ok(alert, 'la section nomme l’échec')
  assert.equal(alert.props.role, 'alert')
  assert.match(textOf(alert), /The repository scan failed: permission denied/)
  const retry = findAll(alert, 'button').find((button) => button.props.className === 'missions-retry')
  assert.equal(textOf(retry), 'Retry')
  retry.props.onClick()
  assert.deepEqual(essais, ['retry'])

  const metas = findAll(section('Repositories'), 'span').filter((span) => span.props.className === 'missions-card-meta').map(textOf)
  assert.deepEqual(metas, ['—', '—'], 'un scan absent ne se lit pas comme zéro')
  // Les autres sections restent visibles : l'échec est local.
  assert.ok(section('Missions'))
  assert.ok(findAll(tree, 'article').length >= 6)
})

test('un échec chaud garde les lignes du scan précédent', () => {
  const { section } = renderDigest({ summaryError: 'offline' })
  const card = findAll(section('Repositories'), 'article').find((node) => textOf(findAll(node, 'h3')[0]) === 'Checkouts to fix')
  // La section nomme l'échec et garde ses trois lignes : un zéro serait un
  // mensonge, une liste effacée aussi.
  assert.deepEqual(findAll(card, 'button').filter((button) => button.props['data-reason'] !== undefined).map((button) => button.props['data-reason']), ['error', 'behind', 'dirty'])
  assert.equal(findAll(section('Repositories'), 'div').filter((node) => node.props.className === 'missions-sect-error').length, 1)
})

test('le résumé se lit à l’ouverture du Dashboard et à son tick, jamais ailleurs', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  const vraiSetInterval = globalThis.setInterval
  const vraiDocument = globalThis.document
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 0 }
  // Le panneau injecte sa feuille de style au montage : le faux document sert
  // aussi ce geste-là, pas seulement le drapeau du tick.
  globalThis.document = {
    hidden: false,
    createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
    head: { append: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.fetch = async (url) => {
    const cible = String(url)
    appels.push(cible)
    if (cible === 'missions/api/repositories/summary') return { ok: true, json: async () => DASH_SUMMARY }
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    // Onglet Missions : l'ouverture du Dashboard ne paie rien.
    const ferme = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'missions' }))
    ferme.api.apply(ferme.ctx)
    ferme.registered.main({})
    const ouverture = ferme.effects.find((effect) => String(effect.fn).includes("if (tab !== 'dashboard')"))
    assert.ok(ouverture, 'le Dashboard a son effet d’ouverture')
    assert.equal(ouverture.deps[0], 'missions')
    ouverture.fn()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(appels, [], 'aucun autre onglet ne paie le résumé')

    // Onglet Dashboard : le résumé, sans forcer.
    appels.length = 0
    const ouvert = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'dashboard' }))
    ouvert.api.apply(ouvert.ctx)
    ouvert.registered.main({})
    const effet = ouvert.effects.find((effect) => String(effect.fn).includes("if (tab !== 'dashboard')"))
    assert.equal(effet.deps[0], 'dashboard')
    await effet.fn()
    assert.deepEqual(appels, ['missions/api/repositories/summary'], 'le résumé, une fois')
    assert.equal(appels.some((url) => url.includes('refresh=1')), false, 'l’ouverture ne force pas')

    // Le tick : page cachée, rien ne part ; page visible, le résumé se relit
    // sans forcer, et le compte toujours.
    appels.length = 0
    for (const effect of ouvert.effects) effect.fn()
    await new Promise((done) => setTimeout(done, 0))
    appels.length = 0
    globalThis.document.hidden = true
    tick()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(appels, [], 'une page cachée ne relit rien')
    globalThis.document.hidden = false
    tick()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(appels, ['missions/api/repositories/summary', 'missions/api/repositories/count'], 'le tick relit le résumé et le compte')
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.setInterval = vraiSetInterval
    if (vraiDocument === undefined) delete globalThis.document
    else globalThis.document = vraiDocument
  }
})

test('un résumé en échec nomme l’échec au panneau, et le Retry force le scan', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: false, status: 500, json: async () => ({ error: '/Users/moi/projects: permission denied' }) }
  }
  const panneau = [
    EMPTY_BAR,
    dashboardView(DASH_MISSIONS),
    'dashboard',
    '',
    { ...EMPTY_BAR.filters },
    null,
    'default',
    null,
    EMPTY_BAR,
    { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null },
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    null,
    'usage',
    // Le résumé tel qu'une tentative ratée l'a laissé : la ligne d'échec est là.
    { loading: false, data: null, error: '/Users/moi/projects: permission denied' },
  ]
  try {
    const { api, ctx, registered } = charger(undefined, [...panneau], memorySession())
    api.apply(ctx)
    const view = findAll(registered.main({}), 'DashboardView')[0]
    assert.ok(view, 'l’onglet Dashboard est ouvert')
    const tree = renderTree(view)
    const alert = findAll(tree, 'div').find((node) => node.props.className === 'missions-sect-error')
    assert.ok(alert, 'le panneau reçoit l’échec du résumé')
    assert.match(textOf(alert), /The repository scan failed: \/Users\/moi\/projects: permission denied/)

    const retry = findAll(alert, 'button').find((button) => button.props.className === 'missions-retry')
    await retry.props.onClick()
    // Le seul geste du résumé qui force : le Retry paie un nouveau scan. Le
    // geste est compté au passage, comme tous ceux du panneau.
    assert.equal(appels.at(-1), 'missions/api/repositories/summary?refresh=1')
    assert.equal(appels.filter((url) => url.includes('repositories/summary')).length, 1)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le lien du widget ouvre la liste sur les états de la carte', () => {
  const missions = []
  for (let index = 0; index < 11; index += 1) {
    // Une date distincte par rang : la file trie la plus ancienne d'abord, et
    // l'ordre attendu ne doit pas dépendre du départage par clé.
    missions.push({ key: `Q-${index}`, title: `file ${index}`, state: 'ready', project: 'missions', projectName: 'Missions', updatedAt: new Date(Date.UTC(2026, 10, 1) + index * 3600000).toISOString() })
  }
  // Une mission sans état connu : la file la montre, la liste doit la retrouver.
  missions.push({ key: 'Q-x', title: 'sans état', state: null, project: 'missions', projectName: 'Missions', updatedAt: '2026-11-02T12:00:00Z' })
  // Une mission prête pour la prod : elle ne demande rien, la file et le lien
  // l'ignorent — le total reste douze, pas treize.
  missions.push({ key: 'Q-p', title: 'prête pour la prod', state: 'ready-for-prod', project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T12:00:00Z' })
  const { tree, setters } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })

  const link = findAll(tree, 'button').find((button) => textOf(button).includes('View all 12'))
  assert.ok(link, 'la file doit lier ses douze lignes')
  link.props.onClick()

  const filters = setters.find((next) => next && typeof next === 'object' && Array.isArray(next.state))
  assert.deepEqual(filters.state, ['ready', 'unknown'], 'les états viennent de la carte, dans l’ordre du panneau')
  // La barre est remise à zéro : seul le statut reste, sinon le compte mentirait.
  assert.equal(filters.type, null)
  assert.equal(filters.priority, null)
  assert.equal(filters.epic, null)
  assert.equal(filters.project, null)
  assert.equal(filters.missing, null)
  assert.ok(setters.includes('missions'), 'le clic bascule sur l’onglet Missions')
  assert.ok(setters.includes(''), 'le clic efface la recherche')
})

test('sans bloquée, le compte annoncé par un widget vaut les lignes que son lien ouvre', () => {
  // Given douze bugs à raffiner et douze stories prêtes, chacune précédée d'une
  // mission prête à partir plus ancienne qu'elle.
  const missions = []
  for (let index = 0; index < 12; index += 1) {
    missions.push({ key: `B-${index}`, title: `bug ${index}`, state: 'to-refine', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: new Date(Date.UTC(2026, 10, 1) + index * 3600000).toISOString() })
  }
  missions.push({ key: 'B-prod', title: 'bug prêt à partir', state: 'ready-for-prod', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-07-01T00:00:00Z' })
  for (let index = 0; index < 12; index += 1) {
    missions.push({ key: `S-${index}`, title: `story ${index}`, state: 'ready', type: 'story', priority: index % 2 === 0 ? 'high' : 'urgent', project: 'missions', projectName: 'Missions', updatedAt: new Date(Date.UTC(2026, 9, 1) + index * 3600000).toISOString() })
  }
  missions.push({ key: 'S-prod', title: 'story prête à partir', state: 'ready-for-prod', type: 'story', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-06-01T00:00:00Z' })

  const { tree, setters } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const card = (title) => findAll(tree, 'article').find((article) => textOf(findAll(article, 'h3')[0]) === title)
  const clickAll = (article) => {
    const link = findAll(article, 'button').find((button) => textOf(button).includes('View all 12'))
    assert.ok(link, 'la carte doit lier ses douze lignes')
    link.props.onClick()
  }
  const empty = { type: null, state: null, epic: null, priority: null, project: null, missing: null }

  // When le lien de chaque carte est cliqué, puis la liste s'ouvre sur le
  // filtre capturé.
  clickAll(card('Bugs'))
  clickAll(card('High-priority stories'))
  const session = memorySession({ 'missions.tab': 'missions' })
  const panel = charger(undefined, [EMPTY_BAR, dashboardView(missions)], session)
  panel.api.apply(panel.ctx)
  const list = findAll(panel.registered.main({}), 'MissionsView')[0]
  const opened = (filters) => renderTree({ type: 'MissionsView', fn: list.fn, props: { ...list.props, filters, query: '' }, children: [] })
  const lines = (node) => findAll(node, 'div').filter((child) => child.props.className === 'missions-tree-row')

  // Then chaque barre porte les états de sa carte — jamais le prêt à partir —
  // et la liste montre exactement le compte annoncé.
  const bugs = setters.find((next) => next && typeof next === 'object' && next.type === 'bug')
  assert.deepEqual(bugs, { ...empty, type: 'bug', state: ['to-refine'] })
  assert.equal(lines(opened(bugs)).length, 12)
  assert.equal(lines(opened(bugs)).some((row) => row.props['data-state'] === 'ready-for-prod'), false)

  const stories = setters.find((next) => next && typeof next === 'object' && next.type === 'story')
  assert.deepEqual(
    stories,
    { ...empty, type: 'story', priority: ['urgent', 'high'], state: ['ready'] },
    'la liste garde les deux niveaux dans la barre',
  )
  assert.equal(lines(opened(stories)).length, 12)
  assert.equal(lines(opened(stories)).some((row) => row.props['data-state'] === 'ready-for-prod'), false)

  assert.ok(setters.includes('missions'), 'le clic bascule sur l’onglet Missions')
  assert.ok(setters.includes(''), 'le clic efface la recherche')
})

test('le lien d’une carte ouvre la bloquée de ses états, à son étage', () => {
  // Given douze bugs en revue non bloqués, un bug en revue bloqué par la
  // seule étiquette, plus ancien qu'eux, une story en revue bloquée du même
  // état et un bug à affiner bloqué : la carte Bugs lie ses douze lignes non
  // bloquées, et la liste de cet état garde la bloquée de sa famille et de son
  // état — ni celle de l'autre famille, ni celle d'un autre état.
  const missions = [
    { ...MISSION, key: 'MIS-95', title: 'Bloquée', state: 'in-review', type: 'bug', blocked: true, blockedByLabel: true, blockers: [], updatedAt: '2026-09-01T00:00:00Z' },
    { ...MISSION, key: 'MIS-94', title: 'Bloquée story', state: 'in-review', type: 'story', priority: 'low', blocked: true, blockedByLabel: true, blockers: [], updatedAt: '2026-09-02T00:00:00Z' },
    { ...MISSION, key: 'MIS-93', title: 'Bug bloqué à affiner', state: 'to-refine', type: 'bug', blocked: true, blockedByLabel: true, blockers: [], updatedAt: '2026-09-03T00:00:00Z' },
  ]
  for (let index = 0; index < 12; index += 1) {
    missions.push({
      ...MISSION,
      key: `MIS-96${index}`,
      title: `revue ${index}`,
      state: 'in-review',
      type: 'bug',
      blocked: false,
      blockers: [],
      updatedAt: new Date(Date.UTC(2026, 10, 1) + index * 3600000).toISOString(),
    })
  }
  const { tree, setters } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })

  // When le lien de la carte Bugs est cliqué, puis la liste s'ouvre sur le
  // filtre capturé.
  const bugsCard = findAll(tree, 'article').find((article) => textOf(findAll(article, 'h3')[0]) === 'Bugs')
  const link = findAll(bugsCard, 'button').find((button) => textOf(button).includes('View all 12'))
  assert.ok(link, 'la carte doit lier ses douze lignes non bloquées')
  link.props.onClick()
  const filters = setters.find((next) => next && typeof next === 'object' && next.type === 'bug')
  const session = memorySession({ 'missions.tab': 'missions' })
  const panel = charger(undefined, [EMPTY_BAR, dashboardView(missions)], session)
  panel.api.apply(panel.ctx)
  const list = findAll(panel.registered.main({}), 'MissionsView')[0]
  const opened = renderTree({ type: 'MissionsView', fn: list.fn, props: { ...list.props, filters, query: '' }, children: [] })
  const lignes = findAll(opened, 'div').filter((node) => node.props.className === 'missions-tree-row')

  // Then la liste ouverte montre treize lignes — la bloquée de la famille en
  // plus, la story bloquée restant dehors — et la bloquée s'y range au dernier
  // étage, avec son badge.
  assert.deepEqual(filters.state, ['in-review'])
  assert.equal(filters.type, 'bug')
  assert.equal(lignes.length, 13)
  assert.equal(lignes.filter((ligne) => textOf(ligne).includes('MIS-94')).length, 0, 'la bloquée d’une autre famille ne doit pas entrer')
  assert.equal(lignes.filter((ligne) => textOf(ligne).includes('MIS-93')).length, 0, 'la bloquée d’un autre état ne doit pas entrer')
  const derniere = lignes[lignes.length - 1]
  assert.ok(textOf(derniere).includes('MIS-95'), 'la bloquée doit rester dans la liste, à son étage')
  assert.deepEqual(
    findAll(derniere, 'span').filter((span) => span.props.className === 'missions-tree-blocked').map(textOf),
    ['blocked'],
    'la ligne bloquée garde son badge',
  )
})

test('la priorité prend plusieurs valeurs et la barre les montre', () => {
  const session = memorySession({ 'missions.tab': 'missions' })
  const { api, ctx, registered, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const view = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(view, 'le panneau doit rendre la liste')

  const rerender = (filters) => renderTree({ type: 'MissionsView', fn: view.fn, props: { ...view.props, filters }, children: [] })
  const chip = (node) => findAll(node, 'button').find((button) => button.props.className === 'missions-select' && textOf(button).startsWith('Priority'))

  // Le lien du widget transporte deux niveaux : la barre les compte et reste
  // active, au lieu de fondre les deux dans une valeur composée.
  const both = chip(rerender({ ...view.props.filters, priority: ['urgent', 'high'] }))
  assert.ok(both, 'la barre doit rendre le filtre Priorité')
  assert.equal(both.props['data-active'], 'true')
  assert.equal(both.props['aria-label'], 'Filter by priority (2 selected)')
  assert.match(textOf(both), /Priority2 selected/)

  // Un seul niveau garde son libellé ; aucun retombe sur « All ».
  assert.match(textOf(chip(rerender({ ...view.props.filters, priority: ['high'] }))), /PriorityHigh/)
  const none = chip(rerender({ ...view.props.filters, priority: null }))
  assert.equal(none.props['data-active'], 'false')
  assert.match(textOf(none), /PriorityAll/)

  // Le clic bascule l'ouverture du menu, qui porte de vraies cases à cocher.
  both.props.onClick()
  assert.ok(setters.length > 0)
  assert.match(SOURCE, /allLabel: 'All priorities'/)
  assert.match(SOURCE, /type: 'checkbox'/)
})
test('les chips Type, Epic et Repository prennent plusieurs valeurs et la barre les montre', () => {
  const session = memorySession({ 'missions.tab': 'missions' })
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const view = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(view, 'le panneau doit rendre la liste')

  // La session ne porte pas les nouvelles dimensions au montage : la vue se
  // rend seule avec la barre que l'on veut montrer.
  const rerender = (filters) => renderTree({ type: 'MissionsView', fn: view.fn, props: { ...view.props, filters }, children: [] })
  const chip = (node, label) => findAll(node, 'button')
    .find((button) => button.props.className === 'missions-select' && textOf(button).startsWith(label))
  const montrer = (label, filters) => {
    const node = chip(rerender({ ...view.props.filters, ...filters }), label)
    assert.ok(node, `le chip ${label} est rendu`)
    return node
  }

  // Chaque dimension se lit dans trois états : aucune valeur, une, deux.
  assert.match(textOf(montrer('Type', { type: null })), /TypeAll/)
  const unType = montrer('Type', { type: ['bug'] })
  assert.equal(unType.props['data-active'], 'true')
  assert.match(textOf(unType), /TypeBug/)
  const deuxTypes = montrer('Type', { type: ['bug', 'story'] })
  assert.equal(deuxTypes.props['aria-label'], 'Filter by type (2 selected)')
  assert.match(textOf(deuxTypes), /Type2 selected/)

  assert.match(textOf(montrer('Epic', { epic: null })), /EpicAll/)
  assert.match(textOf(montrer('Epic', { epic: ['Socle'] })), /EpicSocle/)
  assert.equal(montrer('Epic', { epic: ['Socle', 'Workspace'] }).props['aria-label'], 'Filter by epic (2 selected)')

  assert.match(textOf(montrer('Repository', { project: null })), /RepositoryAll/)
  // Le chip nomme le dépôt par son nom, comme la barre le faisait.
  assert.match(textOf(montrer('Repository', { project: ['missions'] })), /RepositoryMissions/)
  assert.equal(montrer('Repository', { project: ['missions', 'socle'] }).props['aria-label'], 'Filter by repository (2 selected)')

  const inactif = montrer('Type', { type: null })
  assert.equal(inactif.props['data-active'], 'false')
  assert.equal(inactif.props['aria-expanded'], 'false', 'le menu reste fermé tant qu’on ne l’ouvre pas')
})

test('un libellé long d’épic garde son texte complet en infobulle dans le menu', () => {
  // Given un épic Jira dont le nom dépasse la largeur du menu
  const longEpic = 'Epic Jira dont le nom dépasse largement la largeur du menu de la barre de filtres'
  const missions = [{ ...DASH_MISSIONS[1], epic: longEpic }]
  const { api, ctx, registered, queue } = charger(
    undefined,
    [EMPTY_BAR, dashboardView(missions), 'missions', '', EMPTY_BAR.filters],
    memorySession(),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const vueNode = findAll(tree, 'MissionsView')[0]

  // When le menu Epic est ouvert
  const vueOut = vueNode.fn({ ...vueNode.props, children: vueNode.children })
  const brut = findAll(vueOut, 'Workbench')[0].props.filters
  const { ouvert } = cliquerCaseFiltre(brut, queue, 'Epic', 0)

  // Then le nom tronqué à l'écran garde son texte complet en infobulle
  const nom = findAll(ouvert, 'span').find((node) => node.props.className === 'missions-status-name')
  assert.ok(nom, 'l’option porte son nom')
  assert.equal(nom.props.title, longEpic)
  assert.match(textOf(nom), /Epic Jira dont le nom dépasse/)
})

test('le menu Type coche les deux valeurs, en décocher une laisse l’autre', () => {
  const spy = espionUsage()
  try {
    const { api, ctx, registered, queue } = charger(
      undefined,
      [
        EMPTY_BAR,
        dashboardView(DASH_MISSIONS),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: ['bug', 'story'] },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const vueNode = findAll(tree, 'MissionsView')[0]
    const vueOut = vueNode.fn({ ...vueNode.props, children: vueNode.children })
    const brut = findAll(vueOut, 'Workbench')[0].props.filters

    // Le menu ouvert coche exactement les valeurs de la barre : deux cases.
    const { ouvert, caisse } = cliquerCaseFiltre(brut, queue, 'Type', 0)
    const cases = findAll(ouvert, 'input').filter((node) => node.props.type === 'checkbox')
    assert.deepEqual(cases.map((node) => node.props.checked), [true, true])

    // Décocher la première valeur publie la seconde, seule.
    caisse.props.onChange()
    spy.geste('filter.type', 'story')
  } finally {
    spy.restore()
  }
})

test('cocher une valeur avant une autre range la liste dans l’ordre du panneau', () => {
  const spy = espionUsage()
  try {
    const { api, ctx, registered, queue } = charger(
      undefined,
      [
        EMPTY_BAR,
        dashboardView(DASH_MISSIONS),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: ['story'] },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const vueNode = findAll(tree, 'MissionsView')[0]
    const vueOut = vueNode.fn({ ...vueNode.props, children: vueNode.children })
    const brut = findAll(vueOut, 'Workbench')[0].props.filters

    // « story » était cochée ; cocher « bug » publie la liste à l'ordre du
    // panneau, pas celui du clic.
    const { caisse } = cliquerCaseFiltre(brut, queue, 'Type', 0)
    caisse.props.onChange()
    spy.geste('filter.type', 'bug,story')
  } finally {
    spy.restore()
  }
})

test('décocher la dernière case vide la dimension, sans détail publié', () => {
  const spy = espionUsage()
  try {
    const { api, ctx, registered, queue } = charger(
      undefined,
      [
        EMPTY_BAR,
        dashboardView(DASH_MISSIONS),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: ['bug'] },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const vueNode = findAll(tree, 'MissionsView')[0]
    const vueOut = vueNode.fn({ ...vueNode.props, children: vueNode.children })
    const brut = findAll(vueOut, 'Workbench')[0].props.filters

    const { caisse } = cliquerCaseFiltre(brut, queue, 'Type', 0)
    // La barre reçoit null ; le relevé nomme le geste sans détail, comme pour
    // toute dimension remise à zéro.
    caisse.props.onChange()
    spy.geste('filter.type', undefined)
  } finally {
    spy.restore()
  }
})

test('une mission qui dort est signalée, sa ligne le dit aussi', () => {
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], { now: DASH_NOW })

  const rows = findAll(tree, 'button').filter((button) => button.props['data-state'] !== undefined)
  const quiet = rows.filter((button) => button.props['aria-label'].includes('not updated for a week'))
  // Les widgets : MIS-1 dans Bugs (9 j), MIS-3 dans Stories (11 j). Puis
  // l'en-cours : MIS-3 (11 j), MIS-4 (4 j) ; la file : MIS-1 (9 j), MIS-2 (1 j),
  // MIS-5 (6 j).
  assert.deepEqual(quiet.map((button) => button.props['aria-label'].split(' ')[0]), ['MIS-1', 'MIS-3', 'MIS-3', 'MIS-1'])

  const ages = findAll(tree, 'span').filter((span) => span.props.className === 'missions-rowage')
  assert.deepEqual(ages.map((span) => span.props['data-quiet']), ['true', 'false', 'true', 'false', 'false', 'true', 'false', 'true', 'false', 'false'])
})

test('chaque carte dit à quoi elle sert, sous son titre', () => {
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], { now: DASH_NOW })
  const subs = findAll(tree, 'p').filter((node) => node.props.className === 'missions-card-sub')

  assert.deepEqual(subs.map(textOf), [
    'Unresolved, not ready to ship. Oldest first.',
    'Urgent or high, not ready to ship. Oldest first.',
    'Started, not shipped.',
    'Waiting on your next move, most urgent first.',
  ])
  // « sous le titre » : la ligne vient juste après l'en-tête, pas au bas de la carte.
  for (const card of findAll(tree, 'article')) {
    const line = card.children.findIndex((child) => child?.props?.className === 'missions-card-sub')
    assert.equal(line, 1, 'la ligne se place entre l’en-tête et le corps')
    assert.equal(card.children[0].type, 'header')
  }
  assert.match(SOURCE, /^\.missions-card-sub \{/m, 'la règle de style est présente')
})

test('sans mission, le dashboard rend son état vide', () => {
  // Le premier mount n'a rien à montrer : la section garde son cadre et son
  // texte, plutôt qu'une grille vide ou une erreur.
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView([]), 'dashboard'], { now: DASH_NOW })

  assert.equal(findAll(tree, 'article').length, 0)
  assert.match(textOf(tree), /No mission is assigned to you yet\./)
  assert.equal(findAll(tree, 'div').filter((div) => div.props.className === 'missions-dash-empty').length, 1)
})

test('les widgets sans ligne disent ce qui manque, sans lien', () => {
  const missions = [
    { key: 'S-1', title: 'story normale', state: 'ready', type: 'story', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-01T12:00:00Z' },
  ]
  const { tree } = renderDashboard([EMPTY_BAR, dashboardView(missions), 'dashboard'], { now: DASH_NOW })
  const [bugs, stories] = findAll(tree, 'article')

  assert.match(textOf(bugs), /No unblocked bug before its release\./)
  assert.match(textOf(stories), /No unblocked high-priority story before its release\./)
  assert.equal(findAll(tree, 'button').filter((button) => textOf(button).includes('View all')).length, 0)
})

test('un chargement sans donnée rend le loader, un refresh garde les lignes', () => {
  const cold = renderDashboard([EMPTY_BAR, dashboardView([], true), 'dashboard'], { now: DASH_NOW })
  assert.equal(findAll(cold.tree, 'div').filter((div) => div.props.className === 'missions-loader').length, 1)

  // Un refresh lancé depuis un autre onglet ne doit pas vider le dashboard.
  const warm = renderDashboard([EMPTY_BAR, dashboardView(DASH_MISSIONS, true), 'dashboard'], { now: DASH_NOW })
  assert.equal(findAll(warm.tree, 'div').filter((div) => div.props.className === 'missions-loader').length, 0)
  assert.equal(findAll(warm.tree, 'button').filter((button) => button.props['data-state'] !== undefined).length, 10)
})

test('chaque volet garde la famille missions-drawer et son titre', () => {
  // Given la fiche d'une mission, que le panneau monte dans son volet droit,
  // et celui d'un dépôt, qui garde son propre panneau.
  const { tree: fiche } = monterVolet()
  const volet = findAll(fiche, 'aside')[0]
  const depot = findAll(voletDepot(REPO_SCAN.repositories[0]).inner, 'aside')[0]
  const cas = [
    [volet, MISSION.title],
    [depot, REPO_SCAN.repositories[0].name],
  ]

  // Then chaque volet garde la classe commune et son titre, l'un après l'autre.
  for (const [aside, titre] of cas) {
    assert.ok(aside, 'le volet est monté')
    assert.match(aside.props.className, /(^|\s)missions-drawer(\s|$)/)
    assert.equal(textOf(findAll(aside, 'h2')[0]), titre)
  }

  // Then la fiche n'est plus rendue dans l'arbre : le panneau la tient seul.
  const arbre = monterVolet().workbench
  assert.equal(findAll(arbre, 'aside').length, 0)
  assert.equal(findAll(arbre, 'MissionDrawer').length, 0)
})

test('le volet est monté dans les quatre autres onglets, et pas sous Settings', () => {
  // Given chaque onglet du panneau, monté au repos, sans mission choisie.
  const onglets = ['dashboard', 'missions', 'done', 'repositories']
  const vide = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
  const etats = (onglet) => [
    EMPTY_BAR, vide, onglet, '', { ...EMPTY_BAR.filters }, null, 'default', null,
    EMPTY_BAR, vide, '', { ...EMPTY_BAR.filters, state: ['done'] }, 0, 'usage', 0, { loading: true, data: null, error: null }, null,
  ]

  for (const onglet of onglets) {
    // Then l'onglet monte un volet et un seul, dans la famille des volets.
    const tree = monter(etats(onglet))
    const asides = findAll(tree, 'aside')
    assert.equal(asides.length, 1, `${onglet} : un volet et un seul`)
    assert.match(asides[0].props.className, /(^|\s)missions-drawer(\s|$)/, `${onglet} : la famille du volet`)

    // Then chaque volet dit ce qu'il attend : la fiche d'un dépôt, sinon celle
    // d'une mission.
    if (onglet === 'repositories') {
      assert.equal(asides[0].props['aria-label'], 'Repository details')
      assert.equal(textOf(asides[0]), 'Select a repository to see its remote, its upstream and its last commits.')
    } else {
      assert.equal(asides[0].props['aria-label'], 'Mission details')
      assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')
      assert.equal(textOf(asides[0]), 'Select a mission to see its details and act on it.')
    }

    // Then le corps passe en premier et le volet occupe la seconde place.
    const contenu = findAll(tree, 'div').find((node) => node.props.className === 'missions-content')
    assert.ok(contenu, `${onglet} : missions-content est monté`)
    const enfants = contenu.children.filter((enfant) => enfant !== null && enfant !== undefined)
    assert.equal(enfants.length, 2, `${onglet} : le corps et son volet`)
    assert.equal(enfants[0].props.className, 'missions-body')
    assert.equal(enfants[1].props['aria-label'], asides[0].props['aria-label'])
  }

  // Then sous Settings, aucun volet : le corps reste seul et gagne les 380 px.
  const settings = monter(etats('settings'))
  assert.equal(findAll(settings, 'aside').length, 0, 'Settings ne monte aucun volet')
  assert.doesNotMatch(textOf(settings), /Select a mission to see its details/)
  const contenu = findAll(settings, 'div').find((node) => node.props.className === 'missions-content')
  const enfants = contenu.children.filter((enfant) => enfant !== null && enfant !== undefined)
  assert.equal(enfants.length, 1, 'le corps seul')
  assert.equal(enfants[0].props.className, 'missions-body')
})

test('le volet vide garde la classe et l’invitation de Done', () => {
  // Given le panneau monté sur Missions sans sélection.
  const tree = monter([EMPTY_BAR, dashboardView([]), 'missions'])

  // Then le volet est celui de Done, à la classe et au texte près.
  const volet = findAll(tree, 'aside')[0]
  assert.equal(volet.props.className, 'missions-drawer missions-drawer--empty')
  assert.equal(volet.props['aria-label'], 'Mission details')
  assert.equal(textOf(volet), 'Select a mission to see its details and act on it.')

  // Then son centrage et son filet viennent de la règle du volet vide, et la
  // peau papier garde son filet plus épais et son encre 3.
  assert.match(regle('.missions-drawer--empty'), /justify-content: center/)
  assert.match(regle('.missions-drawer--empty'), /align-items: center/)
  assert.match(regle('.missions-drawer--empty'), /border-left: 1px dashed/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer--empty \{ border-left: 1\.5px dashed var\(--skin-line-strong\); \}/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer-hint \{ color: var\(--skin-ink-3\); \}/)
})

test('le Dashboard monte son digest et un volet vide, jamais une fiche', () => {
  // Given le panneau monté sur le dashboard, avec des missions ouvertes.
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'])

  // Then le digest est là, et le volet droit reste monté, vide : le Dashboard
  // pleine largeur de MIS-206 est retourné par MIS-11.
  assert.equal(findAll(tree, 'DashboardView').length, 1)
  assert.doesNotMatch(JSON.stringify(tree), /DashboardQueue/)
  const asides = findAll(tree, 'aside')
  assert.equal(asides.length, 1, 'un volet vide et un seul')
  assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')
  assert.equal(asides[0].props['aria-label'], 'Mission details')
  assert.equal(textOf(asides[0]), 'Select a mission to see its details and act on it.')

  // Then le volet ne dépend pas des lignes : un Dashboard sans mission garde
  // le même volet, au lieu de rétrécir à zéro.
  const vide = monter([EMPTY_BAR, dashboardView([]), 'dashboard'])
  assert.equal(findAll(vide, 'aside').length, 1)
})

test('sous le Dashboard, missions-content porte le corps puis son volet vide', () => {
  // Given le panneau monté sur le dashboard.
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'])

  // Then missions-content porte deux enfants, le corps puis le volet vide, et
  // le corps garde la largeur restante.
  const contenu = findAll(tree, 'div').find((node) => node.props.className === 'missions-content')
  assert.ok(contenu, 'missions-content est monté')
  const enfants = contenu.children.filter((enfant) => enfant !== null && enfant !== undefined)
  assert.equal(enfants.length, 2)
  assert.equal(enfants[0].props.className, 'missions-body')
  assert.equal(enfants[1].props['aria-label'], 'Mission details')
  assert.match(regle('.missions-body'), /flex: 1/)
  assert.match(regle('.missions-body'), /min-width: 0/)

  // Then les deux colonnes tiennent : le volet a sa largeur fixe et aucune
  // règle ne le cache.
  assert.match(regle('.missions-content'), /display: flex/)
  assert.match(regle('.missions-drawer'), /flex: none/)
  assert.match(regle('.missions-drawer'), /width: 380px/)
  assert.match(regle('.missions-drawer'), /max-width: 46%/)
  assert.doesNotMatch(SOURCE, /\.missions-drawer[^{}]*\{[^}]*display: none/)
})

test('une mission choisie ne monte pas sa fiche sous le Dashboard', () => {
  // Given la même mission choisie, sous le Dashboard puis sous Missions.
  const surDashboard = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard', '', EMPTY_BAR.filters, MISSION])
  const surMissions = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions', '', EMPTY_BAR.filters, MISSION])

  // Then le Dashboard garde son volet vide : la fiche ne s'invite pas dans un
  // onglet qui ne la porte pas.
  assert.equal(findAll(surDashboard, 'MissionDrawer').length, 0)
  const asides = findAll(surDashboard, 'aside')
  assert.equal(asides.length, 1)
  assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')

  // Then Missions monte la fiche choisie dans le volet, une seule fois.
  const fiche = findAll(surMissions, 'MissionDrawer')
  assert.equal(fiche.length, 1, 'la fiche de la mission choisie est rendue une fois')
  const contenu = findAll(surMissions, 'div').find((node) => node.props.className === 'missions-content')
  const enfants = contenu.children.filter((enfant) => enfant !== null && enfant !== undefined)
  assert.equal(enfants.length, 2, 'le corps et son volet')
  assert.equal(enfants[1].type, 'MissionDrawer')
  assert.equal(enfants[1].props.mission.key, MISSION.key)

  // Then au repos, le volet vide reste : la largeur ne revient pas au corps.
  const repos = findAll(monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions']), 'div')
    .find((node) => node.props.className === 'missions-content')
  const seuls = repos.children.filter((enfant) => enfant !== null && enfant !== undefined)
  assert.equal(seuls.length, 2)
  assert.equal(seuls[0].props.className, 'missions-body')
  assert.equal(seuls[1].props.className, 'missions-drawer missions-drawer--empty')
})

test('fermer la fiche laisse le volet vide et la largeur au volet', () => {
  // Given le panneau monté sur une mission choisie, dont le volet porte la
  // fermeture que le panneau lui a passée.
  const panneau = [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions', '', EMPTY_BAR.filters, MISSION]
  const { api, ctx, registered, queue, resetHooks } = charger(undefined, [...panneau])
  api.apply(ctx)
  const ouvert = registered.main({})
  assert.equal(findAll(ouvert, 'MissionDrawer').length, 1)

  // When la fiche demande sa fermeture par son `onClose`.
  findAll(ouvert, 'MissionDrawer')[0].props.onClose()
  resetHooks()
  queue.length = 0
  queue.push(...panneau)
  const ferme = registered.main({})

  // Then le volet reste monté, vide, à sa largeur : la liste ne reprend pas la
  // moitié droite que MIS-220 lui rendait à la fermeture.
  assert.equal(findAll(ferme, 'MissionDrawer').length, 0)
  const asides = findAll(ferme, 'aside')
  assert.equal(asides.length, 1, 'le volet reste monté après la fermeture')
  assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')
  const contenu = findAll(ferme, 'div').find((node) => node.props.className === 'missions-content')
  const enfants = contenu.children.filter((enfant) => enfant !== null && enfant !== undefined)
  assert.equal(enfants.length, 2, 'le corps et son volet vide')
  assert.equal(enfants[1].props['aria-label'], 'Mission details')
})

test('Settings monte ses trois sections sans volet', () => {
  // Given Settings ouvert sur Usage, que le panneau monte dans son corps.
  const { tree } = monterUsage()
  const settings = renderTree(findAll(tree, 'SettingsView')[0])
  const nav = findAll(settings, 'div').find((node) => node.props.className === 'missions-settings-nav')
  assert.ok(nav, 'la navigation de Settings est montée')

  // Then les trois vues sont offertes, dans l'ordre, et une seule est montée.
  const onglets = findAll(nav, 'button').map((node) => node.props['aria-controls'])
  assert.deepEqual(onglets, [
    'missions-settings-panel-usage',
    'missions-settings-panel-workflows',
    'missions-settings-panel-playbook',
  ])
  const panneau = findAll(settings, 'section').find((node) => node.props.className === 'missions-settings-panel')
  assert.equal(panneau.props['data-section'], 'usage')

  // Then aucun volet droit sous Settings, quelle que soit la section montée :
  // la largeur revient au corps, et la mission garde sa fiche ailleurs.
  for (const section of ['usage', 'workflows', 'playbook']) {
    const arbre = monterSection(section)
    assert.equal(findAll(arbre, 'aside').length, 0, `${section} : aucun volet`)
    assert.doesNotMatch(textOf(arbre), /Select a mission to see its details and act on it\./)
  }

  // Then une fiche choisie ne s'ouvre pas sous Settings.
  const { tree: choisi } = monterUsage(USAGE_LOADED, MISSION)
  assert.equal(findAll(choisi, 'MissionDrawer').length, 0)
  assert.equal(findAll(choisi, 'aside').length, 0)
})

test('Settings replie le parcours du Playbook sous 820 px de panneau', () => {
  // Given la query de conteneur posée sur le panneau de Settings, et non sur
  // la fenêtre : un panneau étroit dans une large fenêtre doit se replier.
  assert.match(regle('.missions-settings-panel'), /container-type: inline-size/)

  // Then Workflows garde son seuil de 560 px, sans règle du Playbook.
  const petit = SOURCE.match(/@container \(max-width: 560px\) \{\n([\s\S]*?)\n\}/)
  assert.ok(petit, 'la query de conteneur de Workflows est déclarée')
  assert.match(petit[1], /\.wf-layout \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  assert.match(petit[1], /\.wf-list \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  assert.match(petit[1], /\.wf-prop code, \.wf-pick-title \{ overflow-wrap: anywhere; \}/)
  assert.doesNotMatch(petit[1], /\.pb-/, 'le Playbook a son propre seuil')

  // Then sous 820 px, le rail se replie en pastilles sans états ni comptes et
  // l'en-tête s'empile.
  const large = SOURCE.match(/@container \(max-width: 820px\) \{\n([\s\S]*?)\n\}/)
  assert.ok(large, 'la query de conteneur du Playbook est déclarée')
  assert.match(large[1], /\.pb-path-layout \{ grid-template-columns: minmax\(0, 1fr\); gap: 12px; \}/)
  assert.match(large[1], /\.pb-steps \{ flex-direction: row; flex-wrap: wrap; gap: 6px; flex: 1; min-width: 0; \}/)
  assert.match(large[1], /\.pb-step \{ display: flex; align-items: center; gap: 7px; width: auto; padding: 5px 9px 5px 6px; border: 1px solid var\(--dsw-alias-border-l2, rgba\(0,0,0,\.10\)\); border-radius: 999px;/)
  assert.match(large[1], /\.pb-step-states, \.pb-step-lines \{ display: none; \}/)
  assert.match(large[1], /\.pb-page-head \{ flex-direction: column; gap: 10px; \}/)
  assert.match(large[1], /\.pb-page-actions \{ align-self: flex-start; justify-content: flex-start; padding-top: 0; \}/)

  // Then la query de 820 px passe après les règles de base et après celle de
  // 560 px, sinon la règle de base l'emporterait à spécificité égale.
  const at = SOURCE.lastIndexOf('@container (max-width: 820px)')
  assert.ok(at > SOURCE.indexOf('.pb-path-layout {'), 'la query suit la règle de base du Playbook')
  assert.ok(at > SOURCE.indexOf('@container (max-width: 560px)'), 'la query suit celle de Workflows')

  // Then l'éditeur compte ses marges dans sa largeur : à 100 % plus 26 px de
  // padding et de filet, il pousserait le panneau étroit au-delà de son
  // clientWidth.
  assert.match(regle('.pb-text'), /box-sizing: border-box/)

  // Then le palier viewport de 860 px reste : il gère la fenêtre, la query
  // gère le panneau.
  assert.match(SOURCE, /@media \(max-width: 860px\) \{/)
  assert.match(SOURCE, /@media \(max-width: 900px\) \{[\s\S]*?\.wf-layout/)
})

test('une barre héritée garde sa recherche et ses filtres, sans son tri', () => {
  const reads = []
  // Given une session d'avant MIS-18 : la barre y porte encore `sort`.
  const barre = {
    query: 'panneau', type: 'bug', state: 'ready', epic: 'Workspace',
    priority: 'urgent', project: 'missions', missing: 'any', sort: 'points',
  }
  const session = {
    getItem: (key) => {
      reads.push(key)
      // `missions.tab` garde le nom de l'onglet tel quel ; la barre, son JSON.
      if (key === 'missions.tab') return 'missions'
      if (key === 'missions.filters') return JSON.stringify(barre)
      return null
    },
    setItem: () => {},
    removeItem: () => {},
  }

  // When le panneau monte sur cette session.
  const { api, ctx, registered } = charger(undefined, [], session)
  api.apply(ctx)
  let tree = null
  assert.doesNotThrow(() => { tree = registered.main({}) })

  // Then elle reprend la recherche et les filtres, et le tri qu'elle ignore ne
  // casse rien : la barre ne rend plus de select de tri.
  const vue = findAll(tree, 'MissionsView')[0]
  assert.ok(vue, 'l’onglet Missions est monté')
  assert.equal(vue.props.query, 'panneau')
  assert.deepEqual(vue.props.filters, {
    type: ['bug'], state: ['ready'], epic: ['Workspace'],
    priority: ['urgent'], project: ['missions'], missing: 'any',
  })
  const select = findAll(vue, 'select').find((node) => /^Filter by /.test(node.props['aria-label'] ?? ''))
  assert.equal(select, undefined, 'aucun select de tri n’est rendu')
  assert.doesNotMatch(textOf(vue), /Filter by sort/)

  // Trois lectures au montage, dans cet ordre : la barre ouverte, l'onglet,
  // puis la barre de Done. Le montage reprend la session telle qu'elle a été
  // laissée, sans jamais mélanger les deux périmètres.
  assert.deepEqual(reads, ['missions.filters', 'missions.tab', 'missions.filters.done'])
})

test('une barre corrompue ou un stockage en panne ne casse pas le montage', () => {
  const sessions = [
    { getItem: () => 'pas du json', setItem: () => {}, removeItem: () => {} },
    { getItem: () => { throw new Error('blocked') }, setItem: () => {}, removeItem: () => {} },
    {},
    undefined,
  ]
  for (const session of sessions) {
    const { api, ctx, registered } = charger(undefined, [], session)
    api.apply(ctx)
    assert.doesNotThrow(() => registered.main({}), 'montage avec un stockage dégradé')
  }
})

test('la barre est restaurée au montage et réécrite à chaque changement', () => {
  // La barre vit dans la session : une seule clé, lue au montage, réécrite par
  // l'effet dès que la recherche, un filtre ou le tri change.
  assert.match(SOURCE, /FILTERS_KEY = 'missions\.filters'/)
  assert.match(SOURCE, /DONE_FILTERS_KEY = 'missions\.filters\.done'/)
  assert.match(SOURCE, /function filterStorage\(\) \{\s+try \{\s+return typeof sessionStorage === 'undefined' \? null : sessionStorage/)
  assert.match(SOURCE, /const \[restored\] = React\.useState\(\(\) => filterBarState\(readFilterSnapshot\(filterStorage\(\)\)\)\)/)
  assert.match(SOURCE, /const \[query, setQuery\] = React\.useState\(restored\.query\)/)
  assert.match(SOURCE, /const \[filters, setFilters\] = React\.useState\(restored\.filters\)/)
  // Le tri a quitté la barre : plus d'état de tri, et plus de tri dans la session.
  assert.doesNotMatch(SOURCE, /const \[sort, setSort\]/)
  assert.doesNotMatch(SOURCE, /sort: restored\.sort/)
  // Done a sa propre clé, relue avec son périmètre.
  assert.match(SOURCE, /const \[doneRestored\] = React\.useState\(\(\) => filterBarState\(readFilterSnapshot\(filterStorage\(\), DONE_FILTERS_KEY, \{ allowDone: true \}\), \{ allowDone: true \}\)\)/)
  assert.match(SOURCE, /const \[doneFilters, setDoneFilters\] = React\.useState\(\{ \.\.\.doneRestored\.filters, state: \['done'\] \}\)/)
  assert.match(SOURCE, /writeFilterSnapshot\(filterStorage\(\), \{ query, filters \}\)/)
  assert.doesNotMatch(SOURCE, /writeFilterSnapshot\(filterStorage\(\), \{ query, filters, sort \}\)/)
  assert.match(SOURCE, /writeFilterSnapshot\(filterStorage\(\), \{ query: doneQuery, filters: doneFilters \}, DONE_FILTERS_KEY, \{ allowDone: true \}\)/)
  assert.match(SOURCE, /\}, \[query, filters\]\)/)
  assert.doesNotMatch(SOURCE, /\}, \[query, filters, sort\]\)/)
  // `Clear` rend un objet neuf : il vide les filtres sans partager l'état vide,
  // et garde le statut fixé de Done dans son propre périmètre.
  assert.match(SOURCE, /if \(doneTab\) setDoneFilters\(\{ \.\.\.EMPTY_FILTERS, state: \['done'\] \}\)/)
  assert.match(SOURCE, /else setFilters\(\{ \.\.\.EMPTY_FILTERS \}\)/)
  // Aucune clé de barre dans localStorage : elle ne survit pas à l'app.
  assert.doesNotMatch(SOURCE, /localStorage\.(?:get|set)Item\(FILTERS_KEY/)
})


test('la barre ouvre Settings sur la section stockée, et Workflows y monte l’éditeur', () => {
  const session = memorySession({ 'missions.tab': 'workflows' })
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)

  // La barre ne porte plus Workflows : un onglet Settings s'ouvre sur sa section.
  assert.equal(findAll(tree, 'SettingsView').length, 1, 'l’onglet Settings porte la vue à deux volets')
  assert.equal(findAll(tree, 'WorkflowsView').length, 1, 'la section Workflows porte l’éditeur de parcours')
  assert.equal(findAll(tree, 'MissionsView').length, 0)
  assert.equal(findAll(tree, 'MissionDrawer').length, 0, 'aucune mission n’a de tiroir sous Settings')
  assert.match(textOf(tree), /Settings/)

  // La navigation nomme les deux sections, chacune devant son icône, et la
  // section restaurée est la sélectionnée.
  const settings = renderTree(findAll(tree, 'SettingsView')[0])
  const nav = findAll(settings, 'button').filter((node) => node.props.className === 'missions-settings-tab')
  assert.deepEqual(nav.map((node) => textOf(node)), ['Usage', 'Workflows', 'Playbook'])
  assert.equal(nav[1].props['aria-selected'], 'true', 'la section stockée est la sélectionnée')
  assert.equal(nav[0].props['aria-selected'], 'false')
  assert.equal(findAll(settings, 'svg').filter((node) => /missions-tab-icon-/.test(node.props.className ?? '')).length >= 2, true)

  // Rendue pour de vrai, la section dit ce qu'elle attend avant la première
  // réponse du serveur.
  const inner = renderTree(findAll(tree, 'WorkflowsView')[0])
  assert.match(textOf(inner), /Chargement du parcours…/)
  assert.equal(findAll(inner, 'svg').length, 0, 'aucun graphe tant que le modèle n’est pas là')
})

test('l’éditeur demande le parcours au serveur et garde l’étape ouverte', async () => {
  // L'effet de chargement est collecté, pas exécuté : le test l'appelle lui-même
  // avec un `fetch` de circonstance, et lit la requête qui part vraiment.
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    appels.push({ url, options })
    return { json: async () => ({ workflows: [], writers: ['demandeur', 'session', 'outil'], states: ['to-refine'] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows', 'missions.workflow-step': 'review' })
    const { api, ctx, registered, effects } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    // Les effets du panneau (dont son rafraîchissement de 60 s) ne sont pas
    // joués : seuls ceux que la vue de l'onglet arme en se montant le sont.
    const avant = effects.length
    renderTree(findAll(tree, 'WorkflowsView')[0])
    for (const effect of effects.slice(avant)) effect.fn()

    assert.equal(appels[0]?.url, 'missions/api/workflows')
    assert.equal(appels[0]?.options?.headers?.accept, 'application/json')
    // L'étape laissée ouverte se réécrit telle quelle : la session la retrouve.
    assert.equal(session.entries.get('missions.workflow-step'), 'review')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le graphe a ses règles : nœuds, sélection, retour en pointillé', () => {
  assert.match(regle('.wf-node'), /stroke-width: 1/)
  assert.match(regle('.wf-node--geste'), /cursor: pointer/)
  assert.match(regle('.wf-node--selected'), /stroke-width: 2/)
  assert.match(regle('.wf-link--back'), /stroke-dasharray/)
  assert.match(regle('.wf-canvas-wrap'), /overflow: auto/)
  assert.match(regle('.wf-layout'), /grid-template-columns: minmax\(0, 1fr\) 300px/)
  // Le graphe reprend le vocabulaire visuel du panneau : les variables du
  // thème, pas des couleurs figées — le thème manga suit sans règle de plus.
  assert.match(regle('.wf-card'), /border-radius: 12px/)
})

test('les onglets Informations et Graphe ont leurs règles', () => {
  assert.match(regle('.wf-tabs'), /display: flex/)
  assert.match(regle('.wf-tab--active'), /font-weight: 600/)
  assert.match(regle('.wf-panel'), /border-radius: 12px/)
  assert.match(regle('.wf-panel-head'), /justify-content: space-between/)
  // La règle doit commencer une ligne : un préfixe de concaténation la rendait
  // invalide pour le navigateur, qui la jetait silencieusement.
  assert.match(SOURCE, /\n\.wf-detail-head \{ display: flex/, 'la règle de la tête de détail est intacte')
})

test('les deux onglets se lisent et se choisissent', () => {
  const { rendered, setters } = montrerWorkflows([workflowEntry()], { tab: 'infos' })
  const liste = findAll(rendered, 'div').find((node) => node.props.role === 'tablist')
  assert.ok(liste, 'la barre d’onglets a son rôle')
  const onglets = findAll(rendered, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(onglets.map((node) => textOf(node)), ['Informations', 'Graphe'])
  assert.equal(onglets[0].props['aria-selected'], 'true')
  assert.equal(onglets[1].props['aria-selected'], 'false')

  onglets[1].props.onClick()
  assert.equal(setters.at(-1), 'graphe', 'le clic bascule l’onglet')
})

test('la carte dit la description, à défaut le résumé', () => {
  const decrit = workflowEntry({ description: 'Les incidents qui restent à traiter.' })
  const { rendered } = montrerWorkflows([decrit])
  const carte = findAll(rendered, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.match(textOf(carte), /Les incidents qui restent à traiter\./)
  assert.doesNotMatch(textOf(carte), /Comprendre le ticket/, 'la description prend la place du résumé')

  const sansDescription = montrerWorkflows([workflowEntry()]).rendered
  const repliee = findAll(sansDescription, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.match(textOf(repliee), /Comprendre le ticket/, 'sans description, la carte garde son résumé')
})

test('Informations montre la clé et le document, jamais en champ de saisie', () => {
  const { rendered } = montrerWorkflows([workflowEntry()], { tab: 'infos' })
  const codes = findAll(rendered, 'code').map(textOf)
  assert.ok(codes.includes('cadrage'), 'la clé se lit')
  assert.ok(codes.includes('workflows/cadrage.md'), 'le document se lit')
  const valeurs = findAll(rendered, 'input').map((node) => node.props.value)
  assert.equal(valeurs.includes('cadrage'), false, 'la clé ne s’édite pas')
  assert.equal(valeurs.includes('workflows/cadrage.md'), false, 'le document ne s’édite pas')
  assert.match(textOf(rendered), /déduisent du titre/, 'le panneau dit d’où ils viennent')
})

test('un brouillon sale refuse d’ouvrir la création', () => {
  const { rendered, setters } = montrerWorkflows([workflowEntry()], {
    tab: 'infos',
    draft: { ...modelOf(workflowEntry()), title: 'Cadrage retouché' },
  })
  findAll(rendered, 'button').find((node) => textOf(node) === 'Nouveau workflow').props.onClick()
  assert.equal(setters.some((value) => value?.kind === 'error' && /d’abord/.test(value.message)), true, 'le panneau demande d’enregistrer ou d’annuler')
})

test('les formulaires empilent leurs champs sur une colonne', () => {
  assert.match(regle('.wf-form'), /grid-template-columns: minmax\(0, 1fr\)/)
  assert.match(regle('.wf-form-actions'), /grid-column: 1 \/ -1/)
  assert.doesNotMatch(SOURCE, /@media \(max-width: 640px\) \{[\s\S]*?\.wf-form \{/, 'le média ne répète plus la grille')
})

test('la liste, le volet et le canevas gardent leurs règles de repli', () => {
  assert.match(regle('.wf-list'), /grid-template-columns: repeat\(auto-fill, minmax\(240px, 1fr\)\)/)
  assert.match(SOURCE, /@media \(max-width: 900px\) \{\s*\.wf-layout \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  assert.match(regle('.wf-canvas-wrap'), /overflow: auto/)
  assert.match(regle('.missions-body'), /overflow: auto/)
})

test('le losange du choix se dessine, montre les conditions entières et ouvre le geste', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const session = memorySession({ 'missions.tab': 'workflows' })
  const { api, ctx, registered, queue, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const tree = registered.main({})
  const vue = findAll(tree, 'WorkflowsView')[0]
  assert.ok(vue, 'l’onglet Workflows est monté')

  // Premier rendu : le vrai graphe de la revue, sans sélection.
  queue.push(...workflowStates(review))
  const graph = renderTree(vue)
  const diamonds = findAll(graph, 'polygon').filter((node) => /wf-node--decision/.test(node.props.className ?? ''))
  assert.equal(diamonds.length, 2, '« verifier-perimetre » et « decider » portent un losange')

  const labels = findAll(graph, 'text').filter((node) => /wf-link-label--forward/.test(node.props.className ?? ''))
  const texts = labels.map((node) => textOf(node))
  assert.ok(texts.includes('tout est conforme'))
  assert.ok(texts.includes("un critère n'a pas de scénario"), 'la condition longue s’affiche entière')
  assert.ok(texts.includes('la PR sort du périmètre'))
  assert.equal(texts.some((text) => text.includes('…')), false, 'aucune étiquette n’est tronquée')

  // Un clic sur le losange choisit le geste qu'il représente.
  const group = findAll(graph, 'g').find((node) => node.props.key === 'decision-decider')
  assert.ok(group, 'le losange de « decider » est cliquable')
  group.props.onClick()
  assert.deepEqual(setters.slice(-3), ['decider', 'graphe', null], 'le clic ouvre le geste et bascule sur Graphe')

  // Avec ce choix, la carte « Geste » s’ouvre et le losange se marque.
  queue.push(...workflowStates(review, 'decider'))
  const chosen = renderTree(vue)
  const titles = findAll(chosen, 'div').filter((node) => node.props.className === 'wf-card-title')
  assert.equal(textOf(titles[0]), 'Geste')
  const marked = findAll(chosen, 'polygon').filter((node) => /wf-node--decision/.test(node.props.className ?? '') && /wf-node--selected/.test(node.props.className ?? ''))
  assert.equal(marked.length, 1, 'le losange du geste choisi se marque')
})

test('Enregistrer envoie le modèle, et la réponse du serveur remplace le brouillon', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    appels.push({ url, options })
    return {
      ok: true,
      json: async () => ({ workflow: 'review', file: 'workflows/model/review.yml', entry: review, errors: [], orphanSections: [], headings: review.headings }),
    }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    queue.push(...workflowPanelStates(review))
    const inner = renderTree(findAll(tree, 'WorkflowsView')[0])
    appels.length = 0

    const enregistrer = findAll(inner, 'button').find((node) => textOf(node) === 'Enregistrer')
    enregistrer.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Le fichier est écrit par la route d'hôte : le panneau envoie le modèle
    // entier et ne juge rien lui-même.
    const envoi = appels.find((appel) => appel.url === 'missions/api/workflows/model')
    assert.equal(envoi?.options?.method, 'POST')
    const corps = JSON.parse(envoi.options.body)
    assert.equal(corps.workflow, 'review')
    assert.equal(corps.model.nodes.length, review.nodes.length)
    assert.equal(setters.some((value) => value?.kind === 'ok' && value.message === 'Enregistré — workflows/model/review.yml'), true)
    assert.equal(setters.some((value) => value?.workflow === 'review' && value?.title === review.title), true, 'la réponse du serveur redevient la liste')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('Annuler rend le brouillon au dernier état lu, sans rien envoyer', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const vraiFetch = globalThis.fetch
  const appels = []
  globalThis.fetch = async (url, options) => {
    appels.push({ url, options })
    return { ok: true, json: async () => ({ workflows: [review], writers: ['session'], states: [] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    queue.push(...workflowPanelStates(review))
    const inner = renderTree(findAll(tree, 'WorkflowsView')[0])

    const annuler = findAll(inner, 'button').find((node) => textOf(node) === 'Annuler')
    annuler.props.onClick()

    const rendu = setters.filter((value) => value && value.workflow === 'review').at(-1)
    assert.equal(rendu?.nodes.length, review.nodes.length, 'le brouillon revient à la lecture du serveur')
    assert.equal(setters.some((value) => value?.kind === 'ok' && value.message === 'Modifications annulées.'), true)
    assert.equal(appels.length, 0, 'Annuler n’écrit rien')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('Recharger redemande la liste au serveur', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const vraiFetch = globalThis.fetch
  const appels = []
  globalThis.fetch = async (url, options) => {
    appels.push({ url, options })
    return { ok: true, json: async () => ({ workflows: [review], writers: ['session'], states: [] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    queue.push(...workflowPanelStates(review))
    const inner = renderTree(findAll(tree, 'WorkflowsView')[0])
    appels.length = 0

    findAll(inner, 'button').find((node) => textOf(node) === 'Recharger').props.onClick()
    await Promise.resolve()

    assert.equal(appels.filter((appel) => appel.url === 'missions/api/workflows').length, 1)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('la création ne demande que le titre, la description et le type', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const session = memorySession({ 'missions.tab': 'workflows' })
  const { api, ctx, registered, queue, reset } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const vue = findAll(registered.main({}), 'WorkflowsView')[0]
  queue.push(...workflowPanelStates(review))
  let inner = renderTree(vue)

  findAll(inner, 'button').find((node) => textOf(node) === 'Nouveau workflow').props.onClick()
  reset()
  queue.push(...workflowPanelStates(review, { creating: true }))
  inner = renderTree(vue)
  const form = findAll(inner, 'form')[0]
  assert.ok(form, 'le formulaire de création est ouvert')
  const etiquettes = findAll(form, 'label').map((label) => textOf(findAll(label, 'span')[0]))
  assert.deepEqual(etiquettes, ['Titre', 'Description', 'Type'], 'trois champs, pas un de plus')
  assert.equal(findAll(form, 'input').length, 1, 'le titre seulement : la clé et le document ne se tapent pas')
  const description = findAll(form, 'textarea')[0]
  assert.ok(description, 'la description est un textarea')
  assert.ok(Number(description.props.rows) >= 3, 'trois lignes au moins')
  assert.equal(description.props.maxLength, 280)
  assert.equal(findAll(form, 'select').length, 1, 'seul le type se choisit')
  const versionne = findAll(form, 'button').find((node) => node.props.role === 'switch')
  assert.ok(versionne, 'le switch de versionnement est là')
  assert.equal(versionne.props['aria-checked'], 'true', 'coché par défaut : versionné')
  assert.match(textOf(versionne), /Versionné/)
})

test('la création envoie le titre, la description et le type, jamais la clé', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const vraiFetch = globalThis.fetch
  const appels = []
  globalThis.fetch = async (url, options) => {
    appels.push({ url, options })
    return {
      ok: true,
      json: async () => ({ workflow: 'incidents', file: 'workflows/model/incidents.yml', document: 'workflows/incidents.md', entry: { ...review, workflow: 'incidents' } }),
    }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, reset, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const vue = findAll(registered.main({}), 'WorkflowsView')[0]
    queue.push(...workflowPanelStates(review))
    let inner = renderTree(vue)
    appels.length = 0

    findAll(inner, 'button').find((node) => textOf(node) === 'Nouveau workflow').props.onClick()
    reset()
    queue.push(...workflowPanelStates(review, { creating: true }))
    inner = renderTree(vue)

    const formulaire = findAll(inner, 'form')[0]
    assert.ok(formulaire, 'le dialogue est rendu')
    const champs = findAll(formulaire, 'input')
    const description = findAll(formulaire, 'textarea')[0]

    // Chaque frappe passe par le setter du formulaire : le champ est piloté,
    // pas seulement décoré.
    const avant = setters.length
    champs[0].props.onChange({ target: { value: 'Incidents' } })
    description.props.onChange({ target: { value: 'Les incidents du workspace' } })
    findAll(formulaire, 'select')[0].props.onChange({ target: { value: 'statuts' } })
    // Chaque frappe pose le formulaire puis ses erreurs : le formulaire d'abord.
    const vide = { title: '', description: '', kind: 'etape' }
    const misesAJour = setters.slice(avant).filter((value) => typeof value === 'function')
    const formulaires = [0, 2, 4].map((index) => misesAJour[index](vide))
    assert.equal(formulaires.length, 3, 'chaque champ écrit le formulaire')
    assert.equal(formulaires[0].title, 'Incidents', 'le titre entre dans le formulaire')

    reset()
    queue.push(...workflowPanelStates(review, {
      creating: true,
      form: { title: 'Incidents', description: 'Les incidents du workspace', kind: 'statuts' },
    }))
    inner = renderTree(vue)
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const envoi = appels.find((appel) => appel.options?.method === 'POST')
    assert.ok(envoi, 'la création part vers la route')
    assert.equal(envoi.url, 'missions/api/workflows')
    assert.deepEqual(JSON.parse(envoi.options.body), {
      title: 'Incidents',
      description: 'Les incidents du workspace',
      kind: 'statuts',
      local: false,
    }, 'la clé et le document se déduisent du titre : ils ne partent pas')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('la création refuse un titre vide avant tout envoi', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const vraiFetch = globalThis.fetch
  const appels = []
  globalThis.fetch = async (url, options) => {
    appels.push({ url, options })
    return { ok: true, json: async () => ({ workflows: [review], writers: ['session'], states: [] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, setters, reset } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const vue = findAll(registered.main({}), 'WorkflowsView')[0]
    queue.push(...workflowPanelStates(review))
    let inner = renderTree(vue)
    appels.length = 0

    findAll(inner, 'button').find((node) => textOf(node) === 'Nouveau workflow').props.onClick()
    reset()
    queue.push(...workflowPanelStates(review, { creating: true }))
    inner = renderTree(vue)
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })

    assert.equal(setters.some((value) => value && typeof value === 'object' && value.title === 'Le titre est obligatoire.'), true, 'l’erreur se pose sous le titre')
    assert.equal(appels.filter((appel) => appel.options?.method === 'POST').length, 0, 'rien ne part au serveur')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('les onglets Informations et Graphe se répartissent le panneau', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const session = memorySession({ 'missions.tab': 'workflows' })
  const { api, ctx, registered, queue, reset } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const vue = findAll(registered.main({}), 'WorkflowsView')[0]

  queue.push(...workflowPanelStates(review))
  let inner = renderTree(vue)
  const onglets = findAll(inner, 'button').filter((node) => /wf-tab/.test(node.props.className ?? ''))
  assert.deepEqual(onglets.map((node) => textOf(node)), ['Informations', 'Graphe'])
  assert.equal(onglets[0].props['aria-selected'], 'true')
  assert.ok(findAll(inner, 'svg').some((node) => /wf-canvas/.test(node.props.className ?? '')), 'le canevas reste dessiné : le panneau est docké à côté')
  assert.equal(findAll(inner, 'input').some((node) => node.props.value === review.title), true, 'le titre s’édite dans Informations')
  assert.equal(findAll(inner, 'button').some((node) => textOf(node) === 'Ajouter un geste'), false, 'les gestes se posent dans Graphe, pas dans Informations')

  reset()
  queue.push(...workflowPanelStates(review, { tab: 'graphe' }))
  inner = renderTree(vue)
  assert.ok(findAll(inner, 'svg').some((node) => /wf-canvas/.test(node.props.className ?? '')), 'Graphe garde le canevas')
  assert.ok(findAll(inner, 'button').some((node) => textOf(node) === 'Ajouter un geste'), 'les gestes se posent dans Graphe')
})

test('l’éditeur attend le modèle au lieu de lire un brouillon absent', () => {
  // La régression MIS-102 : entre la réponse du serveur (l'entrée est trouvée)
  // et l'effet qui pose le brouillon, le rendu lisait `draft.entry` et levait —
  // React démontait alors le panneau entier, onglets compris.
  assert.match(SOURCE, /if \(!selected \|\| !draft\) \{/, 'le rendu garde les deux attentes')
  assert.match(SOURCE, /'Chargement du modèle du parcours…'/, 'l’attente du modèle se dit')
  assert.ok(SOURCE.indexOf('if (!selected || !draft) {') < SOURCE.indexOf('draft.entry'), 'le brouillon ne se lit qu’après la garde')
  assert.match(SOURCE, /const ends = endPoints\(draft\)/, 'les extrémités passent par le helper qui tolère l’absence')
})

test('le blocage écrit par la route de l’hôte, jamais vers le tracker', () => {
  // Le panneau n'a pas de jeton : la seule écriture passe par la route hôte.
  assert.match(SOURCE, /missions\/api\/blocked/)
  assert.match(SOURCE, /blocked: next/)
  assert.match(SOURCE, /if \(next && !message\) return/)
})

test('le volet bloque avec un champ de raison et un bouton désarmé sans raison', () => {
  assert.match(SOURCE, /className: 'missions-blocked-input'/)
  // Le bouton reste désarmé tant que la raison est vide : la route exige le
  // texte, le panneau ne laisse pas envoyer un blocage muet.
  assert.match(SOURCE, /disabled: writingBlock \|\| !reason\.trim\(\)/)
  assert.match(regle('.missions-blocked'), /display: grid/)
  assert.match(regle('.missions-blocked-input'), /resize: vertical/)
  assert.match(regle('.missions-panel[data-skin="paper"] .missions-blocked'), /border: 1\.5px solid var\(--skin-ink\)/)
})

test('le volet montre la raison du blocage : auteur, âge, texte et lien', () => {
  const createdAt = new Date(Date.now() - 30 * 60000).toISOString()
  const { tree } = monterVolet({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: {
      state: 'found',
      author: 'slucienvauthier-so',
      body: 'Attente du ticket de données.',
      createdAt,
      url: 'https://github.com/daedalforge/missions/issues/144#issuecomment-9',
    },
  })

  // Le texte du commentaire garde ses retours à la ligne.
  assert.match(SOURCE, /className: 'missions-blocked-reason-text'/)
  assert.match(regle('.missions-blocked-reason-text'), /white-space: pre-wrap/)

  const meta = findAll(tree, 'div').find((node) => node.props.className === 'missions-blocked-reason-meta')
  assert.ok(meta, 'la raison nomme son auteur et son âge')
  assert.equal(textOf(meta), 'slucienvauthier-so · 30 min')

  const text = findAll(tree, 'p').find((node) => node.props.className === 'missions-blocked-reason-text')
  assert.equal(textOf(text), 'Attente du ticket de données.')

  const link = findAll(tree, 'a').find((node) => node.props.className === 'missions-blocked-reason-link')
  assert.ok(link, 'la raison renvoie au commentaire du ticket')
  assert.equal(link.props.href, 'https://github.com/daedalforge/missions/issues/144#issuecomment-9')
  assert.equal(link.props.target, '_blank')
  assert.equal(link.props.rel, 'noreferrer')
  assert.equal(textOf(link), 'Voir le commentaire')

  // La raison remplace l'indice du label seul.
  assert.ok(!textOf(tree).includes('sa raison est en commentaire'))
})

test('une raison sans auteur affiche « Commentaire du ticket »', () => {
  const { tree } = monterVolet({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'found', author: null, body: 'Attente.', createdAt: null, url: null },
  })

  const meta = findAll(tree, 'div').find((node) => node.props.className === 'missions-blocked-reason-meta')
  assert.equal(textOf(meta), 'Commentaire du ticket')
  assert.equal(findAll(tree, 'a').filter((node) => node.props.className === 'missions-blocked-reason-link').length, 0)
})

test('une raison absente ou illisible est dite, sans texte inventé', () => {
  const empty = monterVolet({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'empty', author: null, body: '', createdAt: null, url: null },
  }).tree
  const note = findAll(empty, 'p').find((node) => node.props.className === 'missions-blocked-reason-note')
  assert.equal(textOf(note), "Aucun commentaire sur le ticket : la raison n'y est pas écrite.")
  assert.equal(textOf(empty).includes('Voir le commentaire'), false)

  const unavailable = monterVolet({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'unavailable', author: null, body: '', createdAt: null, url: null },
  }).tree
  const note2 = findAll(unavailable, 'p').find((node) => node.props.className === 'missions-blocked-reason-note')
  assert.equal(textOf(note2), "Raison illisible pour l'instant ; nouvelle tentative au prochain rafraîchissement.")
})

test('une mission non bloquée garde le formulaire et l’indice, sans raison', () => {
  const { tree } = monterVolet()
  assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-blocked-reason').length, 0)
  assert.match(textOf(tree), /Le label `blocked` et sa raison partent dans le tracker/)

  // Une mission bloquée sans raison (ancienne réponse de l'hôte) garde l'indice
  // du label seul plutôt qu'une carte vide.
  const legacy = monterVolet({ ...MISSION, updatedAt: MISSION.updated, blocked: true }).tree
  assert.match(textOf(legacy), /Le label `blocked` est posé sur le ticket ; sa raison est en commentaire\./)
})

test('une mission retenue par une dépendance nomme ses bloqueuses, sans lire de commentaire', () => {
  // Given une mission que retient une seule dépendance, sans le label.
  const { tree } = monterVolet({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: false,
    blockers: [{
      key: 'MIS-44',
      title: 'Contrat de données',
      state: 'in-progress',
      url: 'https://example.atlassian.net/browse/MIS-44',
    }],
  })

  // Then le volet nomme la bloqueuse, son état lisible et son lien.
  assert.match(textOf(tree), /Bloquée par cette mission/)
  const lien = findAll(tree, 'a').find((node) => node.props.className === 'missions-blocked-by-link')
  assert.ok(lien, 'la bloqueuse est un lien vers son ticket')
  assert.equal(lien.props.href, 'https://example.atlassian.net/browse/MIS-44')
  assert.equal(lien.props.target, '_blank')
  assert.equal(lien.props.rel, 'noreferrer')
  assert.equal(textOf(lien), 'MIS-44')
  assert.match(textOf(tree), /in progress/)

  // Then aucune raison n'est lue ni promise : la copie ne parle pas de
  // commentaire pour un blocage par dépendance.
  assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-blocked-reason').length, 0)
  assert.equal(textOf(tree).includes('commentaire'), false)

  // Then le commutateur ne montre que le label : éteint.
  const interrupteur = findAll(tree, 'button').find((node) => node.props.role === 'switch')
  assert.equal(interrupteur.props['aria-checked'], 'false')
})

test('le label et la dépendance du volet se lisent ensemble', () => {
  // Given une mission qui porte le label et qu'une dépendance retient aussi.
  const { tree } = monterVolet({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'found', author: null, body: 'Attente.', createdAt: null, url: null },
    blockers: [{ key: 'MIS-44', title: 'Contrat', state: 'ready', url: null }],
  })

  // Then les deux causes s'affichent, et le commutateur suit le label.
  assert.match(textOf(tree), /Bloquée par cette mission/)
  assert.ok(findAll(tree, 'p').some((node) => node.props.className === 'missions-blocked-reason-text'))
  const interrupteur = findAll(tree, 'button').find((node) => node.props.role === 'switch')
  assert.equal(interrupteur.props['aria-checked'], 'true')
})

test('la liste place une mission bloquée après sa bloqueuse, même épinglée', () => {
  // Given une mission épinglée et urgente que retient une mission libre, plus
  // une mission de contexte.
  const liste = [
    {
      ...MISSION,
      key: 'MIS-471',
      title: 'Épinglée',
      pinned: true,
      priority: 'urgent',
      blocked: true,
      blockedByLabel: false,
      blockers: [{ key: 'MIS-472', title: 'Bloqueuse', state: 'ready', url: null }],
    },
    { ...MISSION, key: 'MIS-472', title: 'Bloqueuse', priority: 'low' },
  ]
  const { arbre } = monterArbre({ missions: liste })

  // When la liste plate est rendue.
  const lignes = findAll(arbre(), 'div')
    .filter((node) => node.props.className === 'missions-tree-row')
    .map((node) => textOf(node))
    .filter((text) => text.includes('MIS-47'))
    .map((text) => (text.includes('MIS-471') ? 'MIS-471' : 'MIS-472'))

  // Then l'épingle ne passe pas devant le bloqueur : la règle prime.
  assert.deepEqual(lignes, ['MIS-472', 'MIS-471'])
})

test('la mission bloquée reste dans la liste, à sa place de bloquée', () => {
  // Given une mission en revue bloquée par la seule étiquette, la plus
  // ancienne de la liste, et une mission en revue saine plus récente.
  const liste = [
    { ...MISSION, key: 'MIS-81', title: 'Bloquée', state: 'in-review', priority: 'urgent', blocked: true, blockedByLabel: true, blockers: [], updatedAt: '2026-09-01T00:00:00Z' },
    { ...MISSION, key: 'MIS-82', title: 'Saine', state: 'in-review', priority: 'low', blocked: false, blockers: [], updatedAt: '2026-10-01T00:00:00Z' },
  ]
  const { arbre } = monterArbre({ missions: liste })
  const ouverts = []

  // When la liste plate est rendue.
  const rendu = arbre({}, { onSelect: (mission, from) => ouverts.push([mission.key, from]) })
  const lignes = findAll(rendu, 'div').filter((node) => node.props.className === 'missions-tree-row')

  // Then la bloquée est rendue, dans l'étage des bloquées, après la saine :
  // l'onglet Missions la garde, quand le digest l'écarte et le prouve de son
  // côté.
  const ordre = lignes
    .map((node) => textOf(node))
    .filter((text) => text.includes('MIS-8'))
    .map((text) => (text.includes('MIS-81') ? 'MIS-81' : 'MIS-82'))
  assert.deepEqual(ordre, ['MIS-82', 'MIS-81'])

  // Then sa ligne porte le badge de blocage, et la saine aucun.
  const badges = (key) => {
    const ligne = lignes.find((node) => textOf(node).includes(key))
    return findAll(ligne, 'span').filter((span) => span.props.className === 'missions-tree-blocked').map(textOf)
  }
  assert.deepEqual(badges('MIS-81'), ['blocked'])
  assert.deepEqual(badges('MIS-82'), [])

  // Then sa ligne s'ouvre comme avant : le clic remonte la sélection de la
  // bloquée au parent, qui ouvre la fiche — le geste que la liste garde.
  lignes.find((node) => textOf(node).includes('MIS-81')).props.onClick()
  assert.deepEqual(ouverts, [['MIS-81', 'row']], "la liste doit remonter l'ouverture de la bloquée au parent")
})

test('une raison écrite est posée sans attendre la lecture suivante', () => {
  assert.match(SOURCE, /setBlockedReason\(blockedReasonAfterWrite\(/)
  assert.match(SOURCE, /setBlockedReason\(mission\.blockedReason \?\? null\)/)
})

test('un blocage Jira ouvre la carte sur le ticket, jamais sur l’API', async () => {
  process.env.JIRA_API_TOKEN = 'test-token'
  forgetToken()
  const project = {
    id: 'alpha',
    name: 'Alpha',
    reference: 'EX',
    tracker: 'jira',
    jira: { site: 'https://example.atlassian.net', cloud_id: 'cloud-1', email: 'me@example.test' },
    map: { states: {}, types: {}, priorities: {}, labels: {} },
  }
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/comment') && init.method === 'POST') {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({
          id: '10101',
          self: 'https://example.atlassian.net/rest/api/3/issue/EX-1/comment/10101',
        }),
      }
    }
    return { ok: true, status: 204, headers: { get: () => null }, text: async () => '' }
  }

  // La chaîne réelle : le blocage rend son lien, le helper le pose, la carte l'affiche.
  const written = await setBlocked(project, 'EX-1', { blocked: true, message: 'Attente du contrat.', fetchImpl })
  const blockedReason = blockedReasonAfterWrite({ next: true, message: 'Attente du contrat.', comment: written.comment })
  const { tree } = monterVolet({ ...MISSION, updatedAt: MISSION.updated, blocked: true, blockedReason })

  const link = findAll(tree, 'a').find((node) => node.props.className === 'missions-blocked-reason-link')
  assert.ok(link, 'la carte doit offrir le lien vers le commentaire')
  assert.equal(link.props.href, 'https://example.atlassian.net/browse/EX-1?focusedCommentId=10101')
})

/** Le volet monté sur une mission choisie : le panneau le crée, on le rend seul. */
function monterVolet(mission = { ...MISSION, updatedAt: MISSION.updated }, overrides = {}) {
  const view = { loading: false, missions: [mission], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const panneau = [EMPTY_BAR, view, 'missions', '', EMPTY_BAR.filters, mission]
  const { api, ctx, registered, setters, effects, queue, resetHooks } = charger(undefined, [...panneau])
  api.apply(ctx)

  const enfants = (node) => (node.children.length === 1 ? node.children[0] : node.children)

  const monter = () => {
    const rendu = registered.main({})
    const drawer = findAll(rendu, 'MissionDrawer')[0]
    assert.ok(drawer, 'le panneau monte le volet quand une mission est choisie')
    const vue = findAll(rendu, 'MissionsView')[0]
    assert.ok(vue, 'le panneau monte la vue Missions quand une mission est choisie')
    const vueOut = vue.fn({ ...vue.props, children: enfants(vue) })
    const workbench = findAll(vueOut, 'Workbench')[0]
    assert.ok(workbench, 'la vue Missions monte son workbench')
    const wbOut = workbench.fn({ ...workbench.props, children: enfants(workbench) })
    return { wbOut, drawer }
  }

  const premier = monter()
  // `premier.drawer` garde le câblage du panneau ; `tree` rejoue les gestes sur
  // le volet avec les remplacements du test (services, callbacks espions).
  const tree = renderTree({ ...premier.drawer, props: { ...premier.drawer.props, ...overrides } })
  const workbench = renderTree(premier.wbOut)

  // Le même volet, un tour plus tard : les setters du clic alimentent les états.
  // Un tour plus tard, et éventuellement une autre réponse du panneau : la
  // liste rafraîchie peut renvoyer la mission avec `pinned` inversé.
  const rerendre = (missionSuivante = mission) => {
    resetHooks()
    queue.length = 0
    queue.push(EMPTY_BAR, { ...view, missions: [missionSuivante] }, 'missions', '', EMPTY_BAR.filters, missionSuivante)
    const suivant = monter()
    return renderTree({ ...suivant.drawer, props: { ...suivant.drawer.props, ...overrides } })
  }
  return { tree, drawer: premier.drawer, workbench, setters, effects, rerendre }
}

test('la fiche lit la board et choisit le dépôt, deux champs distincts', async () => {
  // Given une mission déclarée sur backend, portée par la board SOC, avec tous
  // les dépôts du poste à offrir.
  const mission = {
    ...MISSION,
    project: 'backend',
    projectName: 'Backend',
    trackerId: 'soc',
    trackerName: 'SOC board',
    projectChoices: [
      { id: 'clienthub', name: 'Clienthub', repo: '~/projects/clienthub' },
      { id: 'backend', name: 'Backend', repo: '~/projects/backend' },
      { id: 'connect', name: 'Connect', repo: '~/projects/connect' },
    ],
  }
  const calls = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null })
    return { ok: true, status: 200, json: async () => ({ key: MISSION.key, folder: 'MIS-42', project: 'connect' }) }
  }
  try {
    const saved = []
    const { tree } = monterVolet(mission, { onProjectSaved: (data) => saved.push(data) })

    // Then la board est lue, jamais offerte au choix.
    assert.match(textOf(tree), /SOC board/)
    assert.equal(
      findAll(tree, 'select').some((node) => node.props['aria-label'] === 'Project'),
      false,
      'la board ne se choisit pas dans la fiche',
    )

    // Then le dépôt se choisit parmi tous, absence comprise.
    const select = findAll(tree, 'select').find((node) => node.props['aria-label'] === 'Repository')
    assert.ok(select, 'le volet doit rendre un select de dépôt')
    assert.equal(select.props.value, 'backend')
    assert.deepEqual(
      select.children.filter((child) => child.type === 'option').map((child) => child.props.value),
      ['', 'clienthub', 'backend', 'connect'],
    )

    // When on enregistre connect.
    await select.props.onChange({ target: { value: 'connect' } })

    // Then un seul POST porte le dépôt, et rien de la déclaration branche.
    assert.deepEqual(writes(calls), [
      { url: 'missions/api/branches', method: 'POST', body: { key: MISSION.key, folder: 'MIS-42', project: 'connect' } },
    ])
    assert.deepEqual(saved, [{ key: MISSION.key, project: 'connect' }])
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le volet rend la priorité comme un select natif, plus comme une ligne morte', () => {
  const { tree } = monterVolet()

  const select = findAll(tree, 'select')[0]
  assert.ok(select, 'le volet doit rendre un select de priorité')
  assert.equal(select.props.className, 'missions-priority-select')
  assert.equal(select.props['aria-label'], 'Priority')
  assert.equal(select.props.disabled, false)
  assert.equal(select.props.value, 'high')

  // Les quatre mots du workflow, dans leur ordre, avec la valeur courante
  // sélectionnée une seule fois.
  const options = select.children.filter((child) => child.type === 'option')
  assert.deepEqual(options.map((option) => option.props.value), ['urgent', 'high', 'normal', 'low'])
  assert.deepEqual(options.map((option) => option.props.selected), [false, true, false, false])
  assert.deepEqual(options.map((option) => textOf(option)), ['Urgent', 'High', 'Normal', 'Low'])

  // L'ancienne ligne en lecture seule ne doit pas survivre à côté du select.
  assert.doesNotMatch(SOURCE, /h\(DrawerRow, \{ label: 'Priority'/)
  assert.match(SOURCE, /const PRIORITY_URL = 'missions\/api\/priority'/)
  assert.match(SOURCE, /onPrioritySaved: applyPriority/)

  // Le CSS du select est présent, focus et état désactivé compris.
  assert.match(regle('.missions-priority-select'), /max-width: 100%/)
  assert.match(SOURCE, /\.missions-priority-select:focus \{/)
  assert.match(SOURCE, /\.missions-priority-select:disabled \{/)
  assert.match(SOURCE, /\.missions-priority-note--error \{/)
  // Les deux thèmes : la bordure encre de manga, comme le bloc de blocage.
  assert.match(regle('.missions-panel[data-skin="paper"] .missions-priority-select'), /border: 1\.5px solid var\(--skin-ink\)/)
  // Le message est rendu dans le volet, en alerte quand le tracker refuse.
  assert.match(SOURCE, /role: priorityNote\.error \? 'alert' : 'status'/)
})

test('sans priorité, le select propose une option vide non sélectionnable', () => {
  const { tree } = monterVolet({ ...MISSION, priority: null, updatedAt: MISSION.updated })

  const select = findAll(tree, 'select')[0]
  assert.equal(select.props.value, '')
  const options = select.children.filter((child) => child.type === 'option')
  assert.equal(options.length, 5)
  assert.deepEqual(options[0].props, { value: '', disabled: true, selected: true })
  assert.equal(textOf(options[0]), 'No priority')
  assert.deepEqual(options.slice(1).map((option) => option.props.value), ['urgent', 'high', 'normal', 'low'])

  // Le gap est reconnu sans le tracker : on ne prétend pas que c'est « low ».
  assert.match(SOURCE, /No priority/)
})

test('choisir une priorité écrit le mot canonique et ne patche que ce champ', async () => {
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', priority: 'urgent', value: 'priority:urgent', project: 'missions' }) }
  }

  const { tree, drawer, setters } = monterVolet(undefined, { onPrioritySaved: (data) => saved.push(data) })
  const select = findAll(tree, 'select')[0]

  await select.props.onChange({ target: { value: 'urgent' } })

  assert.deepEqual(writes(calls), [
    { url: 'missions/api/priority', method: 'POST', body: { key: 'MIS-42', priority: 'urgent' } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', priority: 'urgent' }])
  // La valeur locale ne bouge qu'après l'accord du tracker.
  assert.ok(setters.includes('urgent'))
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /Priorité enregistrée/)

  // Choisir la valeur déjà affichée n'écrit rien.
  await select.props.onChange({ target: { value: 'high' } })
  assert.equal(writes(calls).length, 1)

  // La mise à jour du panneau ne touche que `priority` : la déclaration
  // (folder, branch, base) reste intacte — le bug latent de `onSaved`.
  const previous = { ...MISSION, updatedAt: MISSION.updated, folder: '/w/missions/MIS-42', branch: 'fix/mis-42', base: 'main', blocked: false }
  const previousView = { loading: false, missions: [previous], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  drawer.props.onPrioritySaved({ key: 'MIS-42', priority: 'urgent' })
  const setView = setters.at(-2)
  const setSelected = setters.at(-1)
  const nextView = setView(previousView)
  assert.deepEqual(nextView.missions[0], { ...previous, priority: 'urgent' })
  // La déclaration et le blocage ne bougent pas : seul `priority` est patché.
  assert.deepEqual(
    [nextView.missions[0].folder, nextView.missions[0].branch, nextView.missions[0].base, nextView.missions[0].blocked],
    ['/w/missions/MIS-42', 'fix/mis-42', 'main', false],
  )
  const nextSelected = setSelected(previous)
  assert.deepEqual(nextSelected, { ...previous, priority: 'urgent' })
})

test('un refus du tracker laisse l’ancienne priorité et le dit', async () => {
  const saved = []
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    json: async () => ({ error: 'tracker refused' }),
  })

  const { tree, setters } = monterVolet(undefined, { onPrioritySaved: (data) => saved.push(data) })
  const select = findAll(tree, 'select')[0]

  await select.props.onChange({ target: { value: 'urgent' } })

  // Aucun setter n'a reçu la nouvelle priorité : l'affichage reste l'ancienne.
  assert.ok(!setters.includes('urgent'))
  assert.deepEqual(saved, [])
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /Priority failed: tracker refused/)
})

test('le volet rend les points comme un select natif sur l’échelle du panneau', () => {
  const { tree } = monterVolet({ ...MISSION, points: 3, updatedAt: MISSION.updated })

  // La priorité reste le premier select : l'estimation vient juste après elle.
  const select = findAll(tree, 'select')[1]
  assert.ok(select, 'le volet doit rendre un select de points')
  assert.equal(select.props.className, 'missions-points-select')
  assert.equal(select.props['aria-label'], 'Points')
  assert.equal(select.props.disabled, false)
  assert.equal(select.props.value, '3')

  // Les sept tailles de l'échelle, dans l'ordre, la valeur courante une seule fois.
  const options = select.children.filter((child) => child.type === 'option')
  assert.deepEqual(options.map((option) => option.props.value), ['0.5', '1', '2', '3', '5', '8', '13'])
  assert.deepEqual(options.map((option) => option.props.selected), [false, false, false, true, false, false, false])
  assert.deepEqual(options.map((option) => textOf(option)), ['0.5 pt', '1 pt', '2 pts', '3 pts', '5 pts', '8 pts', '13 pts'])

  // L'ancienne ligne en lecture seule ne doit pas survivre à côté du select.
  assert.doesNotMatch(SOURCE, /label: 'Points', value: mission\.points/)
  assert.match(SOURCE, /const POINTS_URL = 'missions\/api\/points'/)
  assert.match(SOURCE, /onPointsSaved: applyPoints/)

  // Le CSS du select est présent, focus, état désactivé et message compris.
  assert.match(regle('.missions-points-select'), /max-width: 100%/)
  assert.match(SOURCE, /\.missions-points-select:focus \{/)
  assert.match(SOURCE, /\.missions-points-select:disabled \{/)
  assert.match(SOURCE, /\.missions-points-note--error \{/)
  // Les deux thèmes : la bordure encre de manga, comme la priorité.
  assert.match(regle('.missions-panel[data-skin="paper"] .missions-points-select'), /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(SOURCE, /role: pointsNote\.error \? 'alert' : 'status'/)
})

test('sans estimation, le select propose une option vide non sélectionnable', () => {
  // Given la mission témoin, dont le tracker ne porte aucune taille.
  const { tree } = monterVolet()

  // When le volet rend ses points.
  const select = findAll(tree, 'select')[1]

  // Then l'absence s'écrit, sans se faire passer pour une taille.
  assert.equal(select.props.value, '')
  const options = select.children.filter((child) => child.type === 'option')
  assert.equal(options.length, 8)
  assert.deepEqual(options[0].props, { value: '', disabled: true, selected: true })
  assert.equal(textOf(options[0]), 'No points')
  assert.deepEqual(options.slice(1).map((option) => option.props.value), ['0.5', '1', '2', '3', '5', '8', '13'])
})

test('une estimation hors échelle reste offerte en fin de liste, sélectionnée', () => {
  // Given un tracker qui porte encore `sp:4`, une taille que l'échelle a quittée.
  const { tree } = monterVolet({ ...MISSION, points: 4, updatedAt: MISSION.updated })

  // When le volet rend ses points.
  const select = findAll(tree, 'select')[1]

  // Then la valeur courante est gardée en fin d'échelle, pas effacée.
  assert.equal(select.props.value, '4')
  const options = select.children.filter((child) => child.type === 'option')
  assert.deepEqual(options.map((option) => option.props.value), ['0.5', '1', '2', '3', '5', '8', '13', '4'])
  assert.deepEqual(options.map((option) => option.props.selected), [false, false, false, false, false, false, false, true])
  assert.equal(textOf(options.at(-1)), '4 pts')
})

test('choisir une taille écrit le nombre et ne patche que ce champ', async () => {
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', value: 'sp:5', points: 5, project: 'missions' }) }
  }

  const { tree, drawer, setters } = monterVolet(
    { ...MISSION, points: 3, updatedAt: MISSION.updated },
    { onPointsSaved: (data) => saved.push(data) },
  )
  const select = findAll(tree, 'select')[1]

  // When le volet choisit une autre taille.
  await select.props.onChange({ target: { value: '5' } })

  // Then un seul POST, en nombre, et la ligne avance après l'accord du tracker.
  assert.deepEqual(writes(calls), [
    { url: 'missions/api/points', method: 'POST', body: { key: 'MIS-42', points: 5 } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', points: 5 }])
  assert.ok(setters.includes(5))
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /Points enregistrés/)

  // Choisir la taille déjà affichée n'écrit rien.
  await select.props.onChange({ target: { value: '3' } })
  assert.equal(writes(calls).length, 1)

  // La mise à jour du panneau ne touche que `points` : la déclaration
  // (folder, branch, base) et le blocage restent intacts.
  const previous = { ...MISSION, updatedAt: MISSION.updated, points: 3, folder: '/w/missions/MIS-42', branch: 'fix/mis-42', base: 'main', blocked: false }
  const previousView = { loading: false, missions: [previous], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  drawer.props.onPointsSaved({ key: 'MIS-42', points: 5 })
  const setView = setters.at(-2)
  const setSelected = setters.at(-1)
  const nextView = setView(previousView)
  assert.deepEqual(nextView.missions[0], { ...previous, points: 5 })
  assert.deepEqual(
    [nextView.missions[0].folder, nextView.missions[0].branch, nextView.missions[0].base, nextView.missions[0].blocked],
    ['/w/missions/MIS-42', 'fix/mis-42', 'main', false],
  )
  const nextSelected = setSelected(previous)
  assert.deepEqual(nextSelected, { ...previous, points: 5 })
})

test('un refus du tracker laisse l’ancienne taille et le dit', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    json: async () => ({ error: 'tracker refused' }),
  })

  const { tree, setters } = monterVolet({ ...MISSION, points: 3, updatedAt: MISSION.updated })
  const select = findAll(tree, 'select')[1]

  await select.props.onChange({ target: { value: '5' } })

  // Aucun setter n'a reçu la nouvelle taille : l'affichage reste l'ancienne.
  assert.ok(!setters.includes(5))
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /Points failed: tracker refused/)
})

test('la punaise du volet écrit pins.yml et ne patche que ce drapeau', async () => {
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', pinned: true }) }
  }

  const { tree, drawer, setters } = monterVolet(undefined, { onPinSaved: (data) => saved.push(data) })
  const bouton = findAll(tree, 'button').find((node) => node.props['aria-label'] === 'Pin')
  assert.ok(bouton, 'le volet offre la punaise dans toutes les missions')
  assert.equal(bouton.props['aria-pressed'], 'false')
  assert.equal(bouton.props['data-pinned'], 'false')
  assert.match(bouton.props.className, /\bmissions-action--pin\b/)
  assert.doesNotMatch(bouton.props.className, /missions-action--pinned/, 'au repos, le bouton ne porte pas la classe de l’état')

  // La punaise est le premier geste de la rangée : elle ne prend pas la place
  // de la session, qui reste la primaire et la dernière.
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.equal(gestesDeLaRangee(actions)[0], bouton)

  await bouton.props.onClick()

  assert.deepEqual(writes(calls), [
    { url: 'missions/api/pin', method: 'POST', body: { key: 'MIS-42', pinned: true } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', pinned: true }])
  assert.ok(setters.includes(true), 'le bouton passe à épinglé')
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /pinned at the top/)

  // Le panneau ne touche que `pinned` : la déclaration et le blocage restent.
  const previous = {
    ...MISSION, updatedAt: MISSION.updated, folder: '/w/missions/MIS-42',
    branch: 'fix/mis-42', base: 'main', blocked: false,
  }
  drawer.props.onPinSaved({ key: 'MIS-42', pinned: true })
  const setView = setters.at(-2)
  const setSelected = setters.at(-1)
  const nextView = setView({ loading: false, missions: [previous], errors: [], workspaceId: 'w', workspaceRoot: '/w' })
  assert.deepEqual(nextView.missions[0], { ...previous, pinned: true })
  assert.deepEqual(
    [nextView.missions[0].folder, nextView.missions[0].branch, nextView.missions[0].base, nextView.missions[0].blocked],
    ['/w/missions/MIS-42', 'fix/mis-42', 'main', false],
  )
  assert.deepEqual(setSelected(previous), { ...previous, pinned: true })

  // Le geste est compté, et son identifiant est déclaré au registre.
  assert.match(SOURCE, /track\('mission\.pin', next \? 'pin' : 'unpin'\)/)
  assert.ok(USAGE_ELEMENTS.some((element) => element.id === 'mission.pin'))
})

test('un refus de pin laisse la punaise en place et le dit', async () => {
  const saved = []
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    json: async () => ({ error: 'pins.yml is broken' }),
  })

  const { tree, setters } = monterVolet({ ...MISSION, pinned: true, updatedAt: MISSION.updated }, { onPinSaved: (data) => saved.push(data) })
  const bouton = findAll(tree, 'button').find((node) => node.props['aria-label'] === 'Unpin')
  assert.ok(bouton, 'une mission épinglée montre le geste inverse')
  assert.equal(bouton.props['aria-pressed'], 'true')
  assert.match(bouton.props.className, /\bmissions-action--pinned\b/, 'le cadre épinglé est porté par le bouton')

  await bouton.props.onClick()

  assert.deepEqual(saved, [], 'le panneau ne reçoit rien : la punaise reste posée')
  assert.equal(bouton.props['data-pinned'], 'true', 'le bouton reste dans l’état épinglé')
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /Pin failed: pins\.yml is broken/)
})

test('un second clic sur la punaise retire la clé et rend la ligne à son rang', async () => {
  // Given une mission déjà épinglée, le volet monté sur elle.
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', pinned: false }) }
  }

  const { tree, drawer, setters } = monterVolet(
    { ...MISSION, pinned: true, updatedAt: MISSION.updated },
    { onPinSaved: (data) => saved.push(data) },
  )
  const bouton = findAll(tree, 'button').find((node) => node.props['aria-label'] === 'Unpin')
  assert.ok(bouton, 'une mission épinglée montre le geste inverse')
  assert.equal(bouton.props['aria-pressed'], 'true')
  assert.equal(bouton.props['data-pinned'], 'true')
  assert.match(bouton.props.className, /\bmissions-action--pinned\b/, 'le cadre épinglé est porté par le bouton')

  // When on clique sur la punaise déjà posée.
  await bouton.props.onClick()

  // Then la route reçoit le drapeau baissé, jamais reposé.
  assert.deepEqual(writes(calls), [
    { url: 'missions/api/pin', method: 'POST', body: { key: 'MIS-42', pinned: false } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', pinned: false }])
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /Mission unpinned\./)

  // Then le panneau baisse `pinned` dans la liste, la vue Done et le volet.
  drawer.props.onPinSaved({ key: 'MIS-42', pinned: false })
  const [setView, setDoneView, setSelected] = setters.slice(-3)
  const previous = {
    ...MISSION, updatedAt: MISSION.updated, pinned: true,
    folder: '/w/missions/MIS-42', branch: 'fix/mis-42', base: 'main', blocked: false,
  }
  const view = { loading: false, missions: [previous], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const nextView = setView(view)
  const nextDone = setDoneView(view)
  assert.deepEqual(nextView.missions[0], { ...previous, pinned: false })
  assert.deepEqual(nextDone.missions[0], { ...previous, pinned: false })
  // Le reste de la ligne ne bouge pas : seule l'épingle tombe.
  assert.deepEqual(
    [nextView.missions[0].folder, nextView.missions[0].branch, nextView.missions[0].base, nextView.missions[0].blocked],
    ['/w/missions/MIS-42', 'fix/mis-42', 'main', false],
  )
  assert.deepEqual(setSelected(previous), { ...previous, pinned: false })
})

test('la punaise penche au repos et se plante une fois épinglée', () => {
  const dessin = (mission) => {
    const { tree } = monterVolet(mission)
    const bouton = findAll(tree, 'button').find((node) => /^(Pin|Unpin)$/.test(node.props['aria-label']))
    assert.ok(bouton, 'le bouton du pin est monté')
    const svg = findAll(bouton, 'svg').find((node) => node.props.className === 'missions-icon missions-icon-pin')
    assert.ok(svg, 'le bouton porte le dessin nommé de la punaise')
    return svg
  }

  // Given une mission au repos, puis la même épinglée.
  const repos = dessin({ ...MISSION, updatedAt: MISSION.updated })
  const epingle = dessin({ ...MISSION, pinned: true, updatedAt: MISSION.updated })

  // Then au repos, la punaise attend couchée sur son trait, sans tête pleine.
  const incline = findAll(repos, 'g').find((node) => node.props.transform === 'rotate(-32 8 8)')
  assert.ok(incline, 'le dessin au repos est tourné de -32° autour de (8, 8)')
  const traits = findAll(incline, 'path')
  assert.equal(traits.length, 4, 'quatre traits : barre, tige, tête, pointe')
  assert.ok(traits.every((path) => path.props.fill === undefined), 'aucune tête pleine au repos')
  assert.ok(!traits.some((path) => path.props.d === 'M5.2 13.6h5.6'), 'aucun trait de sol au repos')

  // Then épinglé, la punaise se dresse, tête pleine, pointe plantée.
  assert.deepEqual(findAll(epingle, 'g'), [], 'le dessin épinglé n’est pas tourné')
  const tete = findAll(epingle, 'path').find((path) => path.props.d === 'M4.9 5.6h6.2l-1 3.2H5.9L4.9 5.6Z')
  assert.equal(tete.props.fill, 'currentColor', 'la tête prend l’encre du bouton')
  assert.ok(findAll(epingle, 'path').some((path) => path.props.d === 'M5.2 13.6h5.6'), 'le trait de sol dit la pointe plantée')
  assert.equal(epingle.props.width, 15)
  assert.equal(epingle.props.height, 15)
  assert.equal(epingle.props.strokeWidth, 1.6)
})

test('le cadre du pin se double d’encre dans le thème Default', () => {
  // Given les règles du bouton épinglé, de son survol, du bouton au repos et
  // du filet intérieur.
  const cadre = regle('.missions-action--pinned')
  const survol = regle('.missions-action--pinned:hover')
  const repos = regle('.missions-action')
  const filet = regle('.missions-action--pinned::before')

  // Then le cadre extérieur prend l'encre du texte, sur le fond du panneau :
  // aucun aplat, c'est le dessin qui porte l'état. La V1 dessine un cadre de
  // 1,5 px (le pin au repos réserve la même largeur, transparente ; les autres
  // boutons restent à 1 px), posé explicitement et non par recoloration.
  assert.match(cadre, /border: 1\.5px solid var\(--dsw-alias-label-primary, #1f1f1f\)/)
  assert.doesNotMatch(cadre, /border-color:/)
  assert.match(cadre, /background: transparent/)
  assert.match(cadre, /color: var\(--dsw-alias-label-primary, #1f1f1f\)/)
  assert.match(cadre, /box-shadow: none/)

  // Then un filet intérieur à 4 px redouble le cadre dans la même encre.
  assert.match(filet, /inset: 4px/)
  assert.match(filet, /border: 1\.5px solid currentColor/)
  assert.match(filet, /border-radius: 4px/)

  // Then le survol ne délave ni le fond ni l'encre : le cadre reste ouvert.
  assert.match(survol, /background: transparent/)
  assert.match(survol, /color: var\(--dsw-alias-label-primary, #1f1f1f\)/)
  assert.doesNotMatch(survol, /interactive-bg-hover/)

  // Then au repos, le bouton reste transparent : rien n'annonce un état, et
  // le pin n'a pas de cadre — la bordure reste en place, transparente, pour
  // que la rangée garde ses métriques.
  assert.match(repos, /background: transparent/)
  assert.match(repos, /border: 1px solid var\(--dsw-alias-border-l2/)
  // Then le pin au repos réserve exactement la largeur du cadre planté :
  // 1,5 px transparent, pour que la boîte intérieure ne bouge pas au clic.
  assert.match(regle('.missions-action--pin:not(.missions-action--pinned)'), /border: 1\.5px solid transparent/)
})

test('la peau Naruto redouble le pin à l’encre, sur le papier', () => {
  // Given la règle du bouton dans la peau, puis celle du pin.
  const bouton = SOURCE.indexOf('\n.missions-panel[data-skin="paper"] .missions-action {')
  const pin = SOURCE.indexOf('\n.missions-panel[data-skin="paper"] .missions-action--pinned {')
  assert.ok(bouton >= 0 && pin > bouton, 'la règle du pin se pose après celle du bouton')

  const specificite = (selector) => (selector.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length
  const corps = '.missions-panel[data-skin="paper"] .missions-action--pinned'

  // Then le cadre du pin prend l'encre, le papier de la peau et son ombre ;
  // le filet intérieur suit l'encre de `currentColor`.
  const reglePeau = regleDePeau(corps)
  assert.match(reglePeau, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(reglePeau, /background: var\(--skin-page-2\)/)
  assert.match(reglePeau, /color: var\(--skin-ink\)/)
  assert.match(reglePeau, /box-shadow: 2px 2px 0 var\(--skin-shadow\)/)

  // Then son survol reste sur le papier, à l'encre, et sa spécificité passe
  // devant le bouton.
  assert.match(regleDePeau(`${corps}:hover`), /background: var\(--skin-page-2\)/)
  assert.match(regleDePeau(`${corps}:hover`), /color: var\(--skin-ink\)/)
  assert.ok(specificite(corps) >= 3, 'le pin pèse au moins (0, 3, 0)')
  assert.ok(specificite(`${corps}:hover`) >= 4, 'le survol pèse au moins (0, 4, 0)')
})

test('le pin épinglé garde son contraste dans les deux peaux', () => {
  // Given l'encre du bouton épinglé dans le thème Default : le cadre est
  // transparent, l'icône prend l'encre du thème sur le fond du panneau. Le
  // thème sombre est fourni par l'hôte : la paire sémantique suit ses jetons.
  const cadre = regle('.missions-action--pinned')
  const encre = /color: var\([^,]+, (#[0-9a-f]{6})\)/.exec(cadre)[1]

  // Then la règle s'appuie sur l'encre de l'hôte, pas sur une couleur fixe ni
  // sur la couleur du fond plein qu'elle remplace.
  assert.match(cadre, /color: var\(--dsw-alias-label-primary,/)
  assert.match(cadre, /background: transparent/)
  assert.doesNotMatch(cadre, /label-primary-foreground/)

  // Then le repli clair du thème Default reste lisible sur le panneau clair.
  const defaut = contraste(encre, '#ffffff')
  assert.ok(defaut >= 4.5, `Default : ${defaut.toFixed(2)}:1`)

  // Then le mode sombre de l'hôte tient le même seuil : la règle suit le jeton
  // `--dsw-alias-label-primary`, qui vaut #f9fafb sur le fond sombre #151517.
  const defaultSombre = contraste('#f9fafb', '#151517')
  assert.ok(defaultSombre >= 4.5, `Default sombre : ${defaultSombre.toFixed(2)}:1`)

  // Then la peau tient l'encre sur son papier, clair comme sombre.
  const claire = paletteDe(MANGA_CLAIR)
  const sombre = new Map([...claire, ...paletteDe(MANGA_SOMBRE)])
  for (const [nom, tokens] of [['Naruto clair', claire], ['Naruto sombre', sombre]]) {
    const ratio = contraste(tokens.get('ink'), tokens.get('page-2'))
    assert.ok(ratio >= 4.5, `${nom} : ${ratio.toFixed(2)}:1`)
  }
})

test('le tampon du pin joue une fois et le va-et-vient reste au dessin', () => {
  // Given les animations et leurs règles.
  const tampon = regle('.missions-pin-icon--stamped')
  const chute = regle('.missions-pin-icon--stamped .missions-icon-pin')
  const va = regle('.missions-action--pinned .missions-icon-pin')
  const anneau = regle('.missions-pin-icon--stamped::before')
  const pulsation = regle('.missions-action--pinned .missions-pin-icon::after')

  // Then le tampon dure 340 ms et ne boucle pas.
  assert.match(tampon, /animation: missions-pin-stamp 340ms/)
  assert.doesNotMatch(tampon, /infinite/)

  // Then l'enveloppe descend à .88 puis remonte à 1.07 avant de se stabiliser.
  const stamp = keyframes('missions-pin-stamp')
  assert.match(stamp, /0% \{ transform: scale\(1\); \}/)
  assert.match(stamp, /28% \{ transform: scale\(\.88\); \}/)
  assert.match(stamp, /62% \{ transform: scale\(1\.07\); \}/)
  assert.match(stamp, /100% \{ transform: scale\(1\); \}/)

  // Then la punaise tombe de 3 px en tournant de -9° à 0.
  assert.match(chute, /animation: missions-pin-drop 340ms/)
  const drop = keyframes('missions-pin-drop')
  assert.match(drop, /0% \{ transform: translateY\(-3px\) rotate\(-9deg\); \}/)
  assert.match(drop, /100% \{ transform: translateY\(0\) rotate\(0deg\); \}/)

  // Then l'anneau du clic s'ouvre de .94 à 1.32 en s'effaçant.
  assert.match(anneau, /animation: missions-pin-ring 340ms/)
  assert.match(anneau, /inset: -9\.5px/)
  const ring = keyframes('missions-pin-ring')
  assert.match(ring, /0% \{ opacity: \.4; transform: scale\(\.94\); \}/)
  assert.match(ring, /100% \{ opacity: 0; transform: scale\(1\.32\); \}/)

  // Then le dessin épinglé balance de ±4° toutes les 3,6 s, sans fin.
  assert.match(va, /animation: missions-pin-sway 3\.6s ease-in-out infinite/)
  const sway = keyframes('missions-pin-sway')
  assert.match(sway, /0%, 100% \{ transform: rotate\(-4deg\); \}/)
  assert.match(sway, /50% \{ transform: rotate\(4deg\); \}/)

  // Then une pulsation discrète passe en fin de cycle, à 32 % d'opacité ; sa
  // opacité de base est nulle, sinon la couper laisse un anneau statique.
  assert.match(pulsation, /animation: missions-pin-ping 3\.6s ease-out infinite/)
  assert.match(pulsation, /border-radius: 9px; opacity: 0; pointer-events: none;/)
  const ping = keyframes('missions-pin-ping')
  assert.match(ping, /0%, 66% \{ opacity: 0; transform: scale\(\.96\); \}/)
  assert.match(ping, /70% \{ opacity: \.32; \}/)
  assert.match(ping, /100% \{ opacity: 0; transform: scale\(1\.34\); \}/)

  // Then la chute et le va-et-vient se composent sur le svg épinglé+stampé :
  // la chute passe d'abord, le va-et-vient prend le relais à 340 ms. Sans
  // cette règle, le va-et-vient (déclaré plus loin) annulerait la chute.
  const composition = regle('.missions-action--pinned .missions-pin-icon--stamped .missions-icon-pin')
  assert.match(composition, /missions-pin-drop 340ms/)
  assert.match(composition, /missions-pin-sway 3\.6s ease-in-out 340ms infinite/)
  const specificite = (selector) => (selector.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length
  assert.ok(specificite('.missions-action--pinned .missions-pin-icon--stamped .missions-icon-pin') > specificite('.missions-action--pinned .missions-icon-pin'))

  // Then le mouvement réduit coupe les cinq animations, sans retirer le dessin
  // ni laisser un anneau statique (l'opacité de base de la pulsation est nulle).
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{\n  \.missions-pin-icon--stamped \{ animation: none; \}\n  \.missions-pin-icon--stamped \.missions-icon-pin \{ animation: none; \}\n  \.missions-pin-icon--stamped::before \{ animation: none; \}\n\}/)
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{\n  \.missions-action--pinned \.missions-icon-pin \{ animation: none; \}\n  \.missions-action--pinned \.missions-pin-icon--stamped \.missions-icon-pin \{ animation: none; \}\n  \.missions-action--pinned \.missions-pin-icon::after \{ animation: none; \}\n\}/)
})

test('le dessin du pin rejoue son tampon à chaque bascule, jamais à l’ouverture', async () => {
  const enveloppe = (tree) => findAll(tree, 'span').find((node) => String(node.props.className ?? '').includes('missions-pin-icon'))
  const bouton = (tree, nom) => findAll(tree, 'button').find((node) => node.props['aria-label'] === nom)
  const fetchAvant = globalThis.fetch
  const repondre = (pinned) => {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ key: 'MIS-42', pinned }) })
  }
  const missionEpinglee = { ...MISSION, pinned: true, updatedAt: MISSION.updated }

  // Given le volet d'une mission au repos, ouvert pour la première fois. Le
  // panneau ne rejoue pas la mise à jour ici : c'est le dessin qu'on juge.
  const premier = monterVolet(undefined, { onPinSaved: () => {} })
  const avant = enveloppe(premier.tree)
  assert.ok(avant, 'le dessin est enveloppé : c’est l’enveloppe qui porte le tampon')
  assert.equal(avant.props.className, 'missions-pin-icon')
  assert.equal(avant.props.key, 'pin-down-0', 'le dessin au repos a sa clé')

  // Then une mission déjà épinglée s'ouvre sans tampon.
  const deja = enveloppe(monterVolet({ ...MISSION, pinned: true, updatedAt: MISSION.updated }).tree)
  assert.equal(deja.props.className, 'missions-pin-icon', 'ouvrir le volet ne joue pas le geste')
  assert.equal(deja.props.key, 'pin-up-0')

  // When la première écriture réussit.
  repondre(true)
  await bouton(premier.tree, 'Pin').props.onClick()
  const epingle = enveloppe(premier.rerendre())

  // Then le dessin est remonté sous une autre clé et tamponné.
  assert.equal(epingle.props.key, 'pin-up-1')
  assert.equal(epingle.props.className, 'missions-pin-icon missions-pin-icon--stamped')

  // When la liste rafraîchie renvoie la mission épinglée, l'effet du volet
  // efface la note de succès : le dessin ne doit pas être remonté pour autant,
  // sinon l'animation serait coupée après une frame.
  const liste = premier.rerendre(missionEpinglee)
  const recalage = premier.effects.filter((entry) => /setPinNote\(null\)/.test(String(entry.fn))).at(-1)
  assert.ok(recalage, 'l’effet qui recale l’épinglage sur la liste existe')
  recalage.fn()
  const recale = premier.rerendre(missionEpinglee)
  assert.equal(enveloppe(recale).props.key, enveloppe(liste).props.key, 'la note effacée ne remonte pas le dessin')
  assert.equal(enveloppe(recale).props.className, 'missions-pin-icon missions-pin-icon--stamped')

  // When la seconde écriture réussit, le tampon rejoue dans l'autre sens.
  repondre(false)
  await bouton(recale, 'Unpin').props.onClick()
  const repose = enveloppe(premier.rerendre())
  assert.equal(repose.props.key, 'pin-down-2')
  assert.equal(repose.props.className, 'missions-pin-icon missions-pin-icon--stamped')

  // Then un refus ne remonte pas le dessin : la punaise n'a pas bougé.
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({ error: 'pins.yml is broken' }) })
  const refus = premier.rerendre()
  const avantRefus = enveloppe(refus)
  await bouton(refus, 'Pin').props.onClick()
  assert.equal(enveloppe(premier.rerendre()).props.key, avantRefus.props.key)
  globalThis.fetch = fetchAvant
})

/* Repositories: l'onglet, ses lignes, son volet. */

/**
 * Le relevé d'usage part à chaque geste, et n'est pas une écriture métier :
 * les tests qui comptent les écritures le laissent de côté.
 */
const USAGE_ROUTE = 'missions/api/usage'
const writes = (calls) => calls.filter((call) => call.url !== USAGE_ROUTE)

const HOUR = 3600 * 1000
const REPO_NOW = Date.now()

/** Un scan tel que la route le renvoie : trois dépôts, un worktree, un vide. */
const REPO_SCAN = {
  root: '/Users/moi/projects',
  count: 3,
  durationMs: 1904,
  errors: [],
  repositories: [
    {
      name: 'zeta', path: '/Users/moi/projects/zeta', kind: 'clone', branch: 'main',
      upstream: 'origin/main', ahead: 0, behind: 0, dirty: 0, lastCommit: null, error: null, main: null,
    },
    {
      name: 'missions', path: '/Users/moi/projects/missions', kind: 'clone', branch: 'feat/mis-116',
      upstream: 'origin/feat/mis-116', ahead: 0, behind: 0, dirty: 2,
      lastCommit: { sha: 'a1b2c3d', date: REPO_NOW - 20 * 1000, subject: 'MIS-116: ajoute l’onglet' }, error: null, main: null,
    },
    {
      name: 'missions-gh20', path: '/Users/moi/projects/missions-gh20', kind: 'worktree', branch: 'gh-20-hover',
      upstream: null, ahead: 0, behind: 0, dirty: 1,
      lastCommit: { sha: 'd4e5f6a', date: REPO_NOW - 3 * HOUR, subject: 'gh-20: le survol' }, error: null,
      main: { name: 'missions', path: '/Users/moi/projects/missions' },
    },
  ],
}

/**
 * Les états du panneau, dans l'ordre de ses hooks — dont ceux, propres, de
 * l'onglet Done et le compte de la pastille — puis celui que la vue de l'onglet
 * consomme au montage : `useState` les prend dans cet ordre. Le compte de la
 * pastille est inconnu (`null`) tant qu'un test ne l'a pas lu.
 */
function repositoriesStates(view, repository = null, count = null) {
  return [
    EMPTY_BAR,
    dashboardView(DASH_MISSIONS),
    'repositories',
    '',
    { ...EMPTY_BAR.filters },
    null,
    'default',
    repository,
    EMPTY_BAR,
    { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null },
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    count,
    // La quatorzième état est la section de Settings, restaurée avec l'onglet.
    'usage',
    // Le résumé du Dashboard : lu à l'ouverture de l'onglet, gardé en mémoire.
    { loading: true, data: null, error: null },
    // L'index des checklists de l'arbre, lu à l'ouverture de l'onglet Missions.
    null,
    // Le tiroir de création, fermé au repos : la vue des dépôts vient après.
    false,
    // La couche d'infobulle, éteinte au repos, puis l'état que le volet ou la
    // vue consomme au montage : le volet est monté avant la vue.
    null,
    // La pastille de Tasks, sans nombre avant sa première réponse : la vue des
    // dépôts vient après.
    null,
    view,
  ]
}

/** L'état que la vue atteint quand le scan a répondu : le payload, pas le wrapper. */
function scanReady(data) {
  return { loading: false, data, error: null }
}

/** La session qui a ouvert les worktrees : la clé que le switch écrit. */
const WORKTREES_SHOWN = { 'missions.repositories.worktrees': '1' }

/** Le panneau monté sur l'onglet Repositories, et la vue résolue. */
function montrerRepositories(view, repository = null, session = memorySession(), storage = undefined) {
  const states = repositoriesStates(view, repository)
  const { api, ctx, registered, effects, setters, queue, resetHooks } = charger(storage, [...states], session)
  api.apply(ctx)
  let tree = null
  const monter = () => {
    tree = registered.main({})
    const node = findAll(tree, 'RepositoriesView')[0]
    assert.ok(node, 'l’onglet Repositories porte sa vue')
    return node
  }
  const node = monter()
  const inner = renderTree(node)
  // Le même onglet, un tour plus tard : les setters du clic alimentent les
  // états, et la session garde ce que la vue y a écrit.
  const rerendre = () => {
    resetHooks()
    queue.length = 0
    queue.push(...states)
    return renderTree(monter())
  }
  return { tree, node, inner, effects, setters, session, rerendre }
}

test('la barre d’onglets place Done, Tasks et Repositories entre Missions et Settings', () => {
  assert.match(SOURCE, /const REPOSITORIES_URL = 'missions\/api\/repositories'/)
  assert.match(SOURCE, /const REPOSITORY_URL = 'missions\/api\/repositories\/detail'/)

  // Les onglets sont des entrées de la même barre, pas des vues à part : ils
  // passent par le même câblage, et la même session les mémorise.
  const start = SOURCE.indexOf('const TABS = [')
  const tabs = SOURCE.slice(start, SOURCE.indexOf(']', start))
  assert.ok(tabs.indexOf("'missions'") < tabs.indexOf("'done'"))
  assert.ok(tabs.indexOf("'done'") < tabs.indexOf("'tasks'"))
  assert.ok(tabs.indexOf("'tasks'") < tabs.indexOf("'repositories'"))
  assert.ok(tabs.indexOf("'repositories'") < tabs.indexOf("'settings'"))
  assert.equal(tabs.includes("'usage'"), false, 'Usage ne vit plus dans la barre')
  assert.equal(tabs.includes("'workflows'"), false, 'Workflows ne vit plus dans la barre')

  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'repositories' }))
  assert.equal(findAll(tree, 'RepositoriesView').length, 1)
  assert.equal(findAll(tree, 'DashboardView').length, 0)
  assert.equal(findAll(tree, 'MissionsView').length, 0)
  assert.equal(findAll(tree, 'MissionDrawer').length, 0, 'aucune mission n’a de tiroir dans cet onglet')
  assert.match(textOf(tree), /Select a repository to see its remote/)
})

test('la barre porte six onglets, chacun devant son icône et son libellé', () => {
  const tree = monter([EMPTY_BAR, vueSansReponse()], memorySession())
  const bar = findAll(tree, 'div').find((node) => node.props.className === 'missions-tabs')
  assert.ok(bar, 'la barre est rendue')

  // Les vues de travail restent dans la barre, Tasks comprise : Settings range
  // les anciennes vues Usage, Workflows et Playbook.
  const onglets = findAll(bar, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(onglets.map((node) => node.props.id), [
    'missions-tab-dashboard', 'missions-tab-missions', 'missions-tab-done',
    'missions-tab-tasks', 'missions-tab-repositories', 'missions-tab-settings',
  ])

  const labels = ['Dashboard', 'Missions', 'Done', 'Tasks', 'Repositories', 'Settings']
  for (const [index, label] of labels.entries()) {
    const html = renderTree(onglets[index])
    // L'icône n'enlève rien au nom : le libellé reste le nom accessible.
    assert.match(textOf(html), new RegExp(`^${label}`))
    const svg = findAll(html, 'svg')[0]
    assert.ok(svg, `icône absente : ${label}`)
    assert.equal(svg.props['aria-hidden'], 'true', 'le dessin est décoratif')
    assert.equal(svg.props.width, 16)
    assert.equal(svg.props.height, 16)
    assert.equal(svg.props.stroke, 'currentColor')
    assert.ok(findAll(svg, 'path').length > 0, `dessin vide : ${label}`)
  }

  const badges = findAll(bar, 'span').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-tab-count'))
  assert.equal(badges.length, 4, 'chaque compte de la barre garde sa pastille')
  const attendues = badges.filter((node) => node.props.className === 'missions-tab-count missions-tab-count-loader')
  assert.equal(attendues.length, 4, 'les quatre onglets attendent leur compte')
  for (const pill of attendues) {
    assert.equal(pill.props.title, 'Loading…')
    assert.equal(textOf(pill), '', 'une pastille en attente ne porte aucun chiffre')
  }

  const missionsTab = onglets.find((node) => node.props.id === 'missions-tab-missions')
  const rendu = renderTree(missionsTab)
  const dessin = findAll(pastilleEnAttente(rendu), 'svg')
  assert.equal(dessin.length, 1, 'la pastille de Missions porte le dessin du thème')
  assert.equal(dessin[0].props['aria-hidden'], 'true', 'le dessin ne double pas le nom')
  assert.equal(textOf(rendu), 'Missions', 'le loader n’ajoute aucun mot au nom')
  assert.equal(missionsTab.props.role, 'tab')
  assert.equal(missionsTab.props['aria-selected'], 'false')
})

test('l’icône d’un onglet se redessine quand le thème change', () => {
  const dessins = (theme) => {
    const { api, ctx, registered } = charger(
      undefined,
      [EMPTY_BAR, vueSansReponse(), 'missions', '', { ...EMPTY_BAR.filters }, null, theme],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const bar = findAll(tree, 'div').find((node) => node.props.className === 'missions-tabs')
    const result = {}
    for (const button of findAll(bar, 'button').filter((node) => node.props.role === 'tab')) {
      const icon = findAll(renderTree(button), 'svg')[0]
      result[button.props.id] = {
        paths: findAll(icon, 'path').map((path) => path.props.d),
        strokeWidth: icon.props.strokeWidth,
        // La pastille en attente dessine le thème, elle aussi : un onglet sans
        // compte prouvé en porte une.
        badge: findAll(button, 'span')
          .filter((span) => String(span.props.className ?? '').split(' ').includes('missions-tab-count-loader'))
          .flatMap((span) => findAll(renderTree(span), 'svg').map((svg) => findAll(svg, 'path').map((path) => path.props.d))),
      }
    }
    return result
  }

  const defaults = dessins('default')
  const manga = dessins('manga')
  // Le même onglet, deux dessins : le thème n'est pas un simple recoloriage.
  for (const id of Object.keys(defaults)) {
    assert.notDeepEqual(manga[id].paths, defaults[id].paths, `dessin identique dans les deux thèmes : ${id}`)
    assert.ok(manga[id].paths.length > 0)
    assert.ok(defaults[id].paths.length > 0)
  }
  // La pastille en attente suit le même thème : la flèche du thème par défaut
  // devient le shuriken en manga, sans remonter la barre.
  for (const id of ['missions-tab-missions', 'missions-tab-done', 'missions-tab-repositories']) {
    assert.equal(defaults[id].badge.length, 1, `pastille en attente absente : ${id}`)
    assert.equal(manga[id].badge.length, 1, `pastille en attente absente en manga : ${id}`)
    assert.notDeepEqual(manga[id].badge, defaults[id].badge, `pastille identique dans les deux thèmes : ${id}`)
  }
  // L'encre manga est plus épaisse, comme le reste de la barre.
  assert.equal(defaults['missions-tab-dashboard'].strokeWidth, 1.3)
  assert.equal(manga['missions-tab-dashboard'].strokeWidth, 1.7)
})

test('Settings montre ses trois sections dans une navigation verticale, et la section active seule', () => {
  const { api, ctx, registered, setters } = charger(
    undefined,
    [EMPTY_BAR, dashboardView(DASH_MISSIONS)],
    memorySession({ 'missions.tab': 'usage' }),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const settings = findAll(tree, 'SettingsView')[0]
  assert.ok(settings, "l'onglet Settings porte la vue à deux volets")

  // La navigation est un onglet vertical, nommé autrement que la barre du haut.
  const view = settings.fn({ ...settings.props, children: settings.children })
  const nav = findAll(view, 'div').find((node) => node.props.className === 'missions-settings-nav')
  assert.ok(nav, 'la navigation de Settings est rendue')
  assert.equal(nav.props.role, 'tablist')
  assert.equal(nav.props['aria-orientation'], 'vertical')
  assert.equal(nav.props['aria-label'], 'Settings views')

  const sections = findAll(nav, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(sections.map((node) => textOf(node)), ['Usage', 'Workflows', 'Playbook'])
  assert.equal(sections[0].props['aria-selected'], 'true', 'Usage est la section par défaut')
  assert.equal(sections[1].props['aria-selected'], 'false')
  assert.equal(sections[2].props['aria-selected'], 'false')
  assert.equal(sections[0].props['aria-controls'], 'missions-settings-panel-usage')
  assert.equal(sections[1].props['aria-controls'], 'missions-settings-panel-workflows')
  assert.equal(sections[2].props['aria-controls'], 'missions-settings-panel-playbook')

  // Le panneau est décrit par son onglet, et une seule section est montée.
  const panel = findAll(view, 'section').find((node) => node.props.role === 'tabpanel')
  assert.ok(panel, 'la section est un panneau')
  assert.equal(panel.props.id, 'missions-settings-panel-usage')
  assert.equal(panel.props['aria-labelledby'], 'missions-settings-tab-usage')
  assert.equal(findAll(panel, 'UsageTab').length, 1, 'la section Usage porte sa vue')
  assert.equal(findAll(panel, 'WorkflowsView').length, 0, 'la section Workflows ne se monte pas en double')
  assert.equal(findAll(panel, 'PlaybookView').length, 0, 'la section Playbook ne se monte pas en double')

  // Choisir Workflows bascule la section sans quitter l'onglet.
  sections[1].props.onClick()
  assert.deepEqual(setters.slice(-1), ['workflows'], 'la section change, pas l’onglet')

  // Chaque section garde son nom accessible, son icône restant décorative.
  for (const section of sections) {
    const html = renderTree(section)
    assert.equal(findAll(html, 'svg')[0].props['aria-hidden'], 'true')
    assert.match(textOf(html), /Usage|Workflows|Playbook/)
  }
})

test('une session Usage ou Workflows rouvre la section, une valeur inconnue retombe sur le dashboard', () => {
  const usage = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'usage' }))
  assert.equal(findAll(usage, 'SettingsView').length, 1, 'usage rouvre Settings')
  assert.equal(findAll(usage, 'UsageTab').length, 1, '... sur sa section Usage')
  assert.equal(findAll(usage, 'WorkflowsView').length, 0)

  const workflows = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'workflows' }))
  assert.equal(findAll(workflows, 'SettingsView').length, 1, 'workflows rouvre Settings')
  assert.equal(findAll(workflows, 'WorkflowsView').length, 1, '... sur sa section Workflows')
  assert.equal(findAll(workflows, 'UsageTab').length, 0)

  // Une valeur qui ne nomme plus rien ne ressuscite aucun onglet : dashboard.
  const unknown = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'epics' }))
  assert.equal(findAll(unknown, 'SettingsView').length, 0)
  assert.equal(findAll(unknown, 'DashboardView').length, 1)
})


const PLAYBOOK_SECTIONS = [
  "## Avant d'agir",
  '## Les gestes, dans l’ordre',
  '## Pièges observés',
  '## Preuve de sortie',
  '## Les règles',
  '## La fiche du dépôt',
].map((name) => ({ name, ok: true }))

/** Les cinq pages que le serveur liste, avec leur place dans le parcours. */
// La forme exacte de la route : `page`, `file`, `step`, `title`, `lines`,
// `exists`, `stateLine` — `name` n'en fait pas partie, le client ne doit pas
// en dépendre.
const PLAYBOOK_VIEW_PAGES = [
  { page: 'cadrage', file: 'playbook/cadrage.md', step: 'cadrage', title: 'Cadrage — la fiche du dépôt', lines: 12, exists: true, stateLine: { entry: 'to-refine', exit: 'ready' } },
  { page: 'execution', file: 'playbook/execution.md', step: 'exécution', title: 'Exécution — les gestes', lines: 200, exists: true, stateLine: { entry: 'ready', exit: 'in-review' } },
  { page: 'revue', file: 'playbook/revue.md', step: 'revue', title: 'Revue — la vérification', lines: 30, exists: true, stateLine: { entry: 'in-review', exit: 'ready-for-prod' } },
  { page: 'cloture', file: 'playbook/cloture.md', step: 'clôture', title: 'Clôture — la sortie', lines: 20, exists: true, stateLine: { entry: 'ready-for-prod', exit: 'done' } },
  { page: 'workspace', file: 'playbook/workspace.md', step: null, title: 'Workspace — la fiche du dépôt', lines: 18, exists: true, stateLine: { entry: null, exit: null } },
]

/** La page lue pour l'exécution : texte, HTML rendu et gate de l'hôte. */
const PLAYBOOK_DOC = {
  page: 'execution',
  file: 'playbook/execution.md',
  step: 'exécution',
  title: 'Exécution — les gestes',
  lines: 200,
  exists: true,
  text: '## Avant d’agir\n',
  html: '<h2 id="avant-d-agir"><span class="pb-doc-num">01</span>Avant d’agir</h2>\n<p>Un paragraphe.</p>',
  maxLines: 200,
  sections: PLAYBOOK_SECTIONS,
  stateLine: { ok: true, entry: 'ready', exit: 'in-review' },
  document: { path: 'workflows/execution.md', ok: true },
  mtimeMs: 1234,
}

/** La page lue pour le workspace : aucune ligne d'état, aucun document. */
const PLAYBOOK_WORKSPACE_DOC = {
  ...PLAYBOOK_DOC,
  page: 'workspace',
  file: 'playbook/workspace.md',
  step: null,
  title: 'Workspace — la fiche du dépôt',
  lines: 18,
  text: '# Workspace\n',
  html: '<h1>Workspace</h1>',
  stateLine: { ok: true, entry: null, exit: null },
  document: { path: null, ok: true },
}

/** Les onze hooks de `PlaybookView`, dans l'ordre de leur déclaration. */
const PLAYBOOK_HOOKS = ['view', 'chosen', 'doc', 'draft', 'baseline', 'mode', 'status', 'pageError', 'saving', 'pending', 'attempt']

/** L'état de `PlaybookView`, par défaut sur la page d'exécution, en lecture. */
function playbookStates(patch = {}) {
  const base = {
    view: { loading: false, error: null, pages: PLAYBOOK_VIEW_PAGES },
    chosen: 'execution',
    doc: PLAYBOOK_DOC,
    draft: PLAYBOOK_DOC.text,
    baseline: PLAYBOOK_DOC.text,
    mode: 'read',
    status: null,
    pageError: null,
    saving: false,
    pending: null,
    attempt: 0,
  }
  return PLAYBOOK_HOOKS.map((name) => (name in patch ? patch[name] : base[name]))
}

/** Le panneau monté sur la section Playbook, puis la vue résolue. */
function monterPlaybook(states, session = memorySession({ 'missions.tab': 'playbook' })) {
  const { api, ctx, registered, setters, queue, effects } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const panneau = registered.main({})
  const node = findAll(panneau, 'PlaybookView')[0]
  assert.ok(node, 'la section Playbook porte sa vue')
  const avant = effects.length
  queue.push(...states)
  const tree = renderTree(node)
  return { panneau, node, tree, setters, effects, session, propres: effects.slice(avant) }
}

/** Les pastilles du gate, dans l'ordre du document. */
function chipsOf(tree) {
  return findAll(tree, 'span').filter((node) => /(^|\s)pb-chip(\s|$)/.test(node.props.className ?? ''))
}

/** Laisse filer une chaîne de promesses de `fetch`, sans minuterie. */
const tick = () => new Promise((resolve) => setImmediate(resolve))

test('la section Playbook montre le parcours, le contrat et le gate de la page', () => {
  // Given la section ouverte sur l’exécution, la page à son plafond.
  const { tree } = monterPlaybook(playbookStates())

  // When / Then le rail porte les quatre étapes puis la page transversale.
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  assert.equal(steps.length, 5, 'quatre étapes et le workspace')
  assert.match(textOf(steps[0]), /01/)
  assert.match(textOf(steps[0]), /Cadrage — la fiche du dépôt/)
  assert.match(textOf(steps[0]), /to-refine → ready/)
  assert.match(textOf(steps[0]), /12 l\./)
  assert.match(textOf(steps[1]), /02/)
  assert.match(textOf(steps[1]), /ready → in-review/)
  assert.match(textOf(steps[3]), /04/)
  assert.match(textOf(steps[3]), /ready-for-prod → done/)
  assert.match(textOf(steps[4]), /§/)
  assert.match(textOf(steps[4]), /Workspace — la fiche du dépôt/)
  assert.match(textOf(steps[4]), /toutes les étapes/)
  assert.match(textOf(tree), /Transversal/)
  assert.equal(steps[1].props['aria-current'], 'true', 'l’étape de la page est courante')
  assert.equal(steps[0].props['aria-current'], 'false')

  // Then l’en-tête dit l’étape, le titre, le fichier et le compte de lignes.
  assert.match(textOf(tree), /Étape 2 sur 4 · Playbook/)
  assert.match(textOf(tree), /Exécution — les gestes/)
  assert.match(textOf(tree), /playbook\/execution\.md/)
  assert.match(textOf(tree), /200 lignes/)

  // Then le contrat porte ses deux pastilles et cite le document de l’étape.
  const pills = findAll(tree, 'span').filter((node) => node.props.className === 'pb-pill')
  assert.deepEqual(pills.map(textOf), ['Entrée · ready', 'Sortie · in-review'])
  assert.match(textOf(tree), /Document de l’étape workflows\/execution\.md/)

  // Then le gate montre les six sections, la ligne d’état, le document et le
  // budget, ambre à 200 / 200 lignes.
  const chips = chipsOf(tree)
  assert.deepEqual(chips.map(textOf), [
    '6 / 6 sections',
    'ligne d’état conforme',
    'document de l’étape cité',
    '200 / 200 lignes — plafond atteint',
  ])
  assert.doesNotMatch(chips[0].props.className, /pb-chip--warn|pb-chip--bad/)
  assert.match(chips[3].props.className, /pb-chip--warn/)
  assert.doesNotMatch(chips[3].props.className, /pb-chip--bad/)
})

test('la pastille de budget passe au rouge au-delà du plafond', () => {
  // Given une page que l’hôte annonce à 201 lignes pour 200.
  const { tree } = monterPlaybook(playbookStates({
    doc: { ...PLAYBOOK_DOC, lines: 201 },
    draft: PLAYBOOK_DOC.text,
    baseline: PLAYBOOK_DOC.text,
  }))

  // Then la pastille le dit, en rouge.
  const chip = chipsOf(tree).at(-1)
  assert.equal(textOf(chip), '201 / 200 lignes — plafond dépassé')
  assert.match(chip.props.className, /pb-chip--bad/)
})

test('la page transversale n’affiche ni état ni document d’étape', () => {
  // Given la page Workspace ouverte.
  const { tree } = monterPlaybook(playbookStates({
    chosen: 'workspace',
    doc: PLAYBOOK_WORKSPACE_DOC,
    draft: PLAYBOOK_WORKSPACE_DOC.text,
    baseline: PLAYBOOK_WORKSPACE_DOC.text,
  }))

  // Then son en-tête dit « Transversal », sans pastille d’entrée ni de sortie.
  assert.match(textOf(tree), /Transversal · Playbook/)
  const pills = findAll(tree, 'span').filter((node) => node.props.className === 'pb-pill')
  assert.equal(pills.length, 0)
  assert.doesNotMatch(textOf(tree), /Document de l’étape/)
  assert.match(textOf(tree), /Page transversale/)

  // Then le gate ne vérifie que les sections et le budget.
  assert.deepEqual(chipsOf(tree).map(textOf), ['6 / 6 sections', '18 / 200 lignes'])
})

test('le mode Lire rend le markdown du serveur, le mode Écrire montre sa source', () => {
  // Given la page ouverte en lecture.
  const lecture = monterPlaybook(playbookStates())

  // Then le document vient du HTML de l’hôte, jamais de la source brute, et
  // aucun éditeur n’est monté.
  const article = findAll(lecture.tree, 'article').find((node) => node.props.className === 'pb-doc')
  assert.equal(article.props.dangerouslySetInnerHTML.__html, PLAYBOOK_DOC.html)
  assert.equal(findAll(lecture.tree, 'textarea').length, 0)

  // When la page passe en Écrire.
  const ecriture = monterPlaybook(playbookStates({ mode: 'write' }))

  // Then la zone monospace remplace le document, avec le texte lu pour valeur
  // initiale, et les quatre gestes portent leur libellé français.
  assert.equal(findAll(ecriture.tree, 'article').length, 0)
  const champ = findAll(ecriture.tree, 'textarea').find((node) => node.props.className === 'pb-text')
  assert.equal(champ.props.value, PLAYBOOK_DOC.text)
  const libelles = findAll(ecriture.tree, 'button').map(textOf)
  for (const libelle of ['Lire', 'Écrire', 'Annuler', 'Enregistrer']) {
    assert.ok(libelles.includes(libelle), `le bouton ${libelle} est monté`)
  }
  assert.ok(!libelles.includes('Continuer l’édition'), 'la confirmation n’est pas montée sans brouillon')

  // Then la section ne porte plus aucun libellé anglais.
  const debut = SOURCE.indexOf('function PlaybookView')
  const fin = SOURCE.indexOf('function RepositoriesView')
  const source = SOURCE.slice(debut, fin)
  assert.ok(debut > -1 && fin > debut)
  for (const anglais of ['Cancel', 'Save', 'Discard', 'Keep editing', 'Unsaved changes']) {
    assert.equal(source.includes(anglais), false, `${anglais} a disparu de la section`)
  }
})

test('la lecture charge le document, puis Écrire ouvre la source lue', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: true, json: async () => PLAYBOOK_DOC }
  }
  try {
    // Given la section montée avant la lecture de la page.
    const { propres, setters } = monterPlaybook(playbookStates({ doc: null, draft: null, baseline: null }))
    const lecture = propres.find(({ fn }) => String(fn).includes('PLAYBOOK_PAGE_URL'))
    assert.ok(lecture, 'la lecture de la page est un effet de la vue')

    // When la route de page répond.
    lecture.fn()
    await tick()
    await tick()

    // Then le document, son texte et sa référence arrivent ensemble, en Lire.
    assert.equal(appels[0], 'missions/api/playbooks/page?page=execution')
    const doc = setters.filter((value) => value && typeof value === 'object' && 'html' in value).at(-1)
    assert.equal(doc.html, PLAYBOOK_DOC.html)
    assert.ok(setters.includes(PLAYBOOK_DOC.text), 'le brouillon part du texte lu')
    assert.ok(setters.includes('read'), 'la lecture repasse en mode Lire')

    // When Écrire est cliqué.
    const { tree, setters: gestes } = monterPlaybook(playbookStates())
    findAll(tree, 'button').find((node) => textOf(node) === 'Écrire').props.onClick()

    // Then le mode bascule et la zone montre le texte lu, sans rien envoyer.
    assert.deepEqual(gestes, ['write', null])
    const { tree: ecriture } = monterPlaybook(playbookStates({ mode: 'write' }))
    assert.equal(findAll(ecriture, 'textarea')[0].props.value, PLAYBOOK_DOC.text)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un enregistrement en vol ne laisse pas changer de page', () => {
  // Given un envoi en cours, avec une confirmation de brouillon déjà ouverte.
  const { tree, setters } = monterPlaybook(playbookStates({
    mode: 'write',
    draft: 'retouche locale\n',
    saving: true,
    pending: { page: 'workspace' },
  }))

  // Then le rail et les deux modes sont désarmés.
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  assert.ok(steps.every((node) => node.props.disabled === true), 'le rail attend la réponse')
  const lire = findAll(tree, 'button').find((node) => textOf(node) === 'Lire')
  assert.equal(lire.props.disabled, true)
  setters.length = 0

  // When on insiste sur une autre page, sur Lire et sur Abandonner.
  steps[4].props.onClick()
  lire.props.onClick()
  findAll(tree, 'button').find((node) => textOf(node) === 'Abandonner').props.onClick()

  // Then rien ne bouge tant que l'enregistrement n'a pas répondu.
  assert.deepEqual(setters, [])
})

test('Enregistrer envoie le texte et la version lues, puis met à jour le gate', async () => {
  const appels = []
  const enregistre = {
    ...PLAYBOOK_DOC,
    lines: 201,
    title: 'Exécution — les gestes',
    html: '<h2 id="autres"><span class="pb-doc-num">01</span>Avant d’agir</h2><p>retouche</p>',
    mtimeMs: 9999,
  }
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    appels.push({ url: String(url), options })
    return { ok: true, json: async () => enregistre }
  }
  try {
    // Given l’exécution en Écrire, une ligne ajoutée.
    const retouche = '## Avant d’agir\n\nretouche\n'
    const { tree, setters } = monterPlaybook(playbookStates({ mode: 'write', draft: retouche }))
    assert.match(textOf(tree), /Brouillon non enregistré/)

    // When le bouton Enregistrer envoie le brouillon.
    findAll(tree, 'button').find((node) => textOf(node) === 'Enregistrer').props.onClick()
    await tick()
    await tick()

    // Then la requête porte le texte et la version lue.
    assert.equal(appels[0].url, 'missions/api/playbooks/page')
    assert.equal(appels[0].options.method, 'POST')
    assert.equal(appels[0].options.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(appels[0].options.body), { page: 'execution', text: retouche, mtimeMs: 1234 })

    // Then la réponse met à jour le document et le gate sans relire la page :
    // le POST est le seul appel, et le nouveau compte de lignes et le HTML
    // enregistré sont posés ensemble.
    assert.equal(appels.length, 1, 'aucune relecture après l’enregistrement')
    const doc = setters.filter((value) => value && typeof value === 'object' && 'html' in value).at(-1)
    assert.equal(doc.lines, 201)
    assert.equal(doc.mtimeMs, 9999)
    assert.equal(doc.text, retouche)
    assert.equal(doc.html, enregistre.html)

    // Then le badge tombe, le message nomme le fichier et l’heure, et Annuler
    // redevient inactif.
    assert.equal(setters.includes(retouche), true, 'la nouvelle version enregistrée devient la référence')
    const statut = setters.filter((value) => value && typeof value === 'object' && value.kind === 'ok').at(-1)
    assert.match(statut.message, /Enregistré — playbook\/execution\.md à \d{2}:\d{2}$/)
    const { tree: rendu } = monterPlaybook(playbookStates({
      mode: 'write',
      draft: retouche,
      baseline: retouche,
      status: statut,
      doc: { ...PLAYBOOK_DOC, lines: 201, html: enregistre.html, mtimeMs: 9999 },
    }))
    assert.doesNotMatch(textOf(rendu), /Brouillon non enregistré/)
    assert.match(textOf(rendu), /201 lignes/)
    const annuler = findAll(rendu, 'button').find((node) => textOf(node) === 'Annuler')
    assert.equal(annuler.props.disabled, true)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('⌘S en mode Écrire enregistre comme le bouton', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  const vraiAjout = globalThis.document.addEventListener
  let raccourci = null
  globalThis.document.addEventListener = (type, fn) => {
    if (type === 'keydown') raccourci = fn
  }
  globalThis.fetch = async (url, options = {}) => {
    appels.push({ url: String(url), options })
    return { ok: true, json: async () => ({ ...PLAYBOOK_DOC, lines: 201, mtimeMs: 9999 }) }
  }
  try {
    // Given la page en Écrire, une ligne ajoutée.
    const { propres } = monterPlaybook(playbookStates({ mode: 'write', draft: '## Avant d’agir\n\nretouche\n' }))
    const effet = propres.find(({ fn }) => String(fn).includes("'keydown'"))
    assert.ok(effet, 'le mode Écrire arme un raccourci clavier')
    effet.fn()
    assert.ok(raccourci, 'l’écouteur est posé sur le document')

    // When ⌘S est frappé.
    let prevented = false
    raccourci({ metaKey: true, key: 's', preventDefault: () => { prevented = true } })
    await tick()
    await tick()

    // Then le même enregistrement part que par le bouton.
    assert.equal(prevented, true)
    assert.equal(appels[0].url, 'missions/api/playbooks/page')
    assert.equal(appels[0].options.method, 'POST')
    assert.equal(JSON.parse(appels[0].options.body).text, '## Avant d’agir\n\nretouche\n')
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.document.addEventListener = vraiAjout
  }
})

test('un brouillon non enregistré bloque le changement de page et le retour en lecture', () => {
  // Given l’exécution en Écrire, une ligne ajoutée.
  const brouillon = '## Avant d’agir\n\nbrouillon local\n'
  const { tree, setters } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon }))
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  setters.length = 0

  // When un clic sur le workspace demande une autre page.
  steps[4].props.onClick()

  // Then rien ne s’ouvre : la question est posée dans la section, jamais dans
  // une boîte système, et le brouillon reste affiché.
  assert.deepEqual(setters, [{ page: 'workspace' }], 'la page demandée attend la réponse')
  assert.equal(findAll(tree, 'textarea').length, 1, 'le panneau reste monté')

  // Then les deux issues sont des boutons français.
  const { tree: question } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon, pending: { page: 'workspace' } }))
  const dialogue = findAll(question, 'div').find((node) => /pb-confirm\b/.test(node.props.className ?? ''))
  assert.ok(dialogue, 'la confirmation vit dans la section')
  assert.equal(dialogue.props.role, 'alertdialog')
  assert.equal(dialogue.props['aria-label'], 'Modifications non enregistrées')
  assert.match(textOf(dialogue), /modifications non enregistrées/)
  assert.match(textOf(dialogue), /« workspace »/)
  assert.ok(findAll(dialogue, 'button').some((node) => textOf(node) === 'Continuer l’édition'))
  assert.ok(findAll(dialogue, 'button').some((node) => textOf(node) === 'Abandonner'))

  // When « Continuer l’édition » est choisi.
  const { tree: garde, setters: gardeSetters } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon, pending: { page: 'workspace' } }))
  findAll(garde, 'button').find((node) => textOf(node) === 'Continuer l’édition').props.onClick()

  // Then la question s’efface et la page ouverte ne bouge pas.
  assert.deepEqual(gardeSetters, [null])

  // When « Abandonner » est choisi.
  const { tree: abandon, setters: abandonSetters } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon, pending: { page: 'workspace' } }))
  findAll(abandon, 'button').find((node) => textOf(node) === 'Abandonner').props.onClick()

  // Then la page demandée s’ouvre, le brouillon repart du fichier et le mode
  // revient à la lecture.
  assert.deepEqual(abandonSetters, ['workspace', null, null, null, 'read', null, null])

  // Given la page en Écrire avec un brouillon.
  const lecture = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon }))
  lecture.setters.length = 0

  // When le mode Lire est demandé.
  findAll(lecture.tree, 'button').find((node) => textOf(node) === 'Lire').props.onClick()

  // Then la même confirmation bloque le retour en lecture.
  assert.deepEqual(lecture.setters, [{ mode: 'read' }])
  const { tree: retour } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon, pending: { mode: 'read' } }))
  assert.match(textOf(retour), /repasser en lecture/)
  const { tree: renduLecture, setters: lectureSetters } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon, pending: { mode: 'read' } }))
  findAll(renduLecture, 'button').find((node) => textOf(node) === 'Abandonner').props.onClick()
  assert.deepEqual(lectureSetters, ['read', PLAYBOOK_DOC.text, null, null])

  // Then jamais de boîte système : la question est du panneau.
  const debut = SOURCE.indexOf('function PlaybookView')
  const fin = SOURCE.indexOf('function RepositoriesView')
  const source = SOURCE.slice(debut, fin)
  assert.equal(/\bconfirm\(/.test(source), false)
})

test('une page inconnue retombe sur la première, jamais sur un éditeur vide', () => {
  // Given une session qui range une page que la liste ne porte plus.
  const cadrage = {
    ...PLAYBOOK_DOC,
    page: 'cadrage',
    file: 'playbook/cadrage.md',
    step: 'cadrage',
    title: 'Cadrage — la fiche du dépôt',
    lines: 12,
    text: '# Cadrage\n',
    html: '<h1>Cadrage</h1>',
    stateLine: { ok: true, entry: 'to-refine', exit: 'ready' },
    document: { path: 'workflows/cadrage.md', ok: true },
  }
  const { tree } = monterPlaybook(playbookStates({
    chosen: 'archive',
    doc: cadrage,
    draft: cadrage.text,
    baseline: cadrage.text,
  }))

  // Then la première page est ouverte, avec son en-tête.
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  assert.equal(steps[0].props['aria-current'], 'true')
  assert.match(textOf(tree), /Étape 1 sur 4 · Playbook/)
  assert.match(textOf(tree), /playbook\/cadrage\.md/)
  assert.match(textOf(tree), /12 lignes/)
})

test('une page absente du disque se lit « fichier absent » dans le rail', () => {
  // Given la liste où la revue est absente, mais l’exécution est ouverte.
  const pages = PLAYBOOK_VIEW_PAGES.map((entry) => (entry.page === 'revue'
    ? { ...entry, exists: false, lines: 0, stateLine: { entry: null, exit: null } }
    : entry))
  const { tree } = monterPlaybook(playbookStates({ view: { loading: false, error: null, pages } }))

  // Then le rail le dit, au lieu d’un état de parcours inventé.
  const steps = findAll(tree, 'button').filter((node) => String(node.props.className).startsWith('pb-step'))
  assert.match(steps[2].props.className, /pb-step--missing/)
  assert.match(textOf(steps[2]), /fichier absent/)
  assert.doesNotMatch(textOf(steps[2]), /toutes les étapes/)
  assert.doesNotMatch(textOf(steps[2]), /ready →/)
})

test('la page ouverte se range dans la session sous missions.playbook-page', () => {
  // Given la section ouverte sur l’exécution.
  const { propres, session } = monterPlaybook(playbookStates())

  // When l’effet de session s’exécute.
  const ecriture = propres.find(({ fn }) => String(fn).includes('writePlaybookPage('))
  assert.ok(ecriture, 'la page ouverte est écrite dans la session, pas seulement lue')
  ecriture.fn()

  // Then la clé porte la page ouverte.
  assert.equal(session.entries.get('missions.playbook-page'), 'execution')
})

test('l’éditeur demande les cinq pages, puis la page choisie, au serveur', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    if (String(url) === 'missions/api/playbooks') {
      return { ok: true, json: async () => ({ pages: PLAYBOOK_VIEW_PAGES }) }
    }
    return { ok: true, json: async () => PLAYBOOK_DOC }
  }
  try {
    // Given la section montée sans page encore lue.
    const { propres } = monterPlaybook(playbookStates({ chosen: null, doc: null, draft: null, baseline: null }))

    // When les effets de montage s’exécutent.
    for (const effect of propres) effect.fn()
    await tick()
    await tick()

    // Then la liste est demandée, puis le texte de la page retenue.
    assert.equal(appels[0], 'missions/api/playbooks')
    assert.match(appels[1], /^missions\/api\/playbooks\/page\?page=/)
    assert.match(appels[1], /cadrage/)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('une page illisible montre le refus du serveur et propose une page lisible', async () => {
  const refus = 'playbook/execution.md is missing'
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url) === 'missions/api/playbooks') {
      return {
        ok: true,
        json: async () => ({
          pages: PLAYBOOK_VIEW_PAGES.map((entry) => (entry.page === 'execution' ? { ...entry, exists: false, lines: 0 } : entry)),
        }),
      }
    }
    return { ok: false, json: async () => ({ error: refus }) }
  }
  try {
    // When la lecture de la page échoue.
    const { propres, setters } = monterPlaybook(playbookStates({ doc: null, draft: null, baseline: null }))
    const lecture = propres.find(({ fn }) => String(fn).includes('PLAYBOOK_PAGE_URL'))
    lecture.fn()
    await tick()
    await tick()

    // Then le refus du serveur remonte à la vue, tel qu’il est écrit.
    assert.equal(setters.filter((value) => value === refus).at(-1), refus, 'le refus de lecture arrive à l’écran')

    // Then rendu, la page absente dit le refus et cesse d’attendre.
    const rendu = monterPlaybook(playbookStates({ doc: null, draft: null, baseline: null, pageError: refus }))
    assert.match(textOf(rendu.tree), /playbook\/execution\.md is missing/)
    assert.doesNotMatch(textOf(rendu.tree), /Chargement de la page…/)

    // Then la première page lisible s’ouvre d’un clic.
    const retour = findAll(rendu.tree, 'button').find((node) => textOf(node) === 'Ouvrir « cadrage »')
    assert.ok(retour, 'une page illisible propose une page lisible')
    retour.props.onClick()
    assert.ok(rendu.setters.includes('cadrage'), 'le clic ouvre la page proposée')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un refus du serveur s’affiche avec sa cause et n’écrit rien', async () => {
  const manque = 'playbook/execution.md : section manquante « Les règles »'
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: 'page invalid', errors: [manque] }) })
  try {
    // Given l’exécution en Écrire, une section retirée.
    const { tree, setters } = monterPlaybook(playbookStates({ mode: 'write', draft: 'court\n' }))

    // When Enregistrer envoie le brouillon fautif.
    findAll(tree, 'button').find((node) => textOf(node) === 'Enregistrer').props.onClick()
    await tick()
    await tick()

    // Then le refus arrive avec la liste de checkPage.
    const refus = setters.filter((value) => value && typeof value === 'object' && value.kind === 'error').at(-1)
    assert.deepEqual(refus, { kind: 'error', message: 'page invalid', errors: [manque] })

    // Then rendu, le refus est une alerte et chaque manque un vrai texte,
    // tandis que le gate reste celui de la version enregistrée.
    const { tree: rendu } = monterPlaybook(playbookStates({ mode: 'write', draft: 'court\n', status: refus }))
    const alerte = findAll(rendu, 'div').find((node) => /pb-status pb-status--error/.test(node.props.className ?? ''))
    assert.equal(alerte.props.role, 'alert')
    assert.match(textOf(alerte), /page invalid/)
    assert.equal(textOf(findAll(alerte, 'li')[0]), manque)
    const budget = chipsOf(rendu).at(-1)
    assert.equal(textOf(budget), '200 / 200 lignes — plafond atteint')
    assert.match(budget.props.className, /pb-chip--warn/)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un conflit de version nomme le fichier changé et garde le brouillon', async () => {
  const conflit = 'playbook/execution.md changed since it was read'
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: conflit }) })
  try {
    // Given l’exécution en Écrire, une ligne ajoutée, la version de la lecture.
    const brouillon = '## Avant d’agir\n\nretouche locale\n'
    const { tree, setters } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon }))

    // When Enregistrer rencontre un fichier modifié sur le disque.
    findAll(tree, 'button').find((node) => textOf(node) === 'Enregistrer').props.onClick()
    await tick()
    await tick()

    // Then le 409 nomme le fichier changé et le brouillon reste affiché.
    const refus = setters.filter((value) => value && typeof value === 'object' && value.kind === 'error').at(-1)
    assert.equal(refus.message, conflit)
    assert.deepEqual(setters.filter((value) => typeof value === 'string'), [], 'le brouillon n’est pas effacé')
    const { tree: rendu } = monterPlaybook(playbookStates({ mode: 'write', draft: brouillon, status: refus }))
    assert.match(textOf(rendu), new RegExp(conflit.replace(/[/.]/g, '\\$&')))
    assert.equal(findAll(rendu, 'textarea').find((node) => node.props.className === 'pb-text').props.value, brouillon)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('Annuler et Enregistrer restent fermés sans retouche, et s’ouvrent au premier caractère', () => {
  const gestes = (tree) => findAll(tree, 'button').filter((node) => ['Annuler', 'Enregistrer', 'Enregistrement…'].includes(textOf(node)))

  // Sans retouche, enregistrer n'aurait rien à écrire et annuler rien à rendre.
  const propre = monterPlaybook(playbookStates({ mode: 'write' }))
  assert.deepEqual(gestes(propre.tree).map((node) => node.props.disabled), [true, true])

  // Un caractère de plus réveille les deux gestes.
  const retouche = monterPlaybook(playbookStates({ mode: 'write', draft: '## Avant d’agir\n\nretouche\n' }))
  assert.deepEqual(gestes(retouche.tree).map((node) => node.props.disabled), [false, false])

  // Pendant l'envoi, les deux se referment — un second clic ne double pas l'écriture.
  const envoi = monterPlaybook(playbookStates({ mode: 'write', draft: '## Avant d’agir\n\nretouche\n', saving: true }))
  assert.deepEqual(gestes(envoi.tree).map((node) => node.props.disabled), [true, true])
})

test('Annuler rend le brouillon au dernier état enregistré', () => {
  const { tree, setters } = monterPlaybook(playbookStates({ mode: 'write', draft: 'retouche non enregistrée\n' }))
  findAll(tree, 'button').find((node) => textOf(node) === 'Annuler').props.onClick()
  assert.deepEqual(setters, ['## Avant d’agir\n', { kind: 'ok', message: 'Modifications annulées.' }])
})

test('la page Playbook a ses règles, l’onglet son glyphe dans les deux thèmes', () => {
  // Le rail large fait 208 px, et l'étape courante porte la pastille pleine.
  assert.match(regle('.pb-path-layout'), /grid-template-columns: 208px minmax\(0, 1fr\)/)
  assert.match(regle('.pb-step[aria-current="true"] .pb-step-num'), /background: var\(--dsw-alias-label-primary/)
  // Le document rendu et son éditeur monospace.
  assert.match(regle('.pb-doc table'), /border-collapse: collapse/)
  assert.match(regle('.pb-text'), /font-family: var\(--dsw-font-mono/)
  // Le refus liste ses manques en rouge.
  assert.match(regle('.pb-errors'), /color: #a33a2a/)
  // Un dessin par thème, et un seul : le glyphe suit le thème actif.
  assert.equal((SOURCE.match(/playbook: \[/g) ?? []).length, 2)
  assert.match(SOURCE, /missions-tab-icon-\$\{id\}/)
})

test('sous Settings, le tick ne relit pas la liste des missions ouvertes', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  const vraiSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 0 }
  globalThis.fetch = async (url, init = {}) => {
    appels.push({ url: String(url), method: init.method ?? 'GET' })
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { api, ctx, registered, effects } = charger(
      undefined,
      [EMPTY_BAR, dashboardView(DASH_MISSIONS)],
      memorySession({ 'missions.tab': 'usage' }),
    )
    api.apply(ctx)
    registered.main({})
    // Les effets joués comme React les jouerait au montage : la lecture monte,
    // le tick s'arme.
    for (const effect of effects) effect.fn()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(appels.map((appel) => appel.url), ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'], 'le montage lit l’ouvert et les trois pastilles')

    // Le tick suit le périmètre de la section : ni tracker, ni liste ouverte.
    const tickEffect = effects.find((effect) => String(effect.fn).includes('REFRESH_MS'))
    assert.ok(tickEffect, 'le tick est armé')
    assert.equal(tickEffect.deps[3], false, 'le tick dépend du périmètre lu, pas de l’onglet : ici Settings')

    appels.length = 0
    assert.ok(tick, 'le tick est un intervalle')
    tick()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(appels.map((appel) => appel.url), ['missions/api/repositories/count'], 'Settings ne relit que la pastille')
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.setInterval = vraiSetInterval
  }
})

test('ouvrir Done lit les closes une fois, sans toucher à la liste ouverte', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(url)
    return { json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    // Onglet Missions : le montage lit l'ouvert, l'effet de Done ne lit rien.
    const ouvert = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'missions' }))
    ouvert.api.apply(ouvert.ctx)
    ouvert.registered.main({})
    const montageOuvert = ouvert.effects.find((effect) => String(effect.fn).includes('loadRepositoryCount()') && String(effect.fn).includes('loadDoneCount()'))
    const doneOuvert = ouvert.effects.find((effect) => String(effect.fn).includes("if (tab !== 'done')"))
    montageOuvert.fn()
    doneOuvert.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(appels, ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'])
    assert.equal(doneOuvert.deps[0], 'missions')

    // Onglet Done : les mêmes effets ne lisent que les closes.
    appels.length = 0
    const done = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'done' }))
    done.api.apply(done.ctx)
    done.registered.main({})
    const montageDone = done.effects.find((effect) => String(effect.fn).includes('loadRepositoryCount()') && String(effect.fn).includes('loadDoneCount()'))
    const doneEffect = done.effects.find((effect) => String(effect.fn).includes("if (tab !== 'done')"))
    montageDone.fn()
    doneEffect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(appels, ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count', 'missions/api/list?done=1'])
    assert.equal(doneEffect.deps[0], 'done')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un clic sur l’onglet Repositories bascule le panneau et ferme le volet', () => {
  const { api, ctx, registered, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const tree = registered.main({})

  const boutons = findAll(tree, 'button').filter((button) => button.props.role === 'tab')
  assert.equal(boutons.length, 6, 'Dashboard, Missions, Done, Tasks, Repositories, Settings')
  const bouton = boutons.find((button) => button.props.id === 'missions-tab-repositories')
  assert.ok(bouton, 'l’onglet a un identifiant stable')
  assert.equal(bouton.props['aria-selected'], 'false')
  assert.equal(bouton.props['aria-controls'], 'missions-view-repositories')

  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: true, json: async () => ({}) }
  }
  try {
    bouton.props.onClick()
    // Le changement d'onglet écrit l'onglet puis vide la sélection du volet :
    // un dépôt choisi dans l'onglet ne survit pas à un autre onglet.
    assert.deepEqual(setters.slice(-2), ['repositories', null])
    // Le clic ne relit pas le compte : la pastille a déjà sa valeur, et ce sont
    // le montage et le tick qui la rafraîchissent. Le scan, lui, appartient au
    // montage de la vue de l'onglet, joué séparément plus bas. Le seul appel du
    // clic est le geste qu'il compte, jamais une lecture.
    assert.equal(appels.includes('missions/api/repositories/count'), false, 'le clic ne relit pas le compte')
    assert.deepEqual(appels, ['missions/api/usage'], 'le clic ne paie que le geste qu’il compte')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

/** La pastille d'un onglet, quelle qu'en soit la forme : le chiffre ou le loader. */
function pastilleDe(bouton) {
  return findAll(bouton, 'span').find((span) => String(span.props.className ?? '').split(' ').includes('missions-tab-count'))
}

/** La pastille d'un onglet encore en attente de son compte. */
function pastilleEnAttente(bouton) {
  return findAll(bouton, 'span').find((span) => String(span.props.className ?? '').split(' ').includes('missions-tab-count-loader'))
}

test('l’onglet Repositories porte son compte, et une pastille en attente avant de le connaître', () => {
  const panneau = (states) => {
    const { api, ctx, registered } = charger(undefined, states, memorySession())
    api.apply(ctx)
    return registered.main({})
  }
  const onglet = (tree, id) => findAll(tree, 'button').find((button) => button.props.id === `missions-tab-${id}`)

  // Compte lu : la pastille est celle de Missions — même classe, même style —
  // et elle porte les dépôts de la racine, pas le total du scan (30 clones,
  // 39 entrées sur ce poste).
  const avec = panneau(repositoriesStates(scanReady(REPO_SCAN), null, 30))
  assert.equal(textOf(pastilleDe(onglet(avec, 'repositories'))), '30')
  assert.equal(SOURCE.includes("const REPOSITORIES_COUNT_URL = 'missions/api/repositories/count'"), true)
  // Missions garde la sienne, sur la liste ouverte : deux comptes, deux sources.
  const ouvertes = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  assert.equal(textOf(pastilleDe(onglet(avec, 'missions'))), String(ouvertes))
  // Un compte prouvé ne porte pas de loader.
  assert.equal(pastilleEnAttente(onglet(avec, 'repositories')), undefined)

  // Aucune réponse encore : la pastille est là, à sa place dans le gabarit du
  // chiffre, et porte le dessin de rafraîchissement du thème au lieu d'un 0 que
  // rien ne prouve.
  const avant = panneau([EMPTY_BAR, vueSansReponse()])
  const attente = pastilleDe(onglet(avant, 'repositories'))
  assert.equal(attente.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(attente.props.title, 'Loading…', 'la pastille en attente se nomme')
  assert.equal(textOf(attente), '', 'aucun chiffre avant la première réponse')

  // Le dessin est décoratif : le loader ne change ni le nom de l'onglet ni son
  // rôle de tabulation.
  const rendu = renderTree(onglet(avant, 'repositories'))
  const dessin = findAll(pastilleEnAttente(rendu), 'svg')
  assert.equal(dessin.length, 1, 'la pastille en attente porte le dessin du thème')
  assert.equal(dessin[0].props['aria-hidden'], 'true', 'le dessin ne double pas le nom')
  assert.equal(textOf(rendu), 'Repositories', 'le loader n’ajoute aucun mot au nom')
  assert.equal(onglet(avant, 'repositories').props.role, 'tab')
  assert.equal(onglet(avant, 'repositories').props['aria-selected'], 'false')

  const missionsAttente = pastilleDe(onglet(avant, 'missions'))
  assert.equal(missionsAttente.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(missionsAttente.props.title, 'Loading…')
  assert.equal(textOf(onglet(avant, 'missions')), 'Missions', 'aucun chiffre avant la première réponse')
})

/** L'onglet d'une barre de test, par identifiant. */
function ongletDe(tree, id) {
  return findAll(tree, 'button').find((button) => button.props.id === `missions-tab-${id}`)
}

test('le montage sans réponse laisse la pastille de Missions en attente', () => {
  // Given un panneau monté avant la première réponse de la liste ouverte
  const tree = monter([EMPTY_BAR, vueSansReponse()], memorySession())
  // When la barre est rendue
  const bouton = ongletDe(tree, 'missions')
  // Then la pastille attend le compte, sans porter de chiffre
  const pill = pastilleDe(bouton)
  assert.equal(pill.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(pill.props.title, 'Loading…')
  assert.equal(textOf(pill), '')
  const rendu = renderTree(bouton)
  assert.equal(findAll(pastilleEnAttente(rendu), 'svg').length, 1, 'la pastille en attente porte le dessin du thème')
  assert.equal(textOf(rendu), 'Missions', 'le loader n’ajoute aucun mot au nom')
  assert.equal(bouton.props.role, 'tab')
  assert.equal(bouton.props['aria-selected'], 'false')
})

test('une première réponse entière et vide prouve le zéro de Missions', async () => {
  const vraiFetch = globalThis.fetch
  const repondre = (payload) => async (url) => {
    const cible = String(url)
    if (cible === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
    if (cible === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
    return { ok: true, json: async () => payload }
  }
  try {
    // Given un panneau monté avant la première réponse, et une réponse vide et entière
    globalThis.fetch = repondre({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' })
    const { api, ctx, registered, effects, setters } = charger(undefined, [EMPTY_BAR, vueSansReponse()], memorySession())
    api.apply(ctx)
    registered.main({})
    // When le montage lit la liste
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // Then la réponse entière publie un compte prouvé, vide, et la pastille affiche 0
    const publie = vuesPubliees(setters, vueSansReponse()).find((next) => next.workspaceId === 'w')
    assert.ok(publie, 'la réponse entière prouve le compte')
    assert.equal(publie.count, 0)
    assert.deepEqual(publie.missions, [])
    const rendu = monter([EMPTY_BAR, publie], memorySession())
    assert.equal(textOf(pastilleDe(ongletDe(rendu, 'missions'))), '0')
    assert.equal(pastilleEnAttente(ongletDe(rendu, 'missions')), undefined)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('une première réponse entière publie le compte de la liste ouverte', async () => {
  const vraiFetch = globalThis.fetch
  const repondre = (payload) => async (url) => {
    const cible = String(url)
    if (cible === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
    if (cible === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
    return { ok: true, json: async () => payload }
  }
  try {
    // Given un panneau monté avant la première réponse, et la liste ouverte entière
    globalThis.fetch = repondre({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' })
    const { api, ctx, registered, effects, setters } = charger(undefined, [EMPTY_BAR, vueSansReponse()], memorySession())
    api.apply(ctx)
    registered.main({})
    // When le montage lit la liste
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // Then la pastille publie le compte des missions ouvertes, sans loader
    const publie = vuesPubliees(setters, vueSansReponse()).find((next) => next.workspaceId === 'w')
    assert.ok(publie, 'la réponse entière prouve le compte')
    const ouvertes = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
    assert.equal(publie.count, ouvertes)
    const rendu = monter([EMPTY_BAR, publie], memorySession())
    assert.equal(textOf(pastilleDe(ongletDe(rendu, 'missions'))), String(ouvertes))
    assert.equal(pastilleEnAttente(ongletDe(rendu, 'missions')), undefined)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un premier échec de la liste laisse la pastille de Missions en attente, sans zéro', async () => {
  const vraiFetch = globalThis.fetch
  // Given un panneau monté avant la première réponse, et une lecture qui échoue
  const { api, ctx, registered, effects, setters } = charger(undefined, [EMPTY_BAR, vueSansReponse(), 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  try {
    globalThis.fetch = async () => { throw new Error('offline') }
    // When le montage lit la liste
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // Then l'échec est publié sans prouver de compte, et la pastille attend toujours
    const echec = vuesPubliees(setters, vueSansReponse()).find((next) => next.errors.length > 0)
    assert.ok(echec, 'l’échec de la liste est publié')
    assert.equal(echec.count, null)
    assert.deepEqual(echec.missions, [])
    const enEchec = monter([EMPTY_BAR, echec, 'missions'], memorySession())
    assert.equal(textOf(ongletDe(enEchec, 'missions')), 'Missions', 'aucun chiffre, pas même 0')
    assert.equal(pastilleEnAttente(ongletDe(enEchec, 'missions')).props.className, 'missions-tab-count missions-tab-count-loader')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le bandeau d’erreur d’une liste en échec reste celui de la vue', () => {
  // Given une vue en échec, jamais prouvée
  const vue = { ...vueSansReponse(), loading: false, errors: [{ project: 'panel', message: 'read failed' }] }
  // When le panneau est rendu sur l'onglet Missions
  const tree = monter([EMPTY_BAR, vue, 'missions'], memorySession())
  // Then le bandeau vient de la vue, et la pastille attend sans le doubler
  assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors').length, 1)
  assert.equal(pastilleEnAttente(ongletDe(tree, 'missions')).props.className, 'missions-tab-count missions-tab-count-loader')
})

test('le tick de 60 s retente la liste après un premier échec et publie le compte', async () => {
  const vraiFetch = globalThis.fetch
  const vraiSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 1 }
  const { api, ctx, registered, effects, setters } = charger(undefined, [EMPTY_BAR, vueSansReponse(), 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  // Given un panneau dont la première lecture a échoué, et le tick armé
  effects.find((effect) => String(effect.fn).includes('REFRESH_MS')).fn()
  try {
    globalThis.fetch = async () => { throw new Error('offline') }
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // When le tick relit la liste
    globalThis.fetch = async (url) => {
      const cible = String(url)
      if (cible === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
      if (cible === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
      return { ok: true, json: async () => ({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    setters.length = 0
    tick()
    await new Promise((done) => setTimeout(done, 0))
    // Then la réponse entière prouve le compte des missions ouvertes
    const prouve = vuesPubliees(setters, vueSansReponse()).find((next) => next.workspaceId === 'w')
    assert.ok(prouve, 'le tick publie le compte prouvé')
    const ouvertes = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
    assert.equal(prouve.count, ouvertes)
    const rendu = monter([EMPTY_BAR, prouve], memorySession())
    assert.equal(textOf(pastilleDe(ongletDe(rendu, 'missions'))), String(ouvertes))
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.setInterval = vraiSetInterval
  }
})

test('le Refresh explicite garde le chiffre de Missions pendant la relecture', async () => {
  const vraiFetch = globalThis.fetch
  const ouvertes = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const prouve = { loading: false, count: ouvertes, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  // Given une liste déjà prouvée, son chiffre affiché, et le Refresh de la vue
  const avant = monter([EMPTY_BAR, prouve, 'missions'], memorySession())
  assert.equal(textOf(pastilleDe(ongletDe(avant, 'missions'))), String(ouvertes))
  const { api, ctx, registered, setters } = charger(undefined, [EMPTY_BAR, prouve, 'missions'], memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }) })
    setters.length = 0
    // When le Refresh explicite relit la liste
    await findAll(tree, 'MissionsView')[0].props.onRefresh()
    // Then l'état de chargement reste prouvé, et la pastille ne repasse pas par le loader
    const pendant = setters.filter((next) => typeof next === 'function').map((update) => update(prouve)).find((next) => next.loading === true)
    assert.ok(pendant, 'la relecture passe par l’état chargement')
    assert.equal(pendant.count, ouvertes)
    const enCours = monter([EMPTY_BAR, pendant, 'missions'], memorySession())
    assert.equal(textOf(pastilleDe(ongletDe(enCours, 'missions'))), String(ouvertes))
    assert.equal(pastilleEnAttente(ongletDe(enCours, 'missions')), undefined)
    assert.ok(vuesPubliees(setters, prouve).some((next) => next.count === ouvertes && next.missions.length === DASH_MISSIONS.length))
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le tick silencieux relit la liste sans dé-prouver le compte de Missions', async () => {
  const vraiFetch = globalThis.fetch
  const vraiSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 1 }
  const ouvertes = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const prouve = { loading: false, count: ouvertes, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered, effects, setters } = charger(undefined, [EMPTY_BAR, prouve, 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  // Given une liste déjà prouvée et le tick armé
  effects.find((effect) => String(effect.fn).includes('REFRESH_MS')).fn()
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }) })
    setters.length = 0
    // When le tick relit la liste en silence
    tick()
    // Then aucun état de chargement n'est publié, et la réponse prolonge le compte prouvé
    assert.equal(setters.length, 0)
    await new Promise((done) => setTimeout(done, 0))
    const apres = vuesPubliees(setters, prouve).find((next) => next.count === ouvertes && next.missions.length === DASH_MISSIONS.length)
    assert.ok(apres, 'la réponse entière prolonge le compte prouvé')
    const rendu = monter([EMPTY_BAR, apres], memorySession())
    assert.equal(textOf(pastilleDe(ongletDe(rendu, 'missions'))), String(ouvertes))
    assert.equal(pastilleEnAttente(ongletDe(rendu, 'missions')), undefined)
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.setInterval = vraiSetInterval
  }
})

test('une relecture partielle laisse le chiffre de Missions déjà prouvé', async () => {
  const vraiFetch = globalThis.fetch
  const vraiSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 1 }
  const ouvertes = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const prouve = { loading: false, count: ouvertes, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered, effects, setters } = charger(undefined, [EMPTY_BAR, prouve, 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  // Given une liste déjà prouvée et une relecture qui revient partielle
  effects.find((effect) => String(effect.fn).includes('REFRESH_MS')).fn()
  try {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ missions: [DASH_MISSIONS[0]], errors: [{ project: 'socle', message: 'open missions: boom' }] }),
    })
    setters.length = 0
    // When le tick silencieux relit la liste
    tick()
    await new Promise((done) => setTimeout(done, 0))
    // Then la réponse partielle laisse le compte publié et la pastille chiffrée
    const partielle = vuesPubliees(setters, prouve).find((next) => next.errors.length > 0)
    assert.ok(partielle, 'la réponse partielle est publiée avec ses erreurs')
    assert.equal(partielle.count, ouvertes)
    const rendu = monter([EMPTY_BAR, partielle], memorySession())
    assert.equal(textOf(pastilleDe(ongletDe(rendu, 'missions'))), String(ouvertes))
    assert.equal(pastilleEnAttente(ongletDe(rendu, 'missions')), undefined)
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.setInterval = vraiSetInterval
  }
})

test('un Refresh explicite en échec laisse le chiffre de Missions déjà prouvé', async () => {
  const vraiFetch = globalThis.fetch
  const ouvertes = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const prouve = { loading: false, count: ouvertes, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered, setters } = charger(undefined, [EMPTY_BAR, prouve, 'missions'], memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  try {
    // Given une liste déjà prouvée, et un Refresh explicite qui échoue
    globalThis.fetch = async () => { throw new Error('offline') }
    setters.length = 0
    // When le Refresh relit la liste
    await findAll(tree, 'MissionsView')[0].props.onRefresh()
    // Then l'échec est publié, le compte prouvé reste et la pastille reste chiffrée
    const echec = vuesPubliees(setters, prouve).find((next) => next.errors.length > 0)
    assert.ok(echec, 'l’échec du Refresh est publié')
    assert.equal(echec.count, ouvertes)
    const enEchec = monter([EMPTY_BAR, echec, 'missions'], memorySession())
    assert.equal(textOf(pastilleDe(ongletDe(enEchec, 'missions'))), String(ouvertes))
    assert.equal(pastilleEnAttente(ongletDe(enEchec, 'missions')), undefined)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

/**
 * Les états du panneau pour la pastille de Done : le compte vit dans l'état de
 * la vue close, avec ses lignes et ses erreurs.
 */
function doneCountStates(count, { tab = 'dashboard', missions = [], errors = [] } = {}) {
  return [
    EMPTY_BAR,
    dashboardView(DASH_MISSIONS),
    tab,
    '',
    { ...EMPTY_BAR.filters },
    null,
    'default',
    null,
    EMPTY_BAR,
    { loading: false, missions, errors, workspaceId: 'w', workspaceRoot: '/w', count },
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    null,
    'usage',
  ]
}

/** La pastille de l'onglet Done, telle que la barre la rend. */
function pastilleDone(tree) {
  const bouton = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-done')
  const span = pastilleDe(bouton)
  return span === undefined ? undefined : textOf(span)
}

/** Le lecteur du compte de Done, retrouvé par la route qu'il appelle. */
function lecteurDeDone(effects) {
  for (const effect of effects) {
    const dep = (effect.deps ?? []).find((item) => typeof item === 'function' && String(item).includes('DONE_COUNT_URL'))
    if (dep) return dep
  }
  return null
}

test('l’onglet Done porte le compte lu au montage, sans ouvrir ses lignes', () => {
  // Le compte publié s'affiche sur la barre, l'onglet resté fermé.
  const deux = monter(doneCountStates(2), memorySession())
  assert.equal(findAll(deux, 'DashboardView').length, 1, 'l’onglet Done reste fermé')
  assert.equal(pastilleDone(deux), '2')

  // Zéro est un compte prouvé : il s'affiche, il ne s'efface pas.
  assert.equal(pastilleDone(monter(doneCountStates(0), memorySession())), '0')

  // Aucun nombre encore : la pastille en attente porte le loader du thème,
  // jamais un 0 que rien ne prouve.
  const attente = monter(doneCountStates(null), memorySession())
  assert.equal(pastilleDone(attente), '', 'aucun chiffre avant la première réponse')
  const bouton = findAll(attente, 'button').find((node) => node.props.id === 'missions-tab-done')
  const loader = pastilleEnAttente(bouton)
  assert.equal(loader.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(loader.props.title, 'Loading…')
  assert.equal(findAll(pastilleEnAttente(renderTree(bouton)), 'svg').length, 1, 'la pastille en attente porte le dessin du thème')

  // La pastille ne s'invente pas un compte : la vue close seule le porte, et le
  // loader ne se dessine que tant que ce compte vaut `null`.
  assert.match(SOURCE, /if \(entry\.badge === 'done'\) return typeof doneView\.count === 'number' \? \{ count: doneView\.count \} : \{ loading: true \}/)
})

test('le compte de Done est lu au montage, sur sa route, sans payer les lignes closes', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const cible = String(url)
    appels.push(cible)
    if (cible === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 2, errors: [] }) }
    if (cible === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 4 }) }
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { api, ctx, registered, effects, setters } = charger(undefined, doneCountStates(null), memorySession())
    api.apply(ctx)
    registered.main({})
    const montage = effects.find((effect) => String(effect.fn).includes('loadDoneCount()'))
    assert.ok(montage, 'le compte de Done est une dépendance de l’effet de montage')
    await montage.fn()
    await new Promise((done) => setTimeout(done, 0))

    // Une seule route dédiée : le montage ne paie aucune ligne close.
    assert.deepEqual(appels, ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'])
    assert.equal(appels.some((url) => url.includes('done=1')), false, 'le montage ne lit aucune ligne close')

    // Le nombre lu est publié tel quel, prêt pour la pastille.
    const publie = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ count: null }))
      .find((next) => next.count === 2)
    assert.ok(publie, 'le compte lu est publié dans la vue close')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un compte de Done raté ou partiel ne publie aucun nombre, et n’allume pas de bandeau', async () => {
  const vraiFetch = globalThis.fetch
  const { api, ctx, registered, effects, setters } = charger(undefined, doneCountStates(3), memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  const lecture = lecteurDeDone(effects)
  assert.ok(lecture, 'le compte de Done est une dépendance de l’effet de montage')

  try {
    const lectures = [
      async () => { throw new Error('offline') },
      async () => ({ ok: false, status: 500, json: async () => ({ error: 'count failed' }) }),
      async () => ({ ok: true, json: async () => ({ count: 5, errors: [{ project: 'missions', message: 'done missions: boom' }] }) }),
    ]
    for (const reponse of lectures) {
      globalThis.fetch = (url) => {
        assert.equal(String(url), 'missions/api/done/count')
        return reponse()
      }
      const avant = setters.length
      await lecture()
      assert.equal(setters.length, avant, 'un échec ou un compte partiel ne pousse aucun nombre')
    }

    // La pastille garde le compte déjà prouvé, et aucune lecture de compte
    // n'allume le bandeau : seules les listes le portent.
    assert.equal(pastilleDone(tree), '3')
    assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors').length, 0)

    // La lecture complète publie, zéro compris.
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ count: 0, errors: [] }) })
    await lecture()
    const publie = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ count: 3 }))
      .find((next) => next.count === 0)
    assert.ok(publie, 'un zéro prouvé est publiable')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('ouvrir Done fixe la pastille au nombre de lignes closes, une lecture partielle la laisse', async () => {
  const closed = DASH_MISSIONS.find((mission) => mission.key === 'MIS-6')
  const opened = DASH_MISSIONS.find((mission) => mission.key === 'MIS-1')
  const vraiFetch = globalThis.fetch

  const { api, ctx, registered, effects, setters } = charger(undefined, doneCountStates(9, { tab: 'done' }), memorySession())
  api.apply(ctx)
  registered.main({})
  const ouverture = effects.find((effect) => String(effect.fn).includes("if (tab !== 'done')"))
  assert.ok(ouverture, 'l’ouverture de Done paie sa lecture')

  try {
    // Le serveur promet le périmètre clos : le client ne compte que les lignes
    // closes, et la pastille prend leur nombre, pas celui de la charge reçue.
    globalThis.fetch = async (url) => {
      assert.equal(String(url), 'missions/api/list?done=1')
      return { ok: true, json: async () => ({ missions: [closed, opened], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    await ouverture.fn()
    await new Promise((done) => setTimeout(done, 0))
    const complete = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], errors: [], count: 9 }))
      .find((next) => next.count === 1)
    assert.ok(complete, 'une lecture complète fixe le compte aux lignes closes')

    // Une lecture qui revient avec des erreurs n'a pas de compte à prouver :
    // celui déjà affiché reste.
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ missions: [closed], errors: [{ project: 'missions', message: 'done missions: boom' }] }),
    })
    await ouverture.fn()
    await new Promise((done) => setTimeout(done, 0))
    const partielle = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], errors: [], count: 9 }))
      .find((next) => next.count === 9)
    assert.ok(partielle, 'une lecture partielle laisse le compte publié')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

/** Le lecteur du compte tel que le panneau l'arme : une dépendance de son effet de montage. */
function lecteurDeCompte(effects) {
  for (const effect of effects) {
    const dep = (effect.deps ?? []).find((item) => typeof item === 'function' && String(item).includes('REPOSITORIES_COUNT_URL'))
    if (dep) return dep
  }
  return null
}

test('le compte est lu au montage, sur Dashboard comme sur Missions, et jamais le scan', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const cible = String(url)
    appels.push(cible)
    if (cible === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 30 }) }
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    // La lecture n'attend pas l'onglet Repositories : c'est tout l'objet de la
    // pastille. Sur les deux onglets du tracker, le compte part une fois, et le
    // scan — qui coûte deux appels git par dépôt — pas du tout.
    for (const onglet of ['dashboard', 'missions']) {
      appels.length = 0
      const { api, ctx, registered, effects } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': onglet }))
      api.apply(ctx)
      registered.main({})
      const montage = effects.find((effect) => String(effect.fn).includes('loadRepositoryCount()') && String(effect.fn).includes('loadDoneCount()'))
      assert.ok(montage, `le montage lit le compte (onglet ${onglet})`)
      montage.fn()
      await new Promise((done) => setTimeout(done, 0))
      assert.deepEqual(
        appels,
        ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'],
        `onglet ${onglet} : le compte une fois, le scan jamais`,
      )
      assert.equal(appels.filter((url) => url === 'missions/api/repositories').length, 0)
    }
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un échec du compte garde la pastille, sans bandeau, et le tick retente', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  const vraiInterval = globalThis.setInterval
  const vraiClear = globalThis.clearInterval
  const ongletRepositories = (tree) => findAll(tree, 'button').find((button) => button.props.id === 'missions-tab-repositories')
  const pastille = (tree) => {
    const span = findAll(ongletRepositories(tree), 'span').find((node) => node.props.className === 'missions-tab-count')
    return span === undefined ? undefined : textOf(span)
  }
  const bandeaux = (tree) => findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors')

  const { api, ctx, registered, effects, setters } = charger(undefined, repositoriesStates(scanReady(REPO_SCAN), null, 30), memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  assert.equal(pastille(tree), '30', 'une pastille déjà affichée part du compte connu')

  const lecture = lecteurDeCompte(effects)
  assert.ok(lecture, 'le compte est une dépendance de l’effet de montage')

  try {
    // Un échec ne pousse aucun compte : la pastille garde le sien, aucun 0
    // n'est affiché, et une pastille n'allume pas de bandeau.
    globalThis.fetch = async (url) => { appels.push(String(url)); throw new Error('offline') }
    const avant = setters.length
    await lecture()
    assert.equal(setters.length, avant, 'un échec ne pousse aucun compte')
    assert.deepEqual(appels, ['missions/api/repositories/count'], 'le compte est relu, une fois')
    assert.equal(pastille(tree), '30', 'la pastille garde sa valeur')
    assert.equal(bandeaux(tree).length, 0, 'une pastille n’allume pas de bandeau')

    // Le tick de 60 s retente, quel que soit l'onglet : on arme l'intervalle et
    // on joue son tour à la main, comme le demande la preuve.
    let tour = null
    globalThis.setInterval = (callback) => { tour = callback; return 1 }
    globalThis.clearInterval = () => {}
    const tick = effects.find((effect) => String(effect.fn).includes('setInterval'))
    assert.ok(tick, 'le panneau arme son tick de 60 s')
    const arreter = tick.fn()
    assert.equal(typeof arreter, 'function', 'le tick se démonte avec le panneau')

    // La relecture réussit : le compte est republié, toujours sans bandeau.
    globalThis.fetch = async (url) => {
      appels.push(String(url))
      if (String(url) === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 31 }) }
      return { ok: true, json: async () => ({ missions: [], errors: [] }) }
    }
    tour()
    await new Promise((done) => setTimeout(done, 0))
    assert.ok(setters.includes(31), 'le tick republie le compte lu')
    assert.equal(bandeaux(tree).length, 0, 'aucun bandeau après un échec puis un succès')
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.setInterval = vraiInterval
    globalThis.clearInterval = vraiClear
  }

  // La valeur republiée est celle que la pastille affiche.
  const apres = charger(undefined, repositoriesStates(scanReady(REPO_SCAN), null, 31), memorySession())
  apres.api.apply(apres.ctx)
  const arbre = apres.registered.main({})
  assert.equal(pastille(arbre), '31')
})

test('un premier échec du compte laisse la pastille en attente, sans zéro ni bandeau', async () => {
  const vraiFetch = globalThis.fetch
  const ongletRepositories = (tree) => findAll(tree, 'button').find((button) => button.props.id === 'missions-tab-repositories')
  const bandeaux = (tree) => findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors')

  // Aucun compte prouvé : la pastille porte le loader dès le montage.
  const { api, ctx, registered, effects, setters } = charger(undefined, repositoriesStates(scanReady(REPO_SCAN), null, null), memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  assert.equal(pastilleEnAttente(ongletRepositories(tree)).props.className, 'missions-tab-count missions-tab-count-loader')
  const lecture = lecteurDeCompte(effects)
  assert.ok(lecture, 'le compte est une dépendance de l’effet de montage')

  try {
    // Le premier échec ne pousse aucun nombre : la pastille reste en attente,
    // sans 0 et sans bandeau, jusqu'au tick suivant.
    globalThis.fetch = async () => { throw new Error('offline') }
    const avant = setters.length
    await lecture()
    assert.equal(setters.length, avant, 'un premier échec ne pousse aucun compte')
    const attente = pastilleEnAttente(ongletRepositories(tree))
    assert.equal(attente.props.className, 'missions-tab-count missions-tab-count-loader', 'le loader reste jusqu’au tick')
    assert.equal(textOf(attente), '', 'aucun zéro n’est affiché')
    assert.equal(textOf(ongletRepositories(tree)).includes('0'), false, 'aucun 0 ne prend la place du loader')
    assert.equal(bandeaux(tree).length, 0, 'une pastille n’allume pas de bandeau')

    // Le zéro prouvé, lui, se publie : la barre le rend en chiffre et le loader
    // quitte la pastille.
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ count: 0 }) })
    await lecture()
    assert.ok(setters.includes(0), 'un zéro prouvé se publie')
    const rendu = charger(undefined, repositoriesStates(scanReady(REPO_SCAN), null, 0), memorySession())
    rendu.api.apply(rendu.ctx)
    const arbre = rendu.registered.main({})
    assert.equal(textOf(pastilleDe(ongletRepositories(arbre))), '0', 'le chiffre remplace le loader')
    assert.equal(pastilleEnAttente(ongletRepositories(arbre)), undefined)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('la pastille en attente prend le gabarit du chiffre et tourne', () => {
  // Même pastille que le chiffre — la classe du compte — et la hauteur de son
  // interligne : la barre ne saute pas quand le nombre arrive.
  assert.match(regle('.missions-tab-count'), /min-width: 18px/)
  const attente = regle('.missions-tab-count-loader')
  assert.match(attente, /display: inline-flex/)
  assert.match(attente, /height: 1lh/)
  // Elle tourne, et le dessin reste visible quand on demande moins de mouvement.
  assert.match(regle('.missions-tab-count-loader svg'), /animation: missions-tab-count-spin 1\.1s linear infinite/)
  assert.match(SOURCE, /@keyframes missions-tab-count-spin \{ to \{ transform: rotate\(360deg\); \} \}/)
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{ \.missions-tab-count-loader svg \{ animation: none; \} \}/)
  // L'anneau manga garde ses 24 px : la pastille en attente est la même pastille.
  const ring = regle('.missions-panel[data-skin="paper"] .missions-tab-count')
  assert.match(ring, /width: 24px/)
  assert.match(ring, /height: 24px/)
})

test('la rangée d’onglets défile plutôt que de couper un libellé', () => {
  // Une troisième pastille peut déborder un panneau étroit : la rangée défile,
  // et la barre de défilement qu'elle dessinerait reste masquée.
  assert.match(regle('.missions-tabs'), /overflow-x: auto/)
  assert.match(regle('.missions-tabs'), /scrollbar-width: none/)
  assert.match(SOURCE, /\.missions-tabs::-webkit-scrollbar \{ display: none; \}/)
  // La pastille ne gagne aucune règle propre : elle est celle de Missions, dans
  // les deux thèmes.
  assert.match(regle('.missions-tab-count'), /border-radius: 9px/)
  assert.match(regle('.missions-panel[data-skin="paper"] .missions-tab-count'), /background: var\(--skin-accent\)/)
  assert.doesNotMatch(SOURCE, /missions-tab-count--/)
})

test('l’onglet demande le scan au serveur, une fois, à son montage', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    appels.push({ url, options })
    return { ok: true, json: async () => REPO_SCAN }
  }
  try {
    const { inner, effects, rerendre, session } = montrerRepositories(scanReady(REPO_SCAN), null, memorySession())
    // Les effets du panneau (dont son rafraîchissement de 60 s) ne sont pas
    // joués : la vue arme le chargement, puis la barre arme la fermeture de son
    // menu d'état au clic extérieur. Le scan, lui, part une fois.
    const poses = effects.slice(-2)
    assert.equal(poses.length, 2, 'le chargement, puis la fermeture du menu de l’état')
    for (const pose of poses.slice(0, 1)) pose.fn()
    await new Promise((done) => setTimeout(done, 0))

    assert.equal(appels.length, 1, 'un scan par ouverture de l’onglet')
    assert.equal(appels[0].url, 'missions/api/repositories')
    assert.equal(appels[0].options.headers.accept, 'application/json')

    // When un état s'ajoute à la barre, puis qu'une seconde frappe cherche
    const puce = findAll(inner, 'button').find((button) => /^Filter by state \(All\)$/.test(button.props['aria-label']))
    assert.ok(puce, 'le filtre d’état est rendu')
    puce.props.onClick()
    const ouvert = rerendre()
    const caseDirty = findAll(ouvert, 'label').find((label) => label.props['data-state'] === 'dirty')
    assert.ok(caseDirty, 'l’état Dirty est offert quand le menu est ouvert')
    findAll(caseDirty, 'input')[0].props.onChange()
    const filtre = rerendre()
    findAll(filtre, 'input').find((node) => node.props['aria-label'] === 'Filter repositories')
      .props.onChange({ target: { value: 'fe' } })
    const seconde = rerendre()
    findAll(seconde, 'input').find((node) => node.props['aria-label'] === 'Filter repositories')
      .props.onChange({ target: { value: 'feat' } })

    // Then ni l'état ni les deux frappes ne relisent la racine : le scan est le
    // seul appel, le geste se contente d'écrire la session.
    assert.equal(appels.length, 1, 'un scan au montage, aucune lecture pour un filtre')
    assert.equal(session.entries.get('missions.repositories.filters'), '{"query":"feat","state":["dirty"]}')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('la barre des dépôts filtre la liste affichée, sans relire la racine', () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: true, json: async () => REPO_SCAN }
  }
  try {
    // Given le scan, et la barre au repos : deux contrôles, pas de Clear
    const { inner, session, rerendre } = montrerRepositories(scanReady(REPO_SCAN), null, memorySession())
    const barre = findAll(inner, 'div').find((node) => node.props.className === 'missions-filters missions-repos-filters')
    assert.ok(barre, 'la barre se place entre l’en-tête et la liste')
    const recherche = findAll(inner, 'input').find((node) => node.props['aria-label'] === 'Filter repositories')
    assert.equal(recherche.props.type, 'search')
    assert.equal(recherche.props.placeholder, 'Filter by name, branch or commit…')
    assert.equal(findAll(inner, 'button').some((button) => textOf(button) === 'Clear'), false, 'aucun Clear sans filtre')
    assert.ok(findAll(inner, 'button').some((button) => /^Filter by state \(All\)$/.test(button.props['aria-label'])))

    // When la recherche filtre sur la branche
    recherche.props.onChange({ target: { value: 'feat/mis' } })
    const filtre = rerendre()
    const lignes = findAll(filtre, 'button').filter((button) => button.props['data-repository'] !== undefined)
    assert.deepEqual(lignes.map((ligne) => ligne.props['data-repository']), ['missions'])
    // The flag writes the session, and the search does not read the root again
    assert.equal(session.entries.get('missions.repositories.filters'), '{"query":"feat/mis","state":null}')
    assert.equal(appels.length, 0, 'aucune requête pendant la saisie')

    // When le Clear efface la barre
    const clear = findAll(filtre, 'button').find((button) => textOf(button) === 'Clear')
    assert.ok(clear, 'le Clear apparaît avec le filtre')
    clear.props.onClick()
    const repos = rerendre()
    const ramenees = findAll(repos, 'button').filter((button) => button.props['data-repository'] !== undefined)
    assert.deepEqual(ramenees.map((ligne) => ligne.props['data-repository']), ['missions', 'zeta'])
    assert.equal(session.entries.has('missions.repositories.filters'), false, 'une barre vide ne laisse aucune clé')
    assert.equal(appels.length, 0)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le menu State compte les lignes de la liste affichée', () => {
  // Given un scan dont chaque ligne répond à un état, une ligne à deux à la fois
  const scan = {
    ...REPO_SCAN,
    count: 4,
    repositories: [
      { name: 'propre', kind: 'clone', branch: 'main', dirty: 0, lastCommit: null, error: null },
      { name: 'sale', kind: 'clone', branch: 'main', dirty: 2, lastCommit: null, error: null },
      { name: 'detache-et-sale', kind: 'clone', branch: null, detached: true, head: 'abc1234', dirty: 1, lastCommit: null, error: null },
      { name: 'casse', kind: 'clone', branch: null, detached: false, dirty: 0, lastCommit: null, error: 'not a git repository' },
    ],
  }
  const { inner, rerendre } = montrerRepositories(scanReady(scan), null, memorySession())

  // When le menu des états s'ouvre
  const puce = findAll(inner, 'button').find((button) => /^Filter by state \(All\)$/.test(button.props['aria-label']))
  assert.ok(puce, 'le filtre d’état est rendu')
  puce.props.onClick()
  const ouvert = rerendre()

  // Then chaque valeur porte son compte, et les comptes se recouvrent : la
  // ligne détachée et sale compte dans les deux états, la ligne cassée dans un seul.
  const comptes = {}
  for (const label of findAll(ouvert, 'label').filter((node) => node.props['data-state'] !== undefined)) {
    const compte = findAll(label, 'span').find((span) => span.props.className === 'missions-status-count')
    assert.ok(compte, `la valeur ${label.props['data-state']} porte son compte`)
    comptes[label.props['data-state']] = textOf(compte)
  }
  assert.deepEqual(comptes, { clean: '1', dirty: '2', detached: '1', unreadable: '1' })
})

test('une barre restaurée rouvre la recherche et l’état', () => {
  // Given la session qui a laissé une recherche et un état
  const session = memorySession({ 'missions.repositories.filters': '{"query":"116","state":["dirty"]}' })
  const { inner } = montrerRepositories(scanReady(REPO_SCAN), null, session)

  // Then la barre retrouve sa recherche et son état, et la liste ses deux filtres
  const lignes = findAll(inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.deepEqual(lignes.map((ligne) => ligne.props['data-repository']), ['missions'], 'la recherche et l’état se cumulent')
  assert.equal(findAll(inner, 'input').find((node) => node.props['aria-label'] === 'Filter repositories').props.value, '116')
  assert.ok(findAll(inner, 'button').some((button) => /^Filter by state \(Dirty\)$/.test(button.props['aria-label'])))
  // L'en-tête reste celui du scan entier, pas celui des lignes gardées
  assert.match(textOf(inner), /2 repositories · 1 worktree · scanned in 1\.9 s/)
})

test('le même état filtre les clones puis les worktrees, sans que l’en-tête bouge', () => {
  // Given la session qui garde l'état Dirty, le switch fermé sur les clones
  const session = memorySession({ 'missions.repositories.filters': '{"query":"","state":["dirty"]}' })
  const clones = montrerRepositories(scanReady(REPO_SCAN), null, session)
  const clone = findAll(clones.inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.deepEqual(clone.map((ligne) => ligne.props['data-repository']), ['missions'], 'l’état écarte le clone propre')
  assert.match(textOf(clones.inner), /2 repositories · 1 worktree · scanned in 1\.9 s/)

  // When le switch ouvre les worktrees, la même session porte le même état
  const ouverts = memorySession({ ...Object.fromEntries(session.entries), 'missions.repositories.worktrees': '1' })
  const worktrees = montrerRepositories(scanReady(REPO_SCAN), null, ouverts)
  const worktree = findAll(worktrees.inner, 'button').filter((button) => button.props['data-repository'] !== undefined)

  // Then l'état a suivi le switch, sa liste est filtrée, et l'en-tête reste celui du scan
  assert.ok(
    findAll(worktrees.inner, 'button').some((button) => /^Filter by state \(Dirty\)$/.test(button.props['aria-label'])),
    'le même état est restauré sur les worktrees',
  )
  assert.deepEqual(worktree.map((ligne) => ligne.props['data-repository']), ['missions-gh20'])
  assert.match(textOf(worktrees.inner), /2 repositories · 1 worktree · scanned in 1\.9 s/)
})

test('aucune ligne ne répond : la barre le dit et son bouton efface', () => {
  // Given une recherche qui ne garde rien
  const session = memorySession({ 'missions.repositories.filters': '{"query":"introuvable"}' })
  const { inner, rerendre } = montrerRepositories(scanReady(REPO_SCAN), null, session)

  // Then l'état vide de la barre, distinct des trois états du genre
  assert.match(textOf(inner), /No repository matches these filters\./)
  assert.equal(findAll(inner, 'li').filter((li) => li.props.className === 'missions-repo-rowitem').length, 0)
  const clear = findAll(inner, 'button').find((button) => textOf(button) === 'Clear filters')
  assert.ok(clear, 'le bouton de l’état vide')
  assert.match(textOf(inner), /Show worktrees/, 'le switch reste offert')

  // When on efface
  clear.props.onClick()
  const rendu = rerendre()
  assert.equal(session.entries.has('missions.repositories.filters'), false)
  const lignes = findAll(rendu, 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.deepEqual(lignes.map((ligne) => ligne.props['data-repository']), ['missions', 'zeta'])
})

test('chaque clone est une ligne : nom, branche, état, dernier commit, âge', () => {
  // Given le scan, et le switch au repos : les worktrees restent cachés
  const { inner } = montrerRepositories(scanReady(REPO_SCAN), null, memorySession())

  // L'en-tête dit ce que le scan a lu : les clones d'un côté, les worktrees de
  // l'autre, le tout sans gonfler le compte des dépôts.
  assert.match(textOf(inner), /2 repositories · 1 worktree · scanned in 1\.9 s/)
  assert.match(textOf(inner), /\/Users\/moi\/projects/)

  const lignes = findAll(inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  // Le plus récent d'abord ; un dépôt sans commit ferme la liste.
  assert.deepEqual(lignes.map((ligne) => ligne.props['data-repository']), ['missions', 'zeta'])

  const [missions, vide] = lignes
  assert.equal(missions.props.title, '/Users/moi/projects/missions')
  assert.match(missions.props['aria-label'], /^missions, feat\/mis-116, 2 files, MIS-116: ajoute l’onglet$/)
  assert.match(textOf(missions), /feat\/mis-116/)
  assert.match(textOf(missions), /2 files/)
  assert.match(textOf(missions), /MIS-116: ajoute l’onglet/)
  assert.match(textOf(missions), /now/, 'le commit a moins d’une minute')

  // Un dépôt vide est une ligne, pas une absence.
  assert.match(textOf(vide), /clean/)
  assert.match(textOf(vide), /no commit yet/)
  assert.equal(vide.props['aria-label'], 'zeta, main, clean, no commit yet')
})

test('le worktree montré garde sa ligne, son badge et son âge', () => {
  // Given le scan, et le switch qui a demandé les worktrees
  const { inner } = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))

  // When la liste ne porte que les worktrees
  const lignes = findAll(inner, 'button').filter((button) => button.props['data-repository'] !== undefined)

  // Then il se distingue d'un clone : même enfant de la racine, autre nature.
  assert.deepEqual(lignes.map((ligne) => ligne.props['data-repository']), ['missions-gh20'])
  const [worktree] = lignes
  assert.equal(worktree.props['aria-label'], 'missions-gh20, gh-20-hover, 1 file, gh-20: le survol')
  assert.match(textOf(worktree), /worktree/)
  assert.match(textOf(worktree), /3 h/)
})

test('par défaut, les worktrees restent hors de la liste et l’en-tête les compte', () => {
  const session = memorySession()
  const { inner } = montrerRepositories(scanReady(REPO_SCAN), null, session)

  // Le scan a bien lu trois checkouts : l'en-tête le dit, les lignes n'en
  // montrent que les clones.
  assert.match(textOf(inner), /2 repositories · 1 worktree · scanned in 1\.9 s/)
  const lignes = findAll(inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.deepEqual(lignes.map((ligne) => ligne.props['data-repository']), ['missions', 'zeta'])
  assert.equal(findAll(inner, 'li').filter((li) => li.props.className === 'missions-repo-rowitem').length, 2)

  // Le switch est là, fermé, et se nomme d'un nom lisible.
  const interrupteur = findAll(inner, 'button').find((button) => button.props.role === 'switch')
  assert.ok(interrupteur, 'la liste porte son switch')
  assert.equal(interrupteur.props['aria-checked'], 'false')
  assert.equal(textOf(interrupteur), 'Show worktrees')
  assert.equal(session.entries.size, 0, 'un montage ne range aucune clé')
})

test('le switch ne laisse que les worktrees, et un second clic ramène les clones', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: true, json: async () => ({}) }
  }
  try {
    // Given le scan et une session vierge : les clones
    const session = memorySession()
    const premier = montrerRepositories(scanReady(REPO_SCAN), null, session)

    // When le switch s'ouvre
    findAll(premier.inner, 'button').find((button) => button.props.role === 'switch').props.onClick()

    // Then la session retient le choix, et la liste ne garde que le worktree
    assert.deepEqual(premier.setters, [true], 'un clic arme le switch')
    assert.equal(session.entries.get('missions.repositories.worktrees'), '1', 'la session retient le choix')

    const ouvert = premier.rerendre()
    const lignes = findAll(ouvert, 'button').filter((button) => button.props['data-repository'] !== undefined)
    assert.deepEqual(lignes.map((ligne) => ligne.props['data-repository']), ['missions-gh20'])
    assert.equal(findAll(ouvert, 'button').find((button) => button.props.role === 'switch').props['aria-checked'], 'true')
    assert.ok(
      findAll(ouvert, 'button').some((button) => button.props['aria-label'] === 'Bring missions-gh20 into missions'),
      'le worktree montré porte sa bascule',
    )

    // When un second clic referme le switch
    findAll(ouvert, 'button').find((button) => button.props.role === 'switch').props.onClick()

    // Then la clé disparaît et la liste revient aux clones, sans relire la racine
    assert.deepEqual(premier.setters, [true, false])
    assert.equal(session.entries.has('missions.repositories.worktrees'), false)
    assert.deepEqual(appels, [], 'la bascule ne relit jamais la racine')
    const ferme = premier.rerendre()
    assert.deepEqual(
      findAll(ferme, 'button').filter((button) => button.props['data-repository'] !== undefined).map((ligne) => ligne.props['data-repository']),
      ['missions', 'zeta'],
    )
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('la session rouvre les worktrees, et le choix ne touche pas localStorage', () => {
  const local = {
    entries: new Map(),
    getItem(key) { return this.entries.has(key) ? this.entries.get(key) : null },
    setItem(key, value) { this.entries.set(key, String(value)) },
    removeItem(key) { this.entries.delete(key) },
  }

  // Une session qui a déjà ouvert le switch rend la vue des worktrees dès le
  // montage : c'est le retour sur l'onglet après une visite.
  const rouverte = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN), local)
  const ouvertes = findAll(rouverte.inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.deepEqual(ouvertes.map((ligne) => ligne.props['data-repository']), ['missions-gh20'])
  assert.equal(findAll(rouverte.inner, 'button').find((button) => button.props.role === 'switch').props['aria-checked'], 'true')
  assert.equal(local.entries.size, 0, 'aucune clé de worktree dans localStorage')

  // Une valeur qui n'est pas « 1 » garde le défaut fermé.
  for (const value of ['0', 'true', 'oui']) {
    const ferme = montrerRepositories(scanReady(REPO_SCAN), null, memorySession({ 'missions.repositories.worktrees': value }))
    assert.deepEqual(
      findAll(ferme.inner, 'button').filter((button) => button.props['data-repository'] !== undefined).map((ligne) => ligne.props['data-repository']),
      ['missions', 'zeta'],
      `« ${value} » ne vaut pas « 1 »`,
    )
  }
})

test('une racine qui ne porte que des worktrees le dit, au lieu de paraître vide', () => {
  const unSeul = { ...REPO_SCAN, count: 1, repositories: [REPO_SCAN.repositories[2]] }
  const ferme = montrerRepositories(scanReady(unSeul))

  assert.doesNotMatch(textOf(ferme.inner), /No repository in the workspace root\./)
  assert.equal(
    findAll(ferme.inner, 'input').some((node) => node.props['aria-label'] === 'Filter repositories'),
    false,
    'un genre vide ne monte pas la barre',
  )
  assert.match(textOf(ferme.inner), /0 repositories · 1 worktree · scanned in 1\.9 s/)
  assert.match(textOf(ferme.inner), /The only worktree of the workspace root is hidden\./)
  assert.match(textOf(ferme.inner), /Show worktrees lists it\. Scanned \/Users\/moi\/projects\./)

  const interrupteur = findAll(ferme.inner, 'button').find((button) => button.props.role === 'switch')
  assert.ok(interrupteur, 'le switch reste à portée pour révéler les lignes')
  interrupteur.props.onClick()
  const ouvertes = findAll(ferme.rerendre(), 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.deepEqual(ouvertes.map((ligne) => ligne.props['data-repository']), ['missions-gh20'])

  // Deux worktrees se comptent : le texte change de nombre, pas de nature.
  const deux = {
    ...REPO_SCAN,
    count: 2,
    repositories: [
      REPO_SCAN.repositories[2],
      { ...REPO_SCAN.repositories[2], name: 'missions-gh21', path: '/Users/moi/projects/missions-gh21' },
    ],
  }
  assert.match(textOf(montrerRepositories(scanReady(deux)).inner), /All 2 worktrees of the workspace root are hidden\./)
  assert.match(textOf(montrerRepositories(scanReady(deux)).inner), /Show worktrees lists them\./)
})

test('le switch activé sans worktree le dit, au lieu de rendre les clones', () => {
  // Given un scan sans worktree, et une session qui a déjà ouvert le switch
  const sansWorktree = { ...REPO_SCAN, count: 2, repositories: REPO_SCAN.repositories.slice(0, 2) }
  const rendu = montrerRepositories(scanReady(sansWorktree), null, memorySession(WORKTREES_SHOWN))

  // When la liste se rend
  const lignes = findAll(rendu.inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  const interrupteur = findAll(rendu.inner, 'button').find((button) => button.props.role === 'switch')

  // Then la liste est vide, l'état vide le dit, et le switch reste désactivable
  assert.deepEqual(lignes, [], 'aucun clone ne remplace les worktrees manquants')
  assert.equal(
    findAll(rendu.inner, 'input').some((node) => node.props['aria-label'] === 'Filter repositories'),
    false,
    'un genre vide ne monte pas la barre',
  )
  assert.match(textOf(rendu.inner), /2 repositories · scanned in 1\.9 s/)
  assert.match(textOf(rendu.inner), /No worktree in the workspace root\./)
  assert.match(textOf(rendu.inner), /Show worktrees is on: turn it off to see the 2 repositories\./)
  assert.ok(interrupteur, 'le switch reste à portée')
  assert.equal(interrupteur.props['aria-checked'], 'true')
  assert.equal(interrupteur.props.disabled, false)

  // When le switch se referme
  interrupteur.props.onClick()

  // Then les clones reviennent
  assert.deepEqual(rendu.setters, [false])
  const clones = findAll(rendu.rerendre(), 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.deepEqual(clones.map((ligne) => ligne.props['data-repository']), ['missions', 'zeta'])
})

test('un worktree porte l’envoi, la bascule et la corbeille, un clone aucun', () => {
  // Given le switch au repos : deux clones, sans geste
  const ferme = montrerRepositories(scanReady(REPO_SCAN), null, memorySession())
  const geste = (li, className) => findAll(li, 'button').find((button) => button.props.className === className)
  const créneau = (li) => findAll(li, 'span').find((span) => span.props.className === 'missions-repo-main-slot')
  const clones = findAll(ferme.inner, 'li').filter((li) => li.props.className === 'missions-repo-rowitem')
  assert.equal(clones.length, 2)
  for (const clone of clones) {
    assert.equal(geste(clone, 'missions-repo-push'), undefined, 'un clone n’a pas de branche de worktree à envoyer')
    assert.equal(geste(clone, 'missions-repo-main'), undefined, 'un clone ne bascule nulle part')
    assert.equal(geste(clone, 'missions-repo-remove'), undefined, 'un clone n’a pas de dossier à retirer')
    assert.ok(créneau(clone), 'un clone réserve la colonne des gestes')
    assert.equal(créneau(clone).props['aria-hidden'], 'true')
  }

  // When le switch passe aux worktrees
  const ouvert = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
  const lignes = findAll(ouvert.inner, 'li').filter((li) => li.props.className === 'missions-repo-rowitem')
  assert.equal(lignes.length, 1)
  const [worktree] = lignes

  // Then le worktree porte les trois gestes, et pas de créneau vide
  assert.equal(créneau(worktree), undefined, 'le worktree n’a pas de créneau vide')
  assert.equal(worktree.props['aria-busy'], 'false', 'au repos, la ligne ne travaille pas')

  // L'envoi vient en tête : une branche jamais poussée part sur origin, et
  // l'infobulle nomme la branche et l'amont que git posera.
  const envoi = geste(worktree, 'missions-repo-push')
  assert.ok(envoi, 'le worktree porte son envoi')
  assert.equal(nomDuGeste(envoi), 'Push the worktree missions-gh20')
  assert.equal(infobulleDe(ouvert.inner, envoi), 'Push gh-20-hover to origin and set its upstream')
  assert.equal(envoi.props.disabled, false)
  assert.equal(textOf(envoi), '', 'l’envoi ne porte que son dessin')
  const dessinEnvoi = findAll(envoi, 'svg')
  assert.equal(dessinEnvoi.length, 1)
  assert.equal(dessinEnvoi[0].props['aria-hidden'], 'true')

  const bascule = geste(worktree, 'missions-repo-main')
  assert.ok(bascule, 'le worktree porte sa bascule')
  assert.equal(nomDuGeste(bascule), 'Bring missions-gh20 into missions')
  // L'infobulle dit ce que le clic fait : la branche reprise, le dossier perdu.
  const infobulle = infobulleDe(ouvert.inner, bascule)
  assert.match(infobulle, /^Bring missions-gh20 into missions \(\/Users\/moi\/projects\/missions\)/)
  assert.match(infobulle, /worktree folder is removed$/)
  assert.equal(bascule.props.disabled, false)
  assert.equal(textOf(bascule), '', 'la bascule ne porte que son dessin')
  const dessin = findAll(bascule, 'svg')
  assert.equal(dessin.length, 1)
  assert.equal(dessin[0].props['aria-hidden'], 'true')

  // La corbeille suit la flèche, dans la même cellule : elle ne retire que le
  // dossier, et l'infobulle le dit.
  const corbeille = geste(worktree, 'missions-repo-remove')
  assert.ok(corbeille, 'le worktree porte sa corbeille')
  assert.equal(nomDuGeste(corbeille), 'Remove the worktree missions-gh20')
  assert.match(infobulleDe(ouvert.inner, corbeille), /^Remove missions-gh20 \(gh-20-hover\) — its branch is kept$/)
  assert.equal(corbeille.props.disabled, false)
  assert.equal(textOf(corbeille), '', 'la corbeille ne porte que son dessin')
  assert.equal(findAll(corbeille, 'svg').length, 1)

  // Les trois gestes sont des frères de la rangée, pas des boutons dans le
  // bouton : chacun vit dans son conteneur d'infobulle, qui reçoit le pointeur.
  const rangee = findAll(worktree, 'button').find((child) => child.props['data-repository'] === 'missions-gh20')
  assert.ok(rangee, 'la ligne porte sa rangée cliquable')
  for (const bouton of [envoi, bascule, corbeille]) {
    assert.equal(findAll(rangee, 'button').includes(bouton), false, 'aucun geste dans la rangée')
  }
  const ancres = findAll(worktree, 'span').filter((node) => node.props.className === 'missions-tip-anchor')
  assert.equal(ancres.length, 3, 'les trois gestes vivent dans leurs conteneurs, frères de la rangée')
  assert.deepEqual(ancres.map((ancre) => ancre.props['data-tip']), [
    'Push gh-20-hover to origin and set its upstream',
    'Bring missions-gh20 into missions (/Users/moi/projects/missions) — the worktree folder is removed',
    'Remove missions-gh20 (gh-20-hover) — its branch is kept',
  ], 'l’ordre est envoi, bascule, corbeille')

  // L'en-tête garde la même géométrie : la cellule terminale laisse la colonne
  // des trois gestes respirer, et reste vide.
  const head = findAll(ouvert.inner, 'div').find((div) => div.props.className === 'missions-repo-head')
  assert.ok(head)
  assert.equal(head.children.filter((child) => child).length, 2)
  assert.equal(head.children.filter((child) => child)?.at(-1).props.className, 'missions-repo-headmain')
})

test('une bascule sans cible reste là, désarmée, et dit pourquoi', () => {
  const worktree = REPO_SCAN.repositories[2]
  const scan = {
    ...REPO_SCAN,
    repositories: [
      { ...worktree, name: 'dehors', main: { name: null, path: '/Users/moi/ailleurs/missions' } },
      { ...worktree, name: 'inconnu', main: null },
    ],
  }
  const { inner } = montrerRepositories(scanReady(scan), null, memorySession(WORKTREES_SHOWN))
  const bascules = findAll(inner, 'button').filter((button) => button.props.className === 'missions-repo-main')
  assert.equal(bascules.length, 2)
  for (const bouton of bascules) {
    assert.equal(bouton.props.disabled, true)
    assert.equal(bouton.props.onClick, undefined)
  }
  const [dehors, inconnu] = bascules
  assert.equal(infobulleDe(inner, dehors), 'outside the workspace root : /Users/moi/ailleurs/missions')
  assert.equal(infobulleDe(inner, inconnu), 'main worktree unknown')
  assert.equal(dehors.props.title, undefined, 'plus de title natif')
  assert.equal(inconnu.props.title, undefined, 'plus de title natif')

  // La corbeille, elle, reste offerte : c'est l'hôte qui refusera le geste.
  const corbeilles = findAll(inner, 'button').filter((button) => button.props.className === 'missions-repo-remove')
  assert.equal(corbeilles.length, 2)
  for (const bouton of corbeilles) {
    assert.equal(bouton.props.disabled, false)
  }

  // L'envoi non plus ne dépend pas du principal : un worktree hors racine ou
  // orphelin a toujours une branche et un remote à qui l'envoyer.
  const envois = findAll(inner, 'button').filter((button) => button.props.className === 'missions-repo-push')
  assert.equal(envois.length, 2)
  for (const bouton of envois) {
    assert.equal(bouton.props.disabled, false)
    assert.equal(nomDuGeste(bouton), 'Push the worktree ' + (bouton === envois[0] ? 'dehors' : 'inconnu'))
  }
  assert.equal(infobulleDe(inner, envois[0]), 'Push gh-20-hover to origin and set its upstream')
})

test('la bascule ramène le worktree dans le principal, après confirmation, et ne compte qu’une fois', async () => {
  const spy = espionUsage()
  const vraiConfirm = globalThis.confirm
  let question = ''
  globalThis.confirm = (asked) => { question = String(asked); return true }
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    const bouton = findAll(rendu.inner, 'button').find((button) => button.props.className === 'missions-repo-main')
    assert.ok(bouton)
    await bouton.props.onClick()

    // La confirmation dit ce qui bouge : la branche reprise, le dossier perdu.
    assert.match(question, /Bring gh-20-hover into missions\?/)
    assert.match(question, /missions-gh20/)
    assert.match(question, /will be removed/)
    assert.match(question, /must be clean/)

    // L'hôte reçoit le nom du worktree sur la route d'écriture, et rien d'autre.
    const adopt = spy.appels.find((appel) => appel.url === 'missions/api/repositories/adopt')
    assert.ok(adopt, 'la bascule écrit sur la route dédiée')
    assert.equal(adopt.method, 'POST')
    assert.deepEqual(adopt.body, { name: 'missions-gh20' })

    // Un geste, un compte : le relevé nomme l'action, pas une navigation.
    spy.geste('repository.adopt', 'missions-gh20')
    assert.equal(spy.postes().length, 0)

    // La vue arme la relecture, et le panneau ne change pas de volet.
    assert.ok(
      rendu.setters.some((value) => (typeof value === 'function' ? value(0) === 1 : value === 1)),
      'la liste est relue après le geste',
    )
    assert.equal(rendu.setters.some((value) => value === 'missions'), false, 'l’onglet Repositories ne bouge pas')
    // La ligne est passée par « en cours » avant de célébrer le résultat.
    const etats = rendu.setters.filter((value) => value && value.name === 'missions-gh20' && value.state)
    assert.deepEqual(etats.map((value) => value.state), ['running', 'done'])
    assert.match(etats.at(-1).message, /missions now holds gh-20-hover; the worktree missions-gh20 is gone\./)
  } finally {
    globalThis.confirm = vraiConfirm
    spy.restore()
  }
})

test('une confirmation refusée n’écrit rien et ne compte rien', async () => {
  const spy = espionUsage()
  const vraiConfirm = globalThis.confirm
  globalThis.confirm = () => false
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    const bouton = findAll(rendu.inner, 'button').find((button) => button.props.className === 'missions-repo-main')
    await bouton.props.onClick()
    assert.deepEqual(spy.appels, [], 'aucune requête sans confirmation')
    assert.deepEqual(rendu.setters, [], 'aucun état touché')
  } finally {
    globalThis.confirm = vraiConfirm
    spy.restore()
  }
})

test('un refus de l’hôte est le bandeau, mot pour mot, et la liste est relue', async () => {
  const vraiFetch = globalThis.fetch
  const vraiConfirm = globalThis.confirm
  const appels = []
  globalThis.confirm = () => true
  globalThis.fetch = async (url, init = {}) => {
    appels.push({ url: String(url), method: init.method ?? 'GET' })
    if (init.method === 'POST') {
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: 'Alpha has uncommitted changes (1 file: yarn.lock) — commit or stash them first', side: 'main', files: ['yarn.lock'] }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    const bouton = findAll(rendu.inner, 'button').find((button) => button.props.className === 'missions-repo-main')
    await bouton.props.onClick()
    const erreur = rendu.setters.filter((value) => value && value.state === 'error').at(-1)
    assert.ok(erreur, 'la ligne porte l’erreur')
    assert.equal(erreur.message, 'Alpha has uncommitted changes (1 file: yarn.lock) — commit or stash them first')
    assert.ok(
      rendu.setters.some((value) => (typeof value === 'function' ? value(0) === 1 : value === 1)),
      'même un refus relit la liste',
    )
    assert.equal(appels.some((appel) => appel.method === 'POST' && appel.url.includes('adopt')), true)
  } finally {
    globalThis.confirm = vraiConfirm
    globalThis.fetch = vraiFetch
  }
})

test('un worktree que git garde est un résultat partiel, pas un échec', async () => {
  const vraiFetch = globalThis.fetch
  const vraiConfirm = globalThis.confirm
  globalThis.confirm = () => true
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ ok: true, branch: 'gh-20-hover', main: { name: 'missions', path: '/Users/moi/projects/missions' }, removed: false, reason: 'is locked' }) }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    const bouton = findAll(rendu.inner, 'button').find((button) => button.props.className === 'missions-repo-main')
    await bouton.props.onClick()
    const fin = rendu.setters.filter((value) => value && value.name === 'missions-gh20').at(-1)
    assert.equal(fin.state, 'partial')
    assert.match(fin.message, /missions now holds gh-20-hover, but the worktree missions-gh20 stayed: is locked/)
  } finally {
    globalThis.confirm = vraiConfirm
    globalThis.fetch = vraiFetch
  }
})

/** La corbeille d'une ligne de la liste, telle que `RepositoryRow` la nomme. */
function corbeilleDe(inner, name = 'missions-gh20') {
  return findAll(inner, 'button').find((node) => node.props['aria-label'] === `Remove the worktree ${name}`) ?? null
}

/** L'envoi d'une ligne de la liste, tel que `RepositoryRow` le nomme. */
function envoiDe(inner, name = 'missions-gh20') {
  return findAll(inner, 'button').find((node) => node.props['aria-label'] === `Push the worktree ${name}`) ?? null
}

test('la corbeille demande confirmation : le worktree, son chemin, la branche gardée', async () => {
  const spy = espionUsage()
  const confirmation = fauxConfirm([false])
  try {
    const { inner, setters } = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await corbeilleDe(inner).props.onClick()

    assert.equal(confirmation.questions.length, 1, 'une question, pas deux')
    assert.match(confirmation.questions[0], /Remove the worktree missions-gh20 \(\/Users\/moi\/projects\/missions-gh20\)\?/)
    assert.match(confirmation.questions[0], /the branch gh-20-hover is kept/)
    assert.match(confirmation.questions[0], /uncommitted changes refuses the removal/)
    assert.deepEqual(spy.appels, [], 'un refus n’envoie aucune requête')
    assert.deepEqual(setters, [], 'un refus ne touche aucun état')
  } finally {
    confirmation.restore()
    spy.restore()
  }
})

test('une suppression confirmée retire le worktree, compte le geste et relit la liste', async () => {
  const spy = espionUsage()
  const confirmation = fauxConfirm([true])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await corbeilleDe(rendu.inner).props.onClick()

    // L'hôte reçoit le nom du worktree, sans second accord : rien n'était ignoré.
    const remove = spy.appels.find((appel) => appel.url === 'missions/api/repositories/remove')
    assert.ok(remove, 'la corbeille écrit sur la route dédiée')
    assert.equal(remove.method, 'POST')
    assert.deepEqual(remove.body, { name: 'missions-gh20' })

    // Un geste, un compte : le relevé nomme l'action et son dépôt.
    spy.geste('repository.remove', 'missions-gh20')

    // La ligne passe par « en cours » avant de célébrer le résultat, et la
    // liste est relue pour laisser tomber la ligne.
    const etats = rendu.setters.filter((value) => value && value.name === 'missions-gh20' && value.state)
    assert.deepEqual(etats.map((value) => value.state), ['running', 'done'])
    assert.equal(etats.at(-1).message, 'The worktree missions-gh20 is gone; the branch gh-20-hover is kept.')
    assert.ok(
      rendu.setters.some((value) => (typeof value === 'function' ? value(0) === 1 : value === 1)),
      'la liste est relue après le geste',
    )
  } finally {
    confirmation.restore()
    spy.restore()
  }
})

test('un refus de l’hôte est le bandeau, mot pour mot, et la liste est relue', async () => {
  const serveur = fauxServeur([{
    ok: false,
    status: 409,
    body: { error: 'missions-gh20 has uncommitted changes (1 file: dist/app.js) — commit or stash them first', side: 'worktree', files: ['dist/app.js'] },
  }])
  const confirmation = fauxConfirm([true])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await corbeilleDe(rendu.inner).props.onClick()

    const erreur = rendu.setters.filter((value) => value && value.state === 'error').at(-1)
    assert.ok(erreur, 'la vue porte l’erreur')
    assert.equal(erreur.message, 'Not removed: missions-gh20 has uncommitted changes (1 file: dist/app.js) — commit or stash them first')
    assert.ok(
      rendu.setters.some((value) => (typeof value === 'function' ? value(0) === 1 : value === 1)),
      'même un refus relit la liste',
    )
    const postes = serveur.appels.filter((appel) => appel.method === 'POST' && appel.url.includes('remove'))
    assert.deepEqual(postes.map((appel) => appel.body), [{ name: 'missions-gh20' }], 'un seul envoi, sans second accord')
  } finally {
    confirmation.restore()
    serveur.restore()
  }
})

test('des fichiers ignorés demandent un second oui, puis partent avec le dossier', async () => {
  const serveur = fauxServeur([
    { ok: false, status: 409, body: { error: 'missions-gh20 holds ignored entries', side: 'worktree', ignored: true, files: ['dist/app.js'] } },
    { ok: true, status: 200, body: { name: 'missions-gh20', removed: true } },
  ])
  const confirmation = fauxConfirm([true, true])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await corbeilleDe(rendu.inner).props.onClick()

    // Deux questions : le geste, puis les fichiers que git supprimerait avec lui.
    assert.equal(confirmation.questions.length, 2)
    assert.match(confirmation.questions[1], /missions-gh20 also holds ignored entry \(dist\/app\.js\) that git deletes with the folder\./)
    assert.match(confirmation.questions[1], /Remove them with it\?/)

    // La seconde réponse ne redemande pas la confirmation du geste : elle
    // accepte les ignorés et renvoie le même nom.
    const postes = serveur.appels.filter((appel) => appel.method === 'POST' && appel.url.includes('remove'))
    assert.deepEqual(postes.map((appel) => appel.body), [{ name: 'missions-gh20' }, { name: 'missions-gh20', acceptIgnored: true }])
    const fin = rendu.setters.filter((value) => value && value.name === 'missions-gh20').at(-1)
    assert.equal(fin.state, 'done')
    assert.equal(fin.message, 'The worktree missions-gh20 is gone; the branch gh-20-hover is kept.')
  } finally {
    confirmation.restore()
    serveur.restore()
  }
})

test('dire non aux fichiers ignorés laisse le dossier et le dit', async () => {
  const serveur = fauxServeur([
    { ok: false, status: 409, body: { error: 'missions-gh20 holds ignored entries', side: 'worktree', ignored: true, files: ['dist/app.js'] } },
  ])
  const confirmation = fauxConfirm([true, false])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await corbeilleDe(rendu.inner).props.onClick()

    const postes = serveur.appels.filter((appel) => appel.method === 'POST' && appel.url.includes('remove'))
    assert.equal(postes.length, 1, 'un refus n’envoie pas la seconde demande')
    const erreur = rendu.setters.filter((value) => value && value.state === 'error').at(-1)
    assert.equal(erreur.message, 'Nothing was removed: missions-gh20 still holds ignored entry.')

    // Rien n'a bougé : la liste n'est pas relue, la ligne reste en place.
    assert.equal(
      rendu.setters.some((value) => typeof value === 'function' && value(0) === 1),
      false,
      'un refus ne relit pas la liste',
    )
  } finally {
    confirmation.restore()
    serveur.restore()
  }
})

test('un envoi impossible reste là, désarmé, et dit pourquoi', () => {
  const worktree = REPO_SCAN.repositories[2]
  const scan = {
    ...REPO_SCAN,
    repositories: [
      { ...worktree, name: 'detache', branch: null, detached: true, head: 'abc1234', upstream: null },
      // Un worktree que git ne sait pas lire n'a pas de branche non plus.
      { ...worktree, name: 'illisible', branch: null, detached: false, upstream: null, error: 'fatal: not a git repository' },
    ],
  }
  const { inner } = montrerRepositories(scanReady(scan), null, memorySession(WORKTREES_SHOWN))
  const envois = findAll(inner, 'button').filter((button) => button.props.className === 'missions-repo-push')
  assert.equal(envois.length, 2)

  // Then chacun reste en place, désarmé, et la raison vit dans son ancre :
  // un bouton `disabled` ne reçoit pas le pointeur, donc pas son infobulle.
  for (const bouton of envois) {
    assert.equal(bouton.props.disabled, true)
    assert.equal(bouton.props.onClick, undefined, 'aucun clic n’est câblé')
    assert.equal(bouton.props.title, undefined, 'plus de title natif')
    assert.equal(infobulleDe(inner, bouton), 'This worktree has a detached HEAD: there is no branch to push')
  }
})

test('l’envoi poste le nom du worktree, sans confirmation, et ne compte qu’une fois', async () => {
  const serveur = fauxServeur()
  const confirmation = fauxConfirm([])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await envoiDe(rendu.inner).props.onClick()

    // Then aucun accord n'est demandé : un push ne détruit rien et publie ce
    // que la ligne nomme déjà.
    assert.deepEqual(confirmation.questions, [], 'un envoi ne demande pas confirmation')

    // L'hôte reçoit le nom du worktree, et rien d'autre.
    const envois = serveur.appels.filter((appel) => appel.method === 'POST' && appel.url === 'missions/api/repositories/push')
    assert.equal(envois.length, 1)
    assert.deepEqual(envois[0].body, { name: 'missions-gh20' })

    // Un geste, un compte : le relevé nomme l'action et son dépôt.
    const usages = serveur.appels.filter((appel) => appel.method === 'POST' && appel.url === 'missions/api/usage')
    assert.deepEqual(usages.map((appel) => appel.body), [{ element: 'repository.push', detail: 'missions-gh20' }])

    // La ligne passe par « en cours » avant le résultat, la liste est relue.
    const etats = rendu.setters.filter((value) => value && value.name === 'missions-gh20' && value.state)
    assert.deepEqual(etats.map((value) => value.state), ['running', 'done'])
    assert.equal(etats.at(-1).message, 'Pushed gh-20-hover to origin/gh-20-hover.')
    assert.ok(
      rendu.setters.some((value) => (typeof value === 'function' ? value(0) === 1 : value === 1)),
      'la liste est relue après le geste',
    )
  } finally {
    confirmation.restore()
    serveur.restore()
  }
})

test('un envoi sous bail le dit dans le bandeau', async () => {
  const serveur = fauxServeur([{
    ok: true,
    status: 200,
    body: { ok: true, pushed: true, forced: true, branch: 'gh-20-hover', upstream: 'origin/gh-20-hover', ahead: 0 },
  }])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await envoiDe(rendu.inner).props.onClick()

    // Then le bandeau nomme le geste que l'hôte a fait, pas un envoi nu.
    const fin = rendu.setters.filter((value) => value && value.name === 'missions-gh20' && value.state).at(-1)
    assert.equal(fin.state, 'done')
    assert.equal(fin.message, 'Pushed gh-20-hover to origin/gh-20-hover (force-with-lease).')
  } finally {
    serveur.restore()
  }
})

test('une branche en retard seul nomme le retard, jamais un envoi', async () => {
  const serveur = fauxServeur([{
    ok: true,
    status: 200,
    body: { ok: true, pushed: false, upToDate: false, branch: 'gh-20-hover', upstream: 'origin/gh-20-hover', behind: 2 },
  }])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await envoiDe(rendu.inner).props.onClick()

    const fin = rendu.setters.filter((value) => value && value.name === 'missions-gh20' && value.state).at(-1)
    assert.equal(fin.state, 'done')
    assert.equal(fin.message, 'Nothing to push: gh-20-hover is behind origin/gh-20-hover by 2 commits.')
  } finally {
    serveur.restore()
  }
})

test('un worktree sur main ne se pousse pas, et le dit', () => {
  const worktree = REPO_SCAN.repositories[2]
  const scan = {
    ...REPO_SCAN,
    repositories: [{ ...worktree, name: 'surmain', branch: 'main', upstream: 'origin/main' }],
  }
  const { inner } = montrerRepositories(scanReady(scan), null, memorySession(WORKTREES_SHOWN))

  // Then le bouton reste en place, désarmé, et l'ancre porte la règle — un
  // bouton `disabled` ne reçoit pas le pointeur pour le dire lui-même.
  const bouton = envoiDe(inner, 'surmain')
  assert.ok(bouton, 'la ligne garde son bouton d’envoi')
  assert.equal(bouton.props.disabled, true)
  assert.equal(bouton.props.onClick, undefined, 'aucun clic n’est câblé')
  assert.equal(infobulleDe(inner, bouton), 'main is never pushed: this worktree is on it')
})

test('rien à pousser ne lance rien, et le bandeau le dit', async () => {
  const serveur = fauxServeur([{
    ok: true,
    status: 200,
    body: { ok: true, pushed: false, upToDate: true, branch: 'gh-20-hover', upstream: 'origin/gh-20-hover', behind: 0 },
  }])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await envoiDe(rendu.inner).props.onClick()

    // Then la ligne célèbre un envoi qui n'a rien eu à faire, et la liste est
    // relue comme après un vrai push.
    const fin = rendu.setters.filter((value) => value && value.name === 'missions-gh20' && value.state).at(-1)
    assert.equal(fin.state, 'done')
    assert.equal(fin.message, 'Nothing to push: gh-20-hover is up to date with origin/gh-20-hover.')
    assert.ok(
      rendu.setters.some((value) => (typeof value === 'function' ? value(0) === 1 : value === 1)),
      'la liste est relue',
    )
    const envois = serveur.appels.filter((appel) => appel.method === 'POST' && appel.url === 'missions/api/repositories/push')
    assert.equal(envois.length, 1, 'un clic, un POST : l’hôte décide qu’il n’y a rien à envoyer')
  } finally {
    serveur.restore()
  }
})

test('un refus de git est le bandeau, mot pour mot, et la liste est relue', async () => {
  const serveur = fauxServeur([{ ok: false, status: 502, body: { error: 'failed to push some refs' } }])
  try {
    const rendu = montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN))
    await envoiDe(rendu.inner).props.onClick()

    const erreur = rendu.setters.filter((value) => value && value.state === 'error').at(-1)
    assert.ok(erreur, 'la vue porte l’erreur')
    assert.equal(erreur.message, 'Not pushed: failed to push some refs')
    assert.ok(
      rendu.setters.some((value) => (typeof value === 'function' ? value(0) === 1 : value === 1)),
      'même un refus relit la liste',
    )
  } finally {
    serveur.restore()
  }
})

test('pendant un envoi, toutes les lignes sont désarmées et la ligne active le dit', async () => {
  const vraiFetch = globalThis.fetch
  const attentes = []
  globalThis.fetch = () => new Promise((resolve) => {
    attentes.push(() => resolve({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, pushed: true, branch: 'gh-20-hover', upstream: 'origin/gh-20-hover', ahead: 0 }),
    }))
  })
  try {
    // Given deux worktrees, pour voir la propagation aux autres lignes
    const scan = {
      ...REPO_SCAN,
      count: 4,
      repositories: [
        ...REPO_SCAN.repositories,
        { ...REPO_SCAN.repositories[2], name: 'missions-gh21', path: '/Users/moi/projects/missions-gh21' },
      ],
    }
    const rendu = montrerRepositories(scanReady(scan), null, memorySession(WORKTREES_SHOWN))

    // When l'envoi de la première ligne est en vol — la requête n'a pas répondu
    const clic = envoiDe(rendu.inner).props.onClick()
    const pendant = rendu.rerendre()
    const lignes = findAll(pendant, 'li').filter((li) => li.props.className === 'missions-repo-rowitem')
    const [active, autre] = lignes

    // Then la ligne active se dit occupée, et aucun geste d'aucune ligne n'est
    // offert tant que le réseau n'a pas répondu.
    assert.equal(active.props['aria-busy'], 'true', 'la ligne qui envoie le dit')
    assert.equal(autre.props['aria-busy'], 'false')
    for (const ligne of lignes) {
      const boutons = findAll(ligne, 'button').filter((bouton) => /^missions-repo-(push|main|remove)$/.test(bouton.props.className))
      assert.equal(boutons.length, 3)
      for (const bouton of boutons) {
        assert.equal(bouton.props.disabled, true, `${bouton.props.className} attend la fin du geste`)
      }
    }

    // Le clic se termine quand git a répondu : la requête est libérée ici.
    for (const resoudre of attentes) resoudre()
    await clic
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('supprimer le worktree ouvert ferme son volet, et le panneau relit la liste', async () => {
  const spy = espionUsage()
  const confirmation = fauxConfirm([true])
  try {
    // Le volet du worktree est ouvert, dans l'arbre du panneau : il consomme
    // ses quatre états avant la vue de la liste.
    const { api, ctx, registered, setters } = charger(undefined, [
      ...repositoriesStates(scanReady(REPO_SCAN.repositories[2]), REPO_SCAN.repositories[2]),
      'details', null, null,
      scanReady(REPO_SCAN),
    ], memorySession(WORKTREES_SHOWN))
    api.apply(ctx)
    const tree = registered.main({})
    // Le volet est monté avant la vue dans l'arbre : il prend ses quatre états
    // d'abord, la vue prend le scan ensuite.
    renderTree(findAll(tree, 'RepositoryDrawer')[0])
    const vue = findAll(tree, 'RepositoriesView')[0]
    await corbeilleDe(renderTree(vue)).props.onClick()

    assert.ok(setters.includes(null), 'le volet du dépôt supprimé est fermé')
    assert.ok(
      setters.some((value) => typeof value === 'function' && value(0) === 1),
      'la liste est relue après le geste',
    )
  } finally {
    confirmation.restore()
    spy.restore()
  }
})

test('pendant un geste, la ligne active travaille et les autres lignes sont désarmées', () => {
  // Given deux worktrees et un clone : la corbeille travaille sur le premier
  const scan = {
    ...REPO_SCAN,
    count: 3,
    repositories: [
      { ...REPO_SCAN.repositories[2], name: 'missions-gh20' },
      { ...REPO_SCAN.repositories[2], name: 'missions-gh21' },
      REPO_SCAN.repositories[0],
    ],
  }
  const { api, ctx, registered } = charger(undefined, [
    ...repositoriesStates(scanReady(scan), null),
    { name: 'missions-gh20', state: 'running', message: 'Removing missions-gh20…' },
  ], memorySession(WORKTREES_SHOWN))
  api.apply(ctx)
  const inner = renderTree(findAll(registered.main({}), 'RepositoriesView')[0])

  // Then le bandeau dit le geste, la ligne active le porte, les autres lignes
  // sont désarmées — les trois gestes, pas seulement celui qui travaille.
  const bandeau = findAll(inner, 'div').find((node) => node.props.className === 'missions-repos-gesture is-running')
  assert.ok(bandeau, 'le bandeau nomme le geste en cours')
  assert.equal(bandeau.props.role, 'status')
  assert.match(textOf(bandeau), /Removing missions-gh20…/)

  const lignes = findAll(inner, 'li').filter((node) => node.props.className === 'missions-repo-rowitem')
  const [active, autre, clone] = lignes
  assert.equal(active.props['aria-busy'], 'true', 'la ligne active est occupée')
  assert.equal(autre.props['aria-busy'], 'false')
  for (const bouton of findAll(active, 'button')) {
    if (['missions-repo-main', 'missions-repo-remove'].includes(bouton.props.className)) {
      assert.equal(bouton.props.disabled, true, 'les gestes de la ligne active sont fermés pendant le geste')
    }
  }
  for (const bouton of findAll(autre, 'button')) {
    if (['missions-repo-main', 'missions-repo-remove'].includes(bouton.props.className)) {
      assert.equal(bouton.props.disabled, true, 'les autres lignes attendent la fin du geste')
    }
  }
  assert.equal(findAll(clone, 'button').filter((node) => node.props.className === 'missions-repo-remove').length, 0, 'un clone n’a pas de corbeille')
})

test('un dépôt illisible reste une ligne, et l’en-tête compte les refus', () => {
  const scan = {
    ...REPO_SCAN,
    count: 2,
    errors: [{ name: 'broken', message: 'not a git repository' }],
    repositories: [
      REPO_SCAN.repositories[1],
      {
        name: 'broken', path: '/Users/moi/projects/broken', kind: 'clone', branch: null,
        upstream: null, ahead: 0, behind: 0, dirty: 0, lastCommit: null, error: 'not a git repository',
      },
    ],
  }
  const { inner } = montrerRepositories(scanReady(scan))

  assert.match(textOf(inner), /2 repositories · scanned in 1\.9 s · 1 unreadable/)
  const ligne = findAll(inner, 'button').find((button) => button.props['data-repository'] === 'broken')
  assert.match(ligne.props['aria-label'], /unreadable/)
  assert.match(ligne.props.title, /not a git repository/)
  assert.match(textOf(inner), /One repository was left unreadable: broken\./)
  assert.match(textOf(inner), /The scan did not stop for them\./)
})

test('un scan en échec est un bandeau, une racine vide est un état vide', () => {
  const echec = montrerRepositories({ loading: false, data: null, error: 'permission denied' })
  const bandeau = findAll(echec.inner, 'div').find((div) => div.props.className === 'missions-repos-error')
  assert.ok(bandeau, 'l’échec est visible')
  assert.equal(bandeau.props.role, 'alert')
  assert.match(textOf(bandeau), /The scan failed\./)
  assert.match(textOf(bandeau), /permission denied/)

  const vide = montrerRepositories(scanReady({ root: '/Users/moi/projects/vide', count: 0, durationMs: 40, errors: [], repositories: [] }))
  assert.match(textOf(vide.inner), /No repository in the workspace root\./)
  assert.equal(
    findAll(vide.inner, 'input').some((node) => node.props['aria-label'] === 'Filter repositories'),
    false,
    'une racine vide ne monte pas la barre',
  )
  assert.match(textOf(vide.inner), /Scanned \/Users\/moi\/projects\/vide\./)
})

test('le volet lit le détail du dépôt choisi et le montre, sans liste de commits', () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = {
    ...repository,
    remote: 'https://github.com/daedalforge/missions.git',
    ahead: 1,
    behind: 0,
    commits: [
      { sha: 'a1b2c3d', date: Date.now() - 60 * 1000, subject: 'MIS-116: ajoute l’onglet' },
      { sha: '5de99bc', date: Date.now() - 26 * HOUR, subject: 'MIS-114: empile les étiquettes' },
    ],
  }
  const { api, ctx, registered } = charger(undefined, repositoriesStates(scanReady(detail), repository), memorySession())
  api.apply(ctx)
  const tree = registered.main({})

  const node = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(node, 'le volet du dépôt choisi est monté')
  const inner = renderTree(node)

  // Deux sections, Details au repos : c'est lui que le volet ouvre.
  const onglets = findAll(inner, 'button').filter((button) => button.props.role === 'tab')
  assert.deepEqual(onglets.map((button) => textOf(button)), ['Details', 'History'])
  assert.equal(onglets[0].props['aria-selected'], 'true')
  assert.equal(onglets[1].props['aria-selected'], 'false')

  assert.match(textOf(inner), /feat\/mis-116/)
  assert.match(textOf(inner), /https:\/\/github\.com\/daedalforge\/missions\.git/)
  assert.match(textOf(inner), /origin\/feat\/mis-116/)
  assert.match(textOf(inner), /1 ahead · 0 behind/)
  // Les commits ont quitté Details pour History : aucun n'est rendu ici.
  assert.doesNotMatch(textOf(inner), /a1b2c3d/)
  assert.doesNotMatch(textOf(inner), /commit/)
  assert.equal(findAll(inner, 'select').length, 0, 'Details ne montre pas encore le sélecteur de branche')
  assert.equal(findAll(inner, 'li').length, 0, 'Details n’a plus de liste')

  // Le volet se ferme par sa croix, et Échap : la touche est armée et retirée
  // avec le volet.
  assert.match(SOURCE, /if \(event\.key === 'Escape'\) onClose\(\)/)
  assert.match(SOURCE, /document\.addEventListener\('keydown', onKey\)/)
  assert.match(SOURCE, /return \(\) => document\.removeEventListener\('keydown', onKey\)/)
})

/**
 * Le volet d'un dépôt, monté avec les états que ses hooks consomment :
 * `repositoriesStates` puis [section, history, note] — le volet est invoqué par
 * `renderTree`, c'est donc là que ses trois `useState` prennent la file.
 */
function volet(states) {
  const { api, ctx, registered, setters, effects } = charger(undefined, states, memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  const node = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(node, 'le volet du dépôt choisi est monté')
  return { tree, node, inner: renderTree(node), setters, effects }
}

test('History montre une page, le total de la branche, et charge la suivante', async () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const page = (commits, hasMore) => ({
    branch: 'feat/mis-116',
    branches: ['main', 'feat/mis-116'],
    total: 3094,
    hasMore,
    commits,
  })
  const history = {
    loading: false, more: false, error: null,
    data: page([
      { sha: 'a1b2c3d', date: REPO_NOW - 60 * 1000, subject: 'MIS-116: ajoute l’onglet' },
      { sha: '5de99bc', date: REPO_NOW - 26 * HOUR, subject: 'MIS-114: empile les étiquettes' },
    ], true),
  }
  const { inner } = volet([
    ...repositoriesStates(scanReady(detail), repository),
    'history', history, null,
  ])

  const select = findAll(inner, 'select')[0]
  assert.deepEqual(findAll(inner, 'option').map((option) => option.props.value), ['main', 'feat/mis-116'])
  assert.equal(select.props.value, 'feat/mis-116', 'le sélecteur montre la branche lue')
  assert.match(textOf(inner), /3 094 commits on feat\/mis-116/, 'le total porte les milliers espacés')
  assert.match(textOf(inner), /a1b2c3d/)
  assert.match(textOf(inner), /MIS-114: empile les étiquettes/)
  assert.equal(findAll(inner, 'li').filter((li) => li.props.className === 'missions-history-commit').length, 2)

  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: true, json: async () => page([], false) }
  }
  try {
    // Changer de branche repart de la première page, et le dit au serveur.
    await select.props.onChange({ target: { value: 'main' } })
    const commits = () => appels.filter((url) => String(url).includes('repositories/commits'))
    assert.match(commits()[0], /repositories\/commits\?name=missions&skip=0&branch=main/)

    // « Show more » demande la page suivante de la branche affichée.
    const plus = findAll(inner, 'button').find((button) => textOf(button) === 'Show more')
    assert.ok(plus, 'la page a une suite')
    await plus.props.onClick()
    assert.match(commits()[1], /skip=2/, 'la page suivante commence après les deux lignes lues')
    assert.match(commits()[1], /branch=feat%2Fmis-116/, 'la branche choisie est conservée')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('passer à History charge la branche par défaut, sans en imposer une', async () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const { effects } = volet([
    ...repositoriesStates(scanReady(detail), repository),
    'history', { loading: false, more: false, data: null, error: null }, null,
  ])

  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: true, json: async () => ({ branch: 'main', branches: ['main'], commits: [], hasMore: false, total: 0 }) }
  }
  try {
    const lecture = effects.find((effect) => Array.isArray(effect.deps) && effect.deps[0] === 'history' && effect.deps[1] === repository.name)
    assert.ok(lecture, 'un effet lit History à son ouverture')
    lecture.fn()
    await new Promise((done) => setImmediate(done))
  } finally {
    globalThis.fetch = vraiFetch
  }

  assert.match(appels[0], /repositories\/commits\?name=missions&skip=0$/, 'la première page, sans branche imposée')
})

test('Show more ajoute la page suivante au lieu de la remplacer', async () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const page = (commits, hasMore) => ({ branch: 'main', branches: ['main'], total: 3, hasMore, commits })
  const history = {
    loading: false, more: false, error: null,
    data: page([
      { sha: 'a1b2c3d', date: REPO_NOW, subject: 'MIS-1: un' },
      { sha: '5de99bc', date: REPO_NOW, subject: 'MIS-2: deux' },
    ], true),
  }
  const { inner, setters } = volet([
    ...repositoriesStates(scanReady(detail), repository),
    'history', history, null,
  ])

  const vraiFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => page([{ sha: 'fffffff', date: REPO_NOW, subject: 'MIS-3: trois' }], false),
  })
  try {
    const plus = findAll(inner, 'button').find((button) => textOf(button) === 'Show more')
    await plus.props.onClick()
  } finally {
    globalThis.fetch = vraiFetch
  }

  // Pendant la lecture, la page affichée reste sous le sélecteur : il ne
  // disparaît pas sous le curseur qui vient de demander la suite.
  const pendant = setters[0](history)
  assert.equal(pendant.more, true)
  assert.equal(pendant.data, history.data)

  // À l'arrivée, la page reçue s'ajoute à celle qu'on avait.
  const apres = setters[1]({ ...history, loading: true, more: true })
  assert.equal(apres.loading, false)
  assert.equal(apres.more, false)
  assert.deepEqual(apres.data.commits.map((commit) => commit.sha), ['a1b2c3d', '5de99bc', 'fffffff'])
  assert.equal(apres.data.hasMore, false, 'la dernière page le dit')
})

test('un échec de History est un bandeau, pas un chargement sans fin', () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const { inner } = volet([
    ...repositoriesStates(scanReady(detail), repository),
    'history', { loading: false, more: false, data: null, error: 'no local branch to read' }, null,
  ])

  // La première lecture a échoué : rien à montrer, mais l'échec se dit — le
  // sélecteur n'attend plus une lecture qui n'arrivera jamais.
  const bandeau = findAll(inner, 'div').find((div) => div.props.className === 'missions-repos-error')
  assert.ok(bandeau, 'l’échec est visible')
  assert.equal(bandeau.props.role, 'alert')
  assert.match(textOf(bandeau), /no local branch to read/)
  assert.doesNotMatch(textOf(inner), /Reading branches…/, 'le sélecteur ne lit plus indéfiniment')
  assert.doesNotMatch(textOf(inner), /Loading…/, 'aucun chargement sans fin sous le bandeau')
})

test('les onglets du volet basculent, et un autre dépôt ramène à Details', () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const { inner, setters, effects } = volet([
    ...repositoriesStates(scanReady(detail), repository),
    'details', null, null,
  ])

  const onglet = findAll(inner, 'button').find((button) => textOf(button) === 'History')
  onglet.props.onClick()
  assert.equal(setters.at(-1), 'history', 'l’onglet choisi devient la section')

  // La remise à zéro ne dépend que du nom, et ouvre Details.
  const remise = effects.find((effect) => Array.isArray(effect.deps) && effect.deps.length === 1 && effect.deps[0] === repository.name)
  assert.ok(remise, 'un effet écoute le changement de dépôt')
  remise.fn()
  assert.equal(setters.at(-1), 'details', 'un autre dépôt rouvre le volet sur Details')
})

/**
 * Un serveur de test : la suppression et l'envoi répondent par la file donnée,
 * le relevé d'usage par un succès vide. Les appels sont gardés avec leur corps.
 */
function fauxServeur(reponses = []) {
  const vraiFetch = globalThis.fetch
  const appels = []
  globalThis.fetch = async (url, init = {}) => {
    appels.push({
      url: String(url),
      method: init.method ?? 'GET',
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    })
    if (String(url) === 'missions/api/repositories/remove') {
      const reponse = reponses.shift() ?? { ok: true, status: 200, body: { name: 'missions-gh20', removed: true } }
      return { ok: reponse.ok !== false, status: reponse.status ?? 200, json: async () => reponse.body ?? {} }
    }
    if (String(url) === 'missions/api/repositories/push') {
      const reponse = reponses.shift() ?? {
        ok: true,
        status: 200,
        body: { ok: true, pushed: true, branch: 'gh-20-hover', upstream: 'origin/gh-20-hover', ahead: 0, behind: 0 },
      }
      return { ok: reponse.ok !== false, status: reponse.status ?? 200, json: async () => reponse.body ?? {} }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  return { appels, restore: () => { globalThis.fetch = vraiFetch } }
}

/** Un `confirm` qui répond la file donnée et garde les questions posées. */
function fauxConfirm(reponses) {
  const vraiConfirm = globalThis.confirm
  const questions = []
  globalThis.confirm = (question) => {
    questions.push(question)
    return reponses.length > 0 ? reponses.shift() : false
  }
  return { questions, restore: () => { globalThis.confirm = vraiConfirm } }
}

test('un clic de ligne ouvre le volet, la croix et Échap le ferment', () => {
  const repository = REPO_SCAN.repositories[1]
  const { tree, inner, effects, setters } = montrerRepositories(scanReady(REPO_SCAN), repository, memorySession())

  // La ligne est un bouton, pas un dessin de bouton : son gestionnaire remet le
  // dépôt au sélecteur du panneau, et le changement d'onglet le remet à `null`.
  const lignes = findAll(inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.equal(lignes.length, 2)
  lignes[0].props.onClick()
  assert.deepEqual(setters.slice(-1), [repository], 'le clic d’une ligne ouvre ce dépôt')

  const volet = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(volet, 'le volet du dépôt choisi est monté')
  const fermer = findAll(renderTree(volet), 'button')
    .find((button) => button.props.className === 'missions-drawer-close')
  assert.ok(fermer, 'le volet a sa croix')
  fermer.props.onClick()
  assert.deepEqual(setters.slice(-1), [null], 'la croix ferme le volet')

  // Échap est une vraie touche : le volet l'arme à son montage, la retire en
  // partant, et seul `Escape` déclenche la fermeture.
  const ecoutes = new Map()
  const fauxDocument = {
    addEventListener: (type, callback) => { ecoutes.set(type, callback) },
    removeEventListener: (type) => { ecoutes.delete(type) },
  }
  const vraiDocument = globalThis.document
  globalThis.document = fauxDocument
  try {
    const touche = effects.find((effect) => /addEventListener\('keydown'/.test(String(effect.fn)) && /onClose\(\)/.test(String(effect.fn)))
    assert.ok(touche, 'le volet arme Échap à son montage')
    const avant = setters.length
    const retirer = touche.fn()
    assert.equal(typeof retirer, 'function', 'le volet rend son désabonnement')
    ecoutes.get('keydown')({ key: 'Escape' })
    assert.equal(setters.length, avant + 1, 'Échap passe par le sélecteur')
    assert.deepEqual(setters.slice(-1), [null], 'Échap ferme le volet')
    retirer()
    assert.equal(ecoutes.has('keydown'), false, 'la touche ne survit pas au volet')
  } finally {
    if (vraiDocument === undefined) delete globalThis.document
    else globalThis.document = vraiDocument
  }
})

test('l’onglet Repositories a sa grille et ses deux thèmes', () => {
  assert.match(regle('.missions-repo-grid'), /grid-template-columns/)
  assert.match(regle('.missions-repo-grid'), /minmax\(0, 1\.55fr\)/)
  assert.match(regle('.missions-repo-state[data-dirty="true"]'), /font-weight: 600/)
  assert.match(regle('.missions-repo-state[data-error="true"]'), /#cf222e/)

  // Le thème manga ne copie pas la grille : il l'habille de papier et d'encre.
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-repo \{/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-repo-head \{/)
  // La colonne du dernier commit cède la première quand le panneau rétrécit.
  assert.match(SOURCE, /@media \(max-width: 860px\) \{\s+\.missions-repo-grid \{ grid-template-columns: [^}]+\}\s+\.missions-col-commit \{ display: none; \}/)

  // Trois gestes tiennent dans la cellule d'actions : 80 px à l'en-tête, au
  // créneau des clones et dans la rangée, 74 px sous 860 px.
  assert.ok(regle('.missions-repo-headmain').includes('width: 80px'))
  assert.ok(regle('.missions-repo-main-slot').includes('width: 80px'))
  assert.match(SOURCE, /@media \(max-width: 860px\) \{[^@]*\.missions-repo-headmain \{ width: 74px; \}[^@]*\.missions-repo-main-slot \{ width: 74px; \}/)
  // L'envoi partage les règles des deux autres gestes, et la peau papier.
  assert.match(regle('.missions-repo-main, .missions-repo-push, .missions-repo-remove'), /width: 24px/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-repo-main, \.missions-panel\[data-skin="paper"\] \.missions-repo-push, \.missions-panel\[data-skin="paper"\] \.missions-repo-remove \{/)
  assert.match(SOURCE, /@media \(max-width: 860px\) \{[^@]*\.missions-repo-main, \.missions-repo-push, \.missions-repo-remove \{ width: 22px; height: 22px; \}/)
})

/** Le volet d'un dépôt, monté avec les services que le panneau lui passe. */
function voletDepot(repository, { services = undefined, note = null } = {}) {
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git' }
  const { api, ctx, registered, setters } = charger(
    undefined,
    [...repositoriesStates(scanReady(detail), repository), 'details', null, note],
    memorySession(),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const node = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(node, 'le volet du dépôt choisi est monté')
  // Le rendu réel passe `services` et `workspaceId` au volet : le test les
  // pose sur le même nœud.
  const propose = services ? { ...node, props: { ...node.props, services, workspaceId: 'w' } } : node
  return { inner: renderTree(propose), setters }
}

/**
 * Le volet d'un dépôt, monté avec le détail que le test lui donne et les
 * services que le panneau lui passe. `repositoriesStates` fournit quinze états
 * au panneau puis le seizième au `detail` du volet ; `renderTree` invoque le
 * volet, c'est donc là que ses quatre derniers `useState` prennent la file.
 */
function voletSquash(repository, { detail, services = undefined, note = null } = {}) {
  const detailState = detail ?? scanReady({ ...repository, remote: 'https://github.com/daedalforge/missions.git' })
  const { api, ctx, registered, setters } = charger(
    undefined,
    [...repositoriesStates(detailState, repository), 'details', null, note],
    memorySession(),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const node = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(node, 'le volet du dépôt choisi est monté')
  const propose = services ? { ...node, props: { ...node.props, services, workspaceId: 'w' } } : node
  return { inner: renderTree(propose), setters }
}

function boutonConflits(inner) {
  return findAll(inner, 'button').find((node) => node.props['aria-label'] === 'Resolve conflicts') ?? null
}

/** La rangée d'actions du pied : elle porte les deux gestes du dépôt. */
function actionsSquash(inner) {
  const actions = findAll(inner, 'div').filter((node) => node.props.className === 'missions-drawer-actions')
  assert.equal(actions.length, 1, 'une seule rangée d’actions')
  return actions[0]
}

function boutonSquash(inner) {
  const label = 'Squash the mission branch into one commit'
  const bouton = findAll(actionsSquash(inner), 'button').find((node) => node.props['aria-label'] === label
    || node.props['aria-label'] === 'Reading the repository…'
    || node.props['aria-label'] === 'The repository could not be read'
    || node.props['aria-label'] === 'Detached HEAD — no branch to squash')
  assert.ok(bouton, 'le bouton squash est dans la rangée')
  return bouton
}

test('le volet d’un dépôt porte « Resolve conflicts » et « Squash » dans la même rangée de pied', () => {
  for (const repository of REPO_SCAN.repositories) {
    const { inner } = voletDepot(repository)
    const bouton = boutonConflits(inner)
    assert.ok(bouton, `le geste resolve est rendu pour ${repository.name}`)
    assert.match(bouton.props.className, /missions-action--icon/)
    assert.equal(infobulleDe(inner, bouton), 'Resolve conflicts')
    assert.equal(bouton.props.type, 'button')
    assert.equal(textOf(bouton), '', 'icône seule : le nom vit dans l’infobulle et l’aria-label')
    assert.equal(findAll(bouton, 'svg').length, 1, 'le bouton porte son dessin')

    const squash = boutonSquash(inner)
    assert.equal(infobulleDe(inner, squash), 'Squash the mission branch into one commit')
    assert.equal(textOf(squash), '', 'icône seule : le nom vit dans l’infobulle et l’aria-label')
    assert.equal(findAll(squash, 'svg').length, 1, 'le bouton porte son dessin')

    // Le pied reprend la famille du volet mission.
    const pied = findAll(inner, 'div').find((node) => node.props.className === 'missions-drawer-foot')
    assert.ok(pied, 'le pied porte .missions-drawer-foot')
    const actions = findAll(pied, 'div').find((node) => node.props.className === 'missions-drawer-actions')
    assert.ok(actions, 'les actions portent .missions-drawer-actions')
    assert.deepEqual(findAll(actions, 'button').map((node) => node.props['aria-label']), ['Resolve conflicts', 'Squash the mission branch into one commit'])
  }
})

test('un clic sur « Resolve conflicts » ouvre la session dans le workspace du dépôt', async () => {
  const repository = REPO_SCAN.repositories[1]
  const ouverts = []
  const services = {
    getService: (name) => {
      if (name === 'uiWorkspace') {
        return { startSession: (id, options) => ouverts.push({ id, prompt: options?.prompt }) }
      }
      if (name === 'workspaces') {
        return {
          list: {
            getSnapshot: () => [
              { workspaceId: 'w-zeta', path: '/Users/moi/projects/zeta' },
              { workspaceId: 'w-missions', path: repository.path },
            ],
          },
        }
      }
      return null
    },
  }

  const { inner } = voletDepot(repository, { services })
  await boutonConflits(inner).props.onClick()

  assert.equal(ouverts.length, 1, 'un clic, une session')
  assert.equal(ouverts[0].id, 'w-missions', 'l’identifiant est celui du workspace dont le chemin est le dépôt')
  assert.match(ouverts[0].prompt, /Chemin : \/Users\/moi\/projects\/missions\./)
  assert.match(ouverts[0].prompt, /Branche courante : feat\/mis-116\./)
  assert.match(ouverts[0].prompt, /tu ne merges jamais la PR/)
  assert.match(ouverts[0].prompt, /tu n’écris jamais sur main/)
})

/** Le contrôleur qui nomme, rattaché au workspace du dépôt : un autre vient d'abord. */
function servicesQuiNommentLeDepot(repository) {
  const { services, appels } = servicesQuiNomment()
  const autre = { workspaceId: 'w-autre', path: `${REPO_SCAN.root}/autre` }
  return {
    appels,
    services: {
      getService: (name) => (name === 'workspaces'
        ? { list: { getSnapshot: () => [autre, { workspaceId: 'w-depot', path: repository.path }] } }
        : services.getService(name)),
    },
  }
}

test('un clic sur « Resolve conflicts » crée, nomme, préremplit et ouvre la session du dépôt', async () => {
  // Given le volet du dépôt `missions` et un contrôleur de sessions qui nomme
  const repository = REPO_SCAN.repositories[1]
  const { services, appels } = servicesQuiNommentLeDepot(repository)
  const { inner } = voletDepot(repository, { services })

  // When le geste « Resolve conflicts » part
  await boutonConflits(inner).props.onClick()

  // Then la session naît dans le workspace dont le chemin est le dépôt, sous
  // le titre du dépôt, avant que son brouillon soit posé et qu'elle soit ouverte
  assert.deepEqual(appels.created, [{ workspaceId: 'w-depot' }], 'le workspace est choisi par son chemin')
  assert.deepEqual(appels.renamed, ['missions - Fix conflicts'])
  assert.deepEqual(appels.prompted, [repositoryConflictPrompt(repository)])
  assert.deepEqual(appels.opened, ['s-nouvelle'])
  assert.deepEqual(appels.ordre, ['rename', 'open'], 'le nom est posé avant l’ouverture')
  assert.deepEqual(appels.startSession, [], 'le chemin nommant remplace startSession')
})

test('le nom de la session de conflits suit le dépôt dont le volet est ouvert', async () => {
  // Given le volet du dépôt `zeta`, distinct de `missions`
  const repository = REPO_SCAN.repositories[0]
  const { services, appels } = servicesQuiNommentLeDepot(repository)
  const { inner } = voletDepot(repository, { services })

  // When le geste « Resolve conflicts » part
  await boutonConflits(inner).props.onClick()

  // Then le titre suit le nom du dépôt, jamais une valeur figée, et le
  // workspace reste celui de ce dépôt
  assert.deepEqual(appels.created, [{ workspaceId: 'w-depot' }])
  assert.deepEqual(appels.renamed, ['zeta - Fix conflicts'])
})

test('le volet d’un dépôt porte « Squash the mission branch into one commit » dans son pied', () => {
  const label = 'Squash the mission branch into one commit'
  for (const repository of REPO_SCAN.repositories) {
    const { inner } = voletSquash(repository)
    const bouton = boutonSquash(inner)
    assert.equal(bouton.props.className, 'missions-action missions-action--icon missions-action--primary')
    assert.equal(bouton.props.type, 'button')
    assert.equal(infobulleDe(inner, bouton), label)
    assert.equal(bouton.props['aria-label'], label)
    assert.equal(bouton.props.disabled, false)
    assert.equal(textOf(bouton), '', 'icône seule : le nom vit dans l’infobulle et l’aria-label')
    assert.equal(findAll(bouton, 'svg').length, 1, 'le bouton porte son dessin')
    // Le pied reprend la famille du volet mission.
    const pied = findAll(inner, 'div').find((node) => node.props.className === 'missions-drawer-foot')
    assert.ok(pied, 'le pied porte .missions-drawer-foot')
    assert.ok(findAll(pied, 'div').some((node) => node.props.className === 'missions-drawer-actions'), 'la rangée est dans le pied')
  }
})

test('sans détail lisible ou sans branche, « Squash » reste visible, désactivé, et dit pourquoi', () => {
  const repository = REPO_SCAN.repositories[1]

  const lectureArbre = voletSquash(repository, { detail: { loading: true, data: null, error: null } }).inner
  const lecture = boutonSquash(lectureArbre)
  assert.equal(lecture.props.disabled, true)
  assert.equal(infobulleDe(lectureArbre, lecture), 'Reading the repository…')
  assert.equal(lecture.props['aria-label'], 'Reading the repository…')

  const echecArbre = voletSquash(repository, { detail: { loading: false, data: null, error: 'fatal: not a git repository' } }).inner
  const echec = boutonSquash(echecArbre)
  assert.equal(echec.props.disabled, true)
  assert.equal(infobulleDe(echecArbre, echec), 'The repository could not be read')
  assert.equal(echec.props['aria-label'], 'The repository could not be read')

  const detacheArbre = voletSquash(repository, { detail: scanReady({ ...repository, detached: true, branch: null, remote: 'x' }) }).inner
  const detache = boutonSquash(detacheArbre)
  assert.equal(detache.props.disabled, true)
  assert.equal(infobulleDe(detacheArbre, detache), 'Detached HEAD — no branch to squash')
  assert.equal(detache.props['aria-label'], 'Detached HEAD — no branch to squash')

  // Le détail donne une branche : le geste se débloque et reprend son nom.
  const actifArbre = voletSquash(repository).inner
  const actif = boutonSquash(actifArbre)
  assert.equal(actif.props.disabled, false)
  assert.equal(infobulleDe(actifArbre, actif), 'Squash the mission branch into one commit')
})

test('un clic sur « Squash » ouvre la session dans le workspace du dépôt, sans l’envoyer', async () => {
  const repository = REPO_SCAN.repositories[1]
  const ouverts = []
  let envoye = false
  const services = {
    getService: (name) => {
      if (name === 'uiWorkspace') {
        return { startSession: (id, options) => ouverts.push({ id, prompt: options?.prompt }) }
      }
      if (name === 'workspaces') {
        return {
          list: {
            getSnapshot: () => [
              { workspaceId: 'w-zeta', path: '/Users/moi/projects/zeta' },
              { workspaceId: 'w-missions', path: repository.path },
            ],
          },
        }
      }
      if (name === 'sessions') return { create: () => { envoye = true; throw new Error('sent') } }
      return null
    },
  }

  const { inner } = voletSquash(repository, { services })
  await boutonSquash(inner).props.onClick()

  assert.equal(ouverts.length, 1, 'un clic, une session')
  assert.equal(ouverts[0].id, 'w-missions', 'l’identifiant est celui du workspace dont le chemin est le dépôt')
  assert.equal(envoye, false, 'le prompt est posé dans le composeur, jamais envoyé')
  assert.match(ouverts[0].prompt, /Chemin : \/Users\/moi\/projects\/missions\./)
  assert.match(ouverts[0].prompt, /Branche courante : feat\/mis-116\./)
  assert.match(ouverts[0].prompt, /git reset --soft/)
  assert.match(ouverts[0].prompt, /tu ne merges jamais la PR/)
  assert.match(ouverts[0].prompt, /tu n’écris jamais sur main/)
})

test('une session refusée dit « Session not opened: … » sans perdre le prompt', async () => {
  const repository = REPO_SCAN.repositories[1]
  const envois = []
  const services = {
    getService: (name) => (name === 'uiWorkspace'
      ? { startSession: (id, options) => { envois.push(options?.prompt); throw new Error('workspace/not-found') } }
      : null),
  }

  const { inner, setters } = voletSquash(repository, { services })
  const bouton = boutonSquash(inner)
  await bouton.props.onClick()

  assert.ok(setters.includes('Session not opened: workspace/not-found'), 'l’échec est dit en une ligne')
  // Le prompt n’est pas perdu : un second clic envoie exactement le même.
  await bouton.props.onClick()
  assert.equal(envois.length, 2)
  assert.equal(envois[0], envois[1])

  // La note est rendue dans le volet, au-dessus du bouton qui reste en place.
  const apres = voletSquash(repository, { services, note: 'Session not opened: workspace/not-found' })
  assert.match(textOf(apres.inner), /Session not opened: workspace\/not-found/)
  assert.equal(textOf(boutonSquash(apres.inner)), '', 'le bouton reste une icône après l’échec')
})

test('le bouton « Squash » compte « repository.squash », un seul POST, aucun autre appel', async () => {
  const spy = espionUsage()
  try {
    const repository = REPO_SCAN.repositories[1]
    const services = {
      getService: (name) => {
        if (name === 'uiWorkspace') return { startSession: () => {} }
        if (name === 'workspaces') return { list: { getSnapshot: () => [{ workspaceId: 'w-missions', path: repository.path }] } }
        return null
      },
    }
    const { inner } = voletSquash(repository, { services })
    await boutonSquash(inner).props.onClick()
    // Le relevé se lit AVANT `geste`, qui vide `appels` : un seul appel part,
    // le POST du geste — ni lecture, ni création, ni envoi de session.
    assert.deepEqual(
      spy.appels,
      [{ url: 'missions/api/usage', method: 'POST', body: { element: 'repository.squash' } }],
      'un clic, un seul appel : le POST missions/api/usage, aucun autre',
    )
    spy.geste('repository.squash')
  } finally {
    spy.restore()
  }
})

test('le bouton des conflits compte « repository.resolve », un seul POST', async () => {
  const spy = espionUsage()
  try {
    const repository = REPO_SCAN.repositories[1]
    const services = {
      getService: (name) => {
        if (name === 'uiWorkspace') return { startSession: () => {} }
        if (name === 'workspaces') return { list: { getSnapshot: () => [{ workspaceId: 'w-missions', path: repository.path }] } }
        return null
      },
    }
    const { inner } = voletDepot(repository, { services })
    await boutonConflits(inner).props.onClick()
    spy.geste('repository.resolve')
  } finally {
    spy.restore()
  }
})

function monterVoletCloture(mission = { ...MISSION, state: 'ready-for-prod', updatedAt: MISSION.updated }) {
  return monterVolet(mission)
}

function boutonCloture(tree) {
  return findAll(tree, 'button').find((node) => /close the local checkout/i.test(nomDuGeste(node))) ?? null
}

test('le volet ne propose la clôture locale qu’en ready-for-prod', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'in-review', 'done', 'blocked', null]) {
    const { tree } = monterVoletCloture({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(boutonCloture(tree), null, `aucun bouton de clôture pour ${state}`)
  }

  const { tree } = monterVoletCloture()
  const bouton = boutonCloture(tree)
  assert.ok(bouton, 'le bouton doit être rendu en ready-for-prod')
  assert.equal(bouton.props.className, 'missions-action missions-action--icon missions-action--danger')
  assert.equal(bouton.props.disabled, false)
  assert.equal(typeof bouton.props.onClick, 'function')
  // Le geste destructif suit la règle du pied : une icône, son nom en infobulle
  // et en nom accessible. L'état armé, lui, se voit dans le bouton.
  assert.equal(nomDuGeste(bouton), 'Close the local checkout')
  assert.equal(infobulleDe(tree, bouton), 'Close the local checkout')
  assert.equal(bouton.props.title, undefined, 'plus de title natif')
  assert.equal(textOf(bouton), '')
  const dessins = findAll(bouton, 'svg')
  assert.equal(dessins.length, 1)
  assert.equal(dessins[0].props['aria-hidden'], 'true')

  // Il ouvre la rangée, dont la session reste le dernier geste : le geste
  // destructif ne colle pas au bouton primaire.
  const foot = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-foot')
  assert.ok(foot, 'le pied du volet est rendu')
  const enfants = foot.children.filter((child) => child !== null && child !== false)
  assert.deepEqual(enfants.map((child) => child.props.className), ['missions-drawer-actions'])
  const boutons = gestesDeLaRangee(enfants[0])
  assert.equal(nomDuGeste(boutons[0]), 'Pin', 'la punaise ouvre la rangée')
  assert.equal(nomDuGeste(boutons[1]), 'Close the local checkout', 'la clôture suit la punaise')
  const iSession = boutons.findIndex((node) => /^Start a session/.test(nomDuGeste(node)))
  assert.equal(iSession, boutons.length - 1, 'la session reste le dernier geste de la rangée')

  // L'état armé est porté par le bouton : classe, nom et dessin changent.
  assert.match(SOURCE, /armedClose \? 'Confirm — close the local checkout' : 'Close the local checkout'/)
  assert.match(SOURCE, /missions-action--danger-armed/)
  assert.match(SOURCE, /h\(ActionIcon, \{ name: closing \|\| !armedClose \? 'close' : 'confirm' \}\)/)
  assert.match(SOURCE, /\.missions-action--danger-armed \{[^}]*background: var\(--dsw-alias-label-danger/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-action--danger-armed \{[^}]*--skin-accent-strong/)

  // Le câblage du bundle, en plus du rendu.
  assert.match(SOURCE, /const LOCAL_CLOSE_URL = 'missions\/api\/local-close'/)
  assert.match(SOURCE, /body: JSON\.stringify\(\{ key: mission\.key, project: mission\.project \?\? null \}\)/)
  assert.match(SOURCE, /mission\.state === 'ready-for-prod'/)
  assert.match(SOURCE, /\.missions-action--danger \{/)
})

test('la clôture ouvre la rangée, et la primaire la ferme', () => {
  const { tree } = monterVoletCloture()
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.ok(actions, 'la rangée du pied est rendue')
  const gestes = gestesDeLaRangee(actions)
  const noms = gestes.map(nomDuGeste)
  assert.equal(noms[0], 'Pin', 'la punaise ouvre la rangée')
  assert.equal(noms[1], 'Close the local checkout', 'le geste destructif suit la punaise')
  assert.match(noms.at(-1), /^Start a session/, 'la session de l’étape la ferme')
  assert.equal(noms.length, 5, 'punaise, clôture, ticket, session libre, session de l’étape')
  for (const geste of gestes) {
    assert.equal(textOf(geste), '', 'aucun geste de la rangée ne porte de texte')
    assert.equal(findAll(geste, 'svg').length, 1)
  }
})

test('le premier clic arme la clôture, le second envoie la clé', async () => {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        key: 'MIS-42', branch: 'fix/mis-42', base: 'main', cloneSha: '1234567',
        worktreesRemoved: ['/w/wt'], branchRemoved: true, macheteUpdated: true,
      }),
    }
  }

  const { tree, setters } = monterVoletCloture()
  const bouton = boutonCloture(tree)

  await bouton.props.onClick()
  assert.deepEqual(writes(calls), [], 'le premier clic n’écrit rien')
  assert.ok(setters.includes(true), 'le premier clic arme le bouton')
  const armeNote = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(armeNote.error, false)
  assert.match(armeNote.text, /Click again to confirm/)

  await bouton.props.onClick()
  assert.deepEqual(writes(calls), [
    { url: 'missions/api/local-close', method: 'POST', body: { key: 'MIS-42', project: 'missions' } },
  ])
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /Local checkout closed: fix\/mis-42 deleted, 1 worktree\(s\) removed, clone on main \(1234567\)/)
})

test('un refus de clôture se dit, et le bouton se réarme pour un nouvel essai', async () => {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url) })
    return { ok: false, status: 409, json: async () => ({ error: 'pull request #7 is not merged' }) }
  }

  const { tree, setters } = monterVoletCloture()
  const bouton = boutonCloture(tree)

  await bouton.props.onClick()
  await bouton.props.onClick()

  assert.equal(writes(calls).length, 1)
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /Local close refused: pull request #7 is not merged/)

  // Le refus rend le geste inoffensif mais réarmable : un clic de plus
  // redevient une demande, pas une écriture immédiate.
  await bouton.props.onClick()
  assert.equal(writes(calls).length, 1, 'le clic après refus réarme sans écrire')
  const rearme = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.match(rearme.text, /Click again to confirm/)
})

test('une mission sans branche garde le bouton de clôture, mais désarmé', () => {
  const { tree } = monterVoletCloture({ ...MISSION, state: 'ready-for-prod', branch: null, updatedAt: MISSION.updated })
  const bouton = boutonCloture(tree)
  assert.ok(bouton)
  assert.equal(bouton.props.disabled, true)
  assert.match(infobulleDe(tree, bouton), /branch is not declared/)
  assert.equal(nomDuGeste(bouton), 'Close the local checkout', 'le nom ne change pas quand le geste est refusé')
  assert.equal(bouton.props['aria-describedby'], 'missions-session-blocked')
})

/* Tolgee: le geste n'apparaît que pour un projet qui déclare ses locales. */

const TRANSLATIONS = {
  locales: ['fr', 'en'],
  languageFile: 'locales/{locale}.json',
  reference: 'fr',
}

/** Le bouton de l'import Tolgee, nommé par son libellé accessible. */
function boutonTolgee(tree) {
  return boutonGeste(tree, 'Tolgee import')
}

test('un projet sans locales ne gagne jamais le geste, quel que soit l’état', () => {
  // Given: une mission dont le projet ne déclare pas ses locales.
  const etats = ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done', null]

  // When: le volet s'ouvre sur chacun de ces états.
  const arbres = etats.map((state) => monterVolet({ ...MISSION, state, translations: null, updatedAt: MISSION.updated }).tree)

  // Then: aucun n'offre l'import — la règle des locales reste vraie, même au
  // travail en cours et au-delà.
  arbres.forEach((tree, index) => {
    assert.equal(boutonTolgee(tree), null, `aucun import Tolgee pour ${etats[index]} sans translations`)
  })
})

test('une mission traduite n’offre le geste qu’entre le travail en cours et la relecture', () => {
  // Given: un projet qui déclare ses locales.
  const horsSeuil = ['to-refine', 'ready', 'ready-for-prod', 'done', null, 'unknown']

  // When: le volet s'ouvre sur un état d'avant le travail, d'après la relecture,
  // ou que le workflow ne connaît pas.
  const arbres = horsSeuil.map((state) => monterVolet({ ...MISSION, state, translations: TRANSLATIONS, updatedAt: MISSION.updated }).tree)

  // Then: le geste est absent, et son bilan n'a aucune raison d'être à l'écran.
  arbres.forEach((tree, index) => {
    assert.equal(boutonTolgee(tree), null, `aucun import Tolgee en ${horsSeuil[index]}`)
    assert.equal(
      findAll(tree, 'p').some((node) => node.props.className === 'missions-tolgee-note'),
      false,
      `aucun bilan Tolgee en ${horsSeuil[index]}`,
    )
  })
})

test('une mission traduite garde le geste du travail en cours et de sa relecture', () => {
  // Given: un projet qui déclare ses locales, une mission qui démarre puis sa
  // relecture.
  const etats = ['in-progress', 'in-review']

  // When: le volet s'ouvre dans chacun de ces états.
  const arbres = etats.map((state) => monterVolet({ ...MISSION, state, translations: TRANSLATIONS, updatedAt: MISSION.updated }).tree)

  // Then: le geste est rendu, actif, avec ses deux noms, et il se clique.
  arbres.forEach((tree, index) => {
    const bouton = boutonTolgee(tree)
    assert.ok(bouton, `le bouton est rendu en ${etats[index]}`)
    assert.equal(bouton.props.className, 'missions-action missions-action--icon')
    assert.equal(infobulleDe(tree, bouton), 'Tolgee import')
    assert.equal(bouton.props['aria-label'], 'Tolgee import')
    assert.equal(bouton.props.disabled, false)
    assert.equal(textOf(bouton), '', 'icône seule : le nom vit dans l’infobulle et l’aria-label')
    assert.equal(findAll(bouton, 'svg').length, 1, 'le bouton porte son dessin')
    assert.equal('aria-describedby' in bouton.props, false, 'le geste ne dépend pas du verrou de session')
    assert.equal(typeof bouton.props.onClick, 'function')
  })
})

test('l’import Tolgee se place entre le ticket et les remontées', () => {
  const { tree } = monterVolet({ ...MISSION, state: 'in-review', translations: TRANSLATIONS, updatedAt: MISSION.updated })
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.ok(actions, 'la rangée du pied est rendue')
  const noms = gestesDeLaRangee(actions).map(nomDuGeste)
  const iTolgee = noms.indexOf('Tolgee import')
  const iFeedback = noms.indexOf('Check the PR feedback')
  const iValidation = noms.indexOf('PR validated')
  assert.ok(iTolgee > 0, 'l’import suit le ticket')
  assert.ok(iTolgee < iFeedback, 'l’import précède les remontées')
  assert.ok(iTolgee < iValidation, 'l’import précède la validation')
  assert.equal(iValidation, noms.length - 1, 'la validation reste le dernier geste')
})

test('à l’ouverture du volet, ni bilan ni rapport Tolgee ne sont rendus', () => {
  // Given: une mission traduite, sans clic sur l'import.
  const { tree } = monterVolet({ ...MISSION, translations: TRANSLATIONS, updatedAt: MISSION.updated })

  // Then: le geste est là, son résultat n'existe pas encore.
  assert.ok(boutonTolgee(tree), 'le bouton reste rendu')
  assert.equal(
    findAll(tree, 'p').some((node) => node.props.className === 'missions-tolgee-note'),
    false,
    'aucun bilan avant le clic',
  )
  assert.equal(
    findAll(tree, 'div').some((node) => node.props.className === 'missions-tolgee'),
    false,
    'aucun rapport avant le clic',
  )
})

test('un clic sur l’import Tolgee envoie la clé et rend le bilan', async () => {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        file: 'missions/MIS-42/import-tolgee.xliff',
        keys: [
          { key: 'greet', value: 'Bonjour', missing: ['en'], occurrences: ['src/a.js:1'] },
          { key: 'bye', value: 'Au revoir', missing: ['en', 'de'], occurrences: ['src/b.js:2'] },
        ],
        untranslated: [],
        warnings: [],
      }),
    }
  }

  const { tree, setters, rerendre } = monterVolet({ ...MISSION, translations: TRANSLATIONS, updatedAt: MISSION.updated })
  await boutonTolgee(tree).props.onClick()

  const imports = calls.filter((entry) => entry.url === 'missions/api/tolgee')
  assert.deepEqual(imports, [{ url: 'missions/api/tolgee', method: 'POST', body: { key: 'MIS-42', project: 'missions' } }])
  assert.ok(calls.some((entry) => entry.url === 'missions/api/usage'), 'le geste se compte')
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /2 clé\(s\) manquante\(s\) en en, de/)
  assert.match(note.text, /fichier écrit dans missions\/MIS-42\/import-tolgee\.xliff/)
  const rapport = setters.filter((value) => Array.isArray(value) && value.length === 2).at(-1)
  assert.deepEqual(rapport.map((entry) => entry.key), ['greet', 'bye'])
  assert.equal(setters.at(-1), false, 'le bouton se réarme après le rapport')

  // Then: le bilan et les clés sont bien rendus, pas seulement posés.
  const apres = rerendre()
  const bilan = findAll(apres, 'p').find((node) => node.props.className === 'missions-tolgee-note')
  assert.ok(bilan, 'le bilan du clic se lit dans les détails')
  assert.equal(bilan.props.role, 'status')
  assert.match(textOf(bilan), /2 clé\(s\) manquante\(s\) en en, de — fichier écrit dans missions\/MIS-42\/import-tolgee\.xliff/)
  const liste = findAll(apres, 'div').find((node) => node.props.className === 'missions-tolgee')
  assert.ok(liste, 'le rapport du clic est rendu')
  assert.match(textOf(liste), /greet/)
  assert.match(textOf(liste), /manque en en/)
})

test('sans clé manquante, l’import Tolgee le dit sans fichier', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      file: null,
      keys: [],
      untranslated: [{ key: 'newKey', occurrences: ['src/a.js:3'] }],
      warnings: [],
    }),
  })

  const { tree, setters, rerendre } = monterVolet({ ...MISSION, translations: TRANSLATIONS, updatedAt: MISSION.updated })
  await boutonTolgee(tree).props.onClick()

  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /1 clé\(s\) sans valeur fr à écrire d’abord — aucun fichier écrit\./)
  assert.ok(
    setters.some((value) => Array.isArray(value) && value[0]?.key === 'newKey'),
    'la clé sans fr est gardée pour la liste à part',
  )

  // Then: la liste à part est rendue, le fichier n'est pas annoncé.
  const apres = rerendre()
  const liste = findAll(apres, 'div').find((node) => node.props.className === 'missions-tolgee')
  assert.ok(liste, 'le rapport du clic est rendu')
  assert.match(textOf(liste), /À écrire en fr d’abord/)
  assert.match(textOf(liste), /newKey/)
  assert.match(textOf(liste), /src\/a\.js:3/)
  assert.doesNotMatch(textOf(liste), /fichier écrit/)
})

test('un refus de l’import Tolgee se dit et rend le bouton', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: 'no changed source file on feat/mis-42 against main' }),
  })

  const { tree, setters, rerendre } = monterVolet({ ...MISSION, translations: TRANSLATIONS, updatedAt: MISSION.updated })
  await boutonTolgee(tree).props.onClick()

  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /^Import Tolgee : no changed source file on feat\/mis-42 against main/)
  assert.equal(setters.at(-1), false, 'le bouton se réarme après le refus')

  // Then: l'échec est lu à l'écran, en alerte, sans rapport vide à côté.
  const apres = rerendre()
  const alerte = findAll(apres, 'p').find((node) => node.props.role === 'alert')
  assert.ok(alerte, 'l’échec est rendu en alerte')
  assert.match(textOf(alerte), /^Import Tolgee : no changed source file on feat\/mis-42 against main/)
  assert.equal(findAll(apres, 'div').some((node) => node.props.className === 'missions-tolgee'), false)
})

test('le bundle câble l’URL, le dessin et le rapport Tolgee', () => {
  assert.match(SOURCE, /const TOLGEE_URL = 'missions\/api\/tolgee'/)
  assert.match(SOURCE, /h\(ActionIcon, \{ name: 'tolgee' \}\)/)
  assert.match(SOURCE, /if \(name === 'tolgee'\)/)
  assert.match(SOURCE, /body: JSON\.stringify\(\{ key: mission\.key, project: mission\.project \?\? null \}\)/)
  // Le rapport nomme les deux listes, chacune avec sa raison d'être.
  assert.match(SOURCE, /Clés de traduction du diff/)
  assert.match(SOURCE, /À écrire en fr d’abord/)
  assert.match(SOURCE, /manque en \$\{entry\.missing\.join\(', '\)\}/)
  assert.match(SOURCE, /entry\.occurrences \?\? \[\]\)\.join/)
  assert.match(SOURCE, /className: 'missions-tolgee'/)
  // Le style existe dans le bundle généré, pas seulement dans le template.
  assert.match(regle('.missions-tolgee'), /display: grid/)
  assert.match(SOURCE, /mission\.translations && stateInRange\(mission\.state, 'in-progress', 'in-review'\)/)
})

/* Usage: le relevé se lit dans un onglet, et chaque geste s'y compte. */

const DAY = 86_400_000
const USAGE_NOW = Date.now()
// Le relevé garde des dates ISO : c'est ce que la route renvoie, tel quel.
const USAGE_AGO = (days) => new Date(USAGE_NOW - days * DAY).toISOString()

/**
 * Un relevé tel que la route le renvoie : quatre gestes déclarés, un retiré.
 *
 * Le retiré pèse le total, donc la part des autres : c'est ce qui fait tenir
 * les quatre verdicts dans le même relevé.
 */
const USAGE_LOADED = {
  version: 1,
  startedAt: USAGE_AGO(40),
  updatedAt: USAGE_AGO(0.1),
  broken: false,
  elements: {
    'tab.usage': { count: 25, firstUsed: USAGE_AGO(40), lastUsed: USAGE_AGO(0.1), values: {} },
    'filter.state': { count: 6, firstUsed: USAGE_AGO(20), lastUsed: USAGE_AGO(2), values: { 'in-review': 4, ready: 2 } },
    'mission.declare': { count: 1, firstUsed: USAGE_AGO(90), lastUsed: USAGE_AGO(90), values: {} },
    'tab.done': { count: 0, firstUsed: null, lastUsed: null, values: {} },
    'old.gesture': { count: 68, firstUsed: USAGE_AGO(200), lastUsed: USAGE_AGO(120), values: {} },
  },
}

/**
 * Le panneau monté sur la section Usage de Settings, avec le relevé déjà lu :
 * les états de la barre, l'onglet, la section, puis celui que `UsageTab`
 * consomme en se montant.
 */
/**
 * Le panneau monté sur une section de Settings, sans aucune autre fiche : de
 * quoi prouver que le volet vide ne revient sous aucune des trois sections.
 */
function monterSection(section) {
  const { api, ctx, registered } = charger(
    undefined,
    [
      EMPTY_BAR,
      dashboardView(DASH_MISSIONS),
      'settings',
      '',
      { ...EMPTY_BAR.filters },
      null,
      'default',
      null,
      EMPTY_BAR,
      { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null },
      '',
      { ...EMPTY_BAR.filters, state: ['done'] },
      0,
      section,
      { loading: true, data: null, error: null },
      null,
    ],
    memorySession({ 'missions.tab': section }),
  )
  api.apply(ctx)
  return registered.main({})
}

/**
 * Le panneau monté sur Settings, avec le relevé déjà lu : les états de la
 * barre, l'onglet, la section, puis ceux que la vue consomme en se montant.
 * `selected` garde une mission choisie hors de l'onglet, pour prouver qu'elle
 * n'ouvre pas de fiche sous Settings.
 */
function monterUsage(releve = USAGE_LOADED, selected = null) {
  const { api, ctx, registered, setters, effects } = charger(
    undefined,
    [
      EMPTY_BAR,
      dashboardView(DASH_MISSIONS),
      'settings',
      '',
      { ...EMPTY_BAR.filters },
      selected,
      'default',
      null,
      EMPTY_BAR,
      { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null },
      '',
      { ...EMPTY_BAR.filters, state: ['done'] },
      // Le compte des dépôts de la pastille, lu au montage et gardé dans le panneau.
      null,
      // Le quatorzième état est la section de Settings, restaurée avec l'onglet.
      'usage',
      // Le quinzième est le résumé du Dashboard, lu à l'ouverture du sien.
      { loading: true, data: null, error: null },
      // L'index des checklists de l'arbre, avant celui de `UsageTab`.
      null,
      // Le tiroir de création, fermé : `UsageTab` vient après.
      false,
      // La couche d'infobulle, éteinte au repos, puis la pastille de Tasks,
      // sans nombre avant sa route : `UsageTab` vient après.
      null,
      null,
      { loading: false, usage: releve, error: null },
    ],
    memorySession({ 'missions.tab': 'usage' }),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const tab = findAll(tree, 'UsageTab')[0]
  assert.ok(tab, 'l’onglet Usage porte sa vue')
  return { tree, tab, inner: renderTree(tab), setters, effects }
}

test('chaque geste du registre est émis par un endroit du panneau, et rien d’autre', () => {
  const known = new Set(USAGE_ELEMENTS.map((element) => element.id))
  // Les identifiants écrits en clair : s'ils sortent du registre, c'est une
  // faute de frappe que la route refusera en 400 au premier clic.
  const staticIds = [...SOURCE.matchAll(/track\('([a-z][a-z.\-]*)'/g)].map((match) => match[1])
  assert.ok(staticIds.length > 20, 'le panneau compte ses gestes')
  for (const id of staticIds) assert.ok(known.has(id), `geste inconnu du registre : ${id}`)

  // Les familles dynamiques : une seule écriture pour toutes leurs valeurs.
  const families = {
    tab: /track\(`tab\.\$\{viewed\}`\)/,
    filter: /track\(`filter\.\$\{key\}`/,
    'mission.tab': /track\(`mission\.tab\.\$\{entry\.id\}`\)/,
    'repository.tab': /track\(`repository\.tab\.\$\{entry\.id\}`\)/,
    'workflow.arc': /track\(exists \? 'workflow\.arc\.update' : 'workflow\.arc\.add'\)/,
  }
  for (const [family, pattern] of Object.entries(families)) {
    assert.match(SOURCE, pattern, `la famille ${family} est comptée depuis un seul point`)
  }

  // Chaque identifiant du registre est donc émis, soit en clair, soit par sa
  // famille : aucun geste déclaré ne reste sans compteur.
  const covered = (id) => staticIds.includes(id) || Object.keys(families).some((family) => id.startsWith(`${family}.`))
  const orphans = USAGE_ELEMENTS.map((element) => element.id).filter((id) => !covered(id))
  assert.deepEqual(orphans, [])
})

test('chaque adresse client passe par le préfixe des routes du panneau', () => {
  const urls = [...SOURCE.matchAll(/[A-Z_]+_URL = '([^']+)'/g)].map((match) => match[1])
  assert.ok(urls.length >= 14)
  for (const url of urls) assert.ok(url.startsWith('missions/api/'), `adresse hors du préfixe : ${url}`)
  // Et aucune adresse complète ne s'écrit ailleurs que dans ces constantes.
  assert.doesNotMatch(SOURCE, /fetch\('/)
  assert.doesNotMatch(SOURCE, /readRoute\('/)
})

test('l’onglet Usage lit le relevé une fois, et ne monte pas la liste', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    appels.push(String(url))
    return { ok: true, json: async () => USAGE_LOADED }
  }
  try {
    const { tree, effects } = monterUsage()
    assert.equal(findAll(tree, 'MissionsView').length, 0, 'la liste ne se monte pas sous Usage')
    assert.equal(findAll(tree, 'DashboardView').length, 0)

    // L'onglet arme un seul effet : la lecture du relevé, et rien d'autre.
    const avant = effects.length
    const node = findAll(tree, 'UsageTab')[0]
    renderTree(node)
    assert.equal(effects.length - avant, 1)
    effects.at(-1).fn()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(appels, ['missions/api/usage'])

    // La colonne du volet dit d'où vient le chiffre, et qu'il n'ordonne rien.
    assert.match(textOf(tree), /A recommendation is a reading of the counts, not an order/)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le relevé se lit comme un rapport : gestes rangés, verdicts, jamais utilisés', () => {
  const { inner } = monterUsage()
  const texte = textOf(inner)

  // Le total compte les retirés, et la fenêtre part de `startedAt`.
  assert.match(texte, /100 gestures counted/)
  assert.match(texte, /40 days · since/)
  assert.match(texte, /Most used/)
  const top = findAll(inner, 'li').filter((li) => li.props.className === 'missions-usage-top-item')
  assert.deepEqual(top.map((li) => textOf(li.children[1])), ['Usage tab', 'Filter by state', 'Declare branch and base'])

  // Les quatre verdicts se lisent avec le compte qui les a produits.
  assert.match(texte, /Grow/)
  assert.match(texte, /Keep/)
  assert.match(texte, /Improve/)
  assert.match(texte, /Remove/)
  // Le détail retenu s'affiche, les jamais utilisés se comptent, et le geste
  // retiré garde son compte dans une section à part.
  assert.match(texte, /in-review ×4/)
  assert.match(texte, /Never used \(57\)/)
  assert.match(texte, /Retired/)
  assert.match(texte, /old.gesture/)
  assert.match(texte, /Dashboard tab/)
})

test('un relevé absent, vide ou corrompu ne se confondent pas', () => {
  // Aucun fichier : le panneau n'a jamais rien compté ici, donc aucun verdict.
  const vide = monterUsage(null)
  assert.match(textOf(vide.inner), /No tally on this machine yet/)
  assert.match(textOf(vide.inner), /gestures it counts will show up here/)

  // Un fichier lisible mais vide : tout est déclaré, rien n'est utilisé, et la
  // porte n'est pas franchie — donc une recommandation serait un mensonge.
  const zero = monterUsage({ version: 1, startedAt: USAGE_AGO(2), elements: {} })
  assert.match(textOf(zero.inner), /0 gestures counted/)
  assert.match(textOf(zero.inner), /Never used \(60\)/)
  assert.match(textOf(zero.inner), /No verdict yet: the tally needs 7 days and 20 gestures/)

  // Un fichier illisible se dit corrompu, il ne se fait pas passer pour vide.
  const casse = monterUsage({ version: 1, startedAt: null, updatedAt: null, broken: true, elements: {} })
  assert.match(textOf(casse.inner), /could not be read/)
})

test('chaque geste compte une fois, et un relevé qui échoue ne casse aucun clic', async () => {
  const calls = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body), keepalive: init.keepalive })
    return { ok: true, json: async () => USAGE_LOADED }
  }
  try {
    const { api, ctx, registered, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const bouton = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-settings')
    assert.ok(bouton, 'la barre porte l’onglet Settings')

    bouton.props.onClick()
    // Settings ouvre sa section Usage : le geste reste `tab.usage` au registre.
    assert.deepEqual(setters.slice(-2), ['settings', null], 'le clic ouvre Settings')
    assert.deepEqual(calls, [{ url: 'missions/api/usage', method: 'POST', body: { element: 'tab.usage' }, keepalive: true }])
  } finally {
    globalThis.fetch = vraiFetch
  }

  // Le relevé tombe : le geste qu'il comptait se fait quand même.
  globalThis.fetch = () => { throw new Error('offline') }
  try {
    const { api, ctx, registered, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const bouton = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-settings')
    assert.doesNotThrow(() => bouton.props.onClick())
    assert.deepEqual(setters.slice(-2), ['settings', null])
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('la recherche se compte quand on la quitte, pas à chaque frappe', () => {
  const calls = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return { ok: true, json: async () => ({}) }
  }
  try {
    const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'missions' }))
    api.apply(ctx)
    const tree = registered.main({})
    const view = renderTree(findAll(tree, 'MissionsView')[0])
    const input = findAll(view, 'input').find((node) => node.props.type === 'search')

    input.props.onChange({ target: { value: 'm' } })
    input.props.onChange({ target: { value: 'mis' } })
    assert.deepEqual(calls, [], 'aucun POST par frappe')

    // Trois mesures, une par question : le geste, la longueur de la requête et
    // la famille qu'elle a trouvée.
    input.props.onBlur({ target: { value: 'mis' } })
    assert.deepEqual(calls, [
      { url: 'missions/api/usage', body: { element: 'filter.search', detail: 'mis' } },
      { url: 'missions/api/usage', body: { element: 'search.q', detail: '2-3' } },
      { url: 'missions/api/usage', body: { element: 'search.family', detail: 'mission' } },
    ])
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('le montage et le tick de rafraîchissement ne comptent rien', async () => {
  const calls = []
  const vraiFetch = globalThis.fetch
  const vraiSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 0 }
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' })
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { api, ctx, registered, effects } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'missions' }))
    api.apply(ctx)
    registered.main({})
    // Les effets du panneau joués comme React les jouerait au montage.
    for (const effect of effects) effect.fn()
    await new Promise((done) => setTimeout(done, 0))
    // Le montage lit la liste et les trois comptes de pastilles, et ne compte
    // rien. L'onglet Missions lit en plus l'index des checklists de l'arbre :
    // cinq lectures au montage, aucune n'est un geste compté.
    assert.deepEqual(calls.map((call) => call.method), ['GET', 'GET', 'GET', 'GET', 'GET'], 'le montage lit la liste, les trois comptes et l’index, sans compter')
    assert.deepEqual(calls.map((call) => call.url), ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count', 'missions/api/checklist-index'])

    assert.ok(tick, 'le tick de 60 s est armé')
    calls.length = 0
    tick()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(calls.map((call) => call.method), ['GET', 'GET'], 'le tick rafraîchit, sans compter')
  } finally {
    globalThis.fetch = vraiFetch
    globalThis.setInterval = vraiSetInterval
  }
})

test('Usage se place avant Workflows dans les sections de Settings, et ses verdicts ont leurs deux thèmes', () => {
  const start = SOURCE.indexOf('const SETTINGS_VIEWS = [')
  const sections = SOURCE.slice(start, SOURCE.indexOf(']', start))
  assert.ok(sections.indexOf("'usage'") < sections.indexOf("'workflows'"))

  // Chaque verdict a sa règle, dans le thème par défaut comme dans le manga.
  for (const verdict of ['grow', 'keep', 'improve', 'remove', 'none']) {
    assert.ok(regle(`.missions-usage-verdict--${verdict}`).length > 0, `règle absente : ${verdict}`)
  }
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-usage-verdict--grow/)
})

// ---------------------------------------------------------------------------
// Chaque geste se paie un POST, et un seul : le relevé compte des clics, pas
// des intentions. Les tests ci-dessous cliquent chaque gestionnaire rendu et
// lisent la requête qui part vraiment — la lecture statique des `track('…')`
// ne prouve pas qu'un bouton est câblé.
// ---------------------------------------------------------------------------

/** Un `fetch` espion : les GET répondent `{}`, les POST sont relevés. */
function espionUsage() {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    appels.push({
      url: String(url),
      method: init.method ?? 'GET',
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    })
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' }
  }
  return {
    appels,
    postes: () => appels.filter((appel) => appel.url === 'missions/api/usage' && appel.method === 'POST'),
    /** Un clic, un POST — avec le corps exact que le registre attend. */
    geste(element, detail) {
      const postes = this.postes()
      assert.equal(postes.length, 1, `un seul POST pour ${element}, pas ${postes.length}`)
      assert.deepEqual(
        postes[0].body,
        detail === undefined ? { element } : { element, detail },
        `le corps de ${element} nomme le geste et son détail`,
      )
      appels.length = 0
    },
    /** Un clic qui compte plusieurs mesures : la liste exacte, dans l'ordre. */
    gestes(paires) {
      const postes = this.postes()
      assert.deepEqual(postes.map((poste) => poste.body.element), paires.map(([element]) => element))
      paires.forEach(([element, detail], index) => {
        assert.equal(postes[index].body.detail, detail, `le détail de ${element}`)
      })
      appels.length = 0
    },
    /** Un clic que le relevé ne compte pas. */
    aucunGeste(raison) {
      assert.deepEqual(this.postes(), [], raison)
      appels.length = 0
    },
    restore() {
      globalThis.fetch = vraiFetch
    },
  }
}

/** Clique une case du menu d'un `ChecklistFilter`, menu ouvert comme React le ferait. */
function cliquerCaseFiltre(brut, queue, label, index = 0) {
  // Les filtres ne sont pas encore résolus : on rend le
  // composant une fois pour obtenir son `ChecklistFilter`, que l'on rend ensuite
  // menu ouvert, comme le clic du chip l'aurait posé.
  const nom = {
    Priority: 'PriorityFilter',
    Type: 'TypeFilter',
    Epic: 'EpicFilter',
    Repository: 'ProjectFilter',
  }[label]
  const conteneur = findAll(brut, nom)[0]
  assert.ok(conteneur, `le filtre ${label} est monté`)
  const filtre = conteneur.fn({ ...conteneur.props, children: conteneur.children })
  assert.equal(filtre.type, 'ChecklistFilter', `le filtre ${label} passe par le menu à cases`)
  // Le chip pose `open === true` ; le faux React ne relance pas le rendu, le
  // test rejoue donc ce rendu avec l'état que le clic aurait posé.
  queue.push(true)
  const ouvert = renderTree(filtre)
  const cases = findAll(ouvert, 'input').filter((node) => node.props.type === 'checkbox')
  assert.ok(cases.length > index, `le menu ${label} a ses cases`)
  return { ouvert, caisse: cases[index] }
}

test('chaque onglet de la barre compte son geste, sauf celui déjà ouvert', () => {
  const spy = espionUsage()
  try {
    const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const onglets = findAll(tree, 'button').filter((node) => node.props.className === 'missions-tab')
    assert.equal(onglets.length, 6, 'six onglets : dashboard, missions, done, tasks, repositories, settings')

    // L'onglet où l'on est déjà ne compte rien : un geste, pas un état.
    const courant = onglets.find((node) => node.props.id === 'missions-tab-dashboard')
    courant.props.onClick()
    spy.aucunGeste('cliquer l’onglet déjà ouvert ne compte rien')

    for (const onglet of onglets) {
      const id = onglet.props.id.replace('missions-tab-', '')
      if (id === 'dashboard') continue
      onglet.props.onClick()
      // Settings compte la section qu'il ouvre : le registre garde `tab.usage`.
      spy.geste(id === 'settings' ? 'tab.usage' : `tab.${id}`)
    }

    // Depuis un autre onglet, le dashboard se compte aussi.
    const { api: api2, ctx: ctx2, registered: registered2 } = charger(
      undefined,
      [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions'],
      memorySession(),
    )
    api2.apply(ctx2)
    findAll(registered2.main({}), 'button')
      .find((node) => node.props.id === 'missions-tab-dashboard')
      .props.onClick()
    spy.geste('tab.dashboard')
  } finally {
    spy.restore()
  }
})

test('chaque filtre de la barre compte un seul POST, avec son détail', () => {
  const spy = espionUsage()
  try {
    // Les chips Epic et Project ont besoin de valeurs à offrir : chaque mission
    // reçoit l'épic de son groupe, comme la vraie lecture le ferait.
    const missions = DASH_MISSIONS.map((mission) => ({
      ...mission,
      epic: mission.state === 'ready' ? 'Missions v1' : 'Socle',
    }))
    const { api, ctx, registered, queue } = charger(
      undefined,
      [
        EMPTY_BAR,
        dashboardView(missions),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: 'bug' },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const vueNode = findAll(tree, 'MissionsView')[0]
    const view = renderTree(vueNode)
    // Le même rendu, non résolu : les filtres à cases y sont encore des composants,
    // posés dans la colonne par le workbench.
    const vueOut = vueNode.fn({ ...vueNode.props, children: vueNode.children })
    const brut = findAll(vueOut, 'Workbench')[0].props.filters

    // Cocher une deuxième valeur laisse la première cochée : le POST porte la
    // liste entière, pas la dernière case cliquée.
    const type = cliquerCaseFiltre(brut, queue, 'Type', 1)
    type.caisse.props.onChange()
    spy.geste('filter.type', 'bug,story')

    const epic = cliquerCaseFiltre(brut, queue, 'Epic')
    const optionEpic = findAll(epic.ouvert, 'label').find((node) => String(node.props.className) === 'missions-status-option')
    epic.caisse.props.onChange()
    spy.geste('filter.epic', optionEpic.props['data-state'])

    const repository = cliquerCaseFiltre(brut, queue, 'Repository')
    const optionRepository = findAll(repository.ouvert, 'label').find((node) => String(node.props.className) === 'missions-status-option')
    repository.caisse.props.onChange()
    spy.geste('filter.project', optionRepository.props['data-state'])

    // L'onglet Missions filtre par état par sa bande : un segment par état,
    // jamais une somme — le clic envoie la liste ordonnée.
    const bande = findAll(view, 'div').find((node) => node.props.className === 'missions-band')
    assert.ok(bande, 'la bande d’états est rendue')
    const segment = findAll(bande, 'button').find((node) => node.props['data-state'] === 'in-progress')
    segment.props.onClick()
    spy.geste('filter.state', 'in-progress')

    const priorite = cliquerCaseFiltre(brut, queue, 'Priority')
    const optionPriorite = findAll(priorite.ouvert, 'label').find((node) => String(node.props.className) === 'missions-status-option')
    priorite.caisse.props.onChange()
    spy.geste('filter.priority', optionPriorite.props['data-state'])

    const interrupteur = findAll(view, 'button').find((node) => node.props.role === 'switch')
    assert.ok(interrupteur, 'l’interrupteur « Missing » est rendu')
    interrupteur.props.onClick()
    spy.geste('filter.missing', 'any')

    // La barre a des filtres actifs : le bouton de nettoyage est là, et son
    // détail dit l'onglet.
    const nettoyer = findAll(view, 'button').find((node) => node.props.className === 'missions-clear')
    assert.ok(nettoyer, 'le bouton de nettoyage est rendu avec un filtre actif')
    nettoyer.props.onClick()
    spy.geste('filter.clear', 'open')
  } finally {
    spy.restore()
  }
})

test('thème, recherche, rafraîchissement, reprise et ouverture de mission comptent leur geste', async () => {
  const spy = espionUsage()
  try {
    const { api, ctx, registered } = charger(
      undefined,
      [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions'],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const view = renderTree(findAll(tree, 'MissionsView')[0])

    const themeSelect = findAll(tree, 'ThemeSelect')[0]
    assert.ok(themeSelect, 'le sélecteur de thème est monté')
    const theme = findAll(renderTree(themeSelect), 'select').find((node) => node.props['aria-label'] === 'Theme')
    assert.ok(theme, 'le sélecteur de thème est rendu')
    theme.props.onChange({ target: { value: 'manga' } })
    spy.geste('action.theme', 'manga')

    const recherche = findAll(view, 'input').find((node) => node.props.type === 'search')
    recherche.props.onChange({ target: { value: 'mi' } })
    spy.aucunGeste('aucun POST par frappe')
    // La requête se mesure en trois questions : le geste, sa longueur, la
    // famille trouvée.
    recherche.props.onBlur({ target: { value: 'mis' } })
    spy.gestes([['filter.search', 'mis'], ['search.q', '2-3'], ['search.family', 'mission']])

    const rafraichir = findAll(view, 'button').find((node) => node.props['aria-label'] === 'Refresh')
    assert.ok(rafraichir, 'le bouton de rafraîchissement est rendu')
    await rafraichir.props.onClick()
    spy.geste('list.refresh', 'open')

    const ligne = findAll(view, 'div').find((node) => node.props.className === 'missions-tree-row')
    assert.ok(ligne, 'les lignes de l’arbre sont rendues')
    ligne.props.onClick()
    // Un clic ouvre : le surlignage suit la ligne, la fiche monte.
    spy.gestes([['preview.kind', 'mission'], ['mission.open', 'row']])
  } finally {
    spy.restore()
  }
})

test('une liste en échec offre une reprise qui compte le geste, dans les deux onglets', async () => {
  const spy = espionUsage()
  const echec = (missions = []) => ({ loading: false, missions, errors: [{ project: 'missions', message: 'boom' }], workspaceId: 'w', workspaceRoot: '/w' })
  try {
    for (const onglet of ['missions', 'done']) {
      const etats = onglet === 'missions'
        ? [EMPTY_BAR, echec(DASH_MISSIONS), 'missions']
        : [
            EMPTY_BAR, dashboardView(DASH_MISSIONS), 'done', '', { ...EMPTY_BAR.filters }, null, 'default', null,
            EMPTY_BAR, echec([]), '',
          ]
      const { api, ctx, registered } = charger(undefined, etats, memorySession())
      api.apply(ctx)
      const tree = registered.main({})
      // Le bandeau vit dans le panneau, au-dessus de la vue : il porte la
      // reprise des deux lectures, la liste comme le journal.
      const reprise = findAll(tree, 'button').find((node) => node.props.className === 'missions-retry')
      assert.ok(reprise, `le bandeau de reprise est rendu pour ${onglet}`)
      await reprise.props.onClick()
      spy.geste('list.retry', onglet === 'done' ? 'done' : 'open')
    }
  } finally {
    spy.restore()
  }
})

test('sans `fetch`, le panneau ne compte rien et le geste passe quand même', () => {
  const vraiFetch = globalThis.fetch
  // Le vrai navigateur peut ne pas exposer `fetch` : le compteur doit se taire,
  // pas casser le panneau.
  delete globalThis.fetch
  try {
    const { api, ctx, registered, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const onglet = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-settings')
    assert.ok(onglet, 'la barre porte l’onglet Settings')
    assert.doesNotThrow(() => onglet.props.onClick(), 'un clic sans `fetch` ne lève pas')
    assert.deepEqual(setters.slice(-2), ['settings', null], 'le clic ouvre quand même sa section')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

/** Le volet avec ses dix-huit états, préremplis si le test en a besoin. */
function monterVoletAvec(mission, etatsVolet = []) {
  const view = { loading: false, missions: [mission], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const vide = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
  const panneau = [
    EMPTY_BAR, view, 'missions', '', { ...EMPTY_BAR.filters }, mission,
    'default', null, EMPTY_BAR, vide, '', { ...EMPTY_BAR.filters, state: ['done'] }, null,
    // La section de Settings, restaurée avec l'onglet : le volet vient après.
    'usage',
    // Le résumé du Dashboard, avant le volet comme dans le panneau.
    { loading: true, data: null, error: null },
    // L'index des checklists de l'arbre, avant le volet comme dans le panneau.
    null,
    // Le tiroir de création, fermé : la vue de l'arbre puis le volet viennent après.
    false,
    // La couche d'infobulle, éteinte au repos, puis la pastille de Tasks.
    null,
    null,
  ]
  // La vue de l'arbre consomme son état (le curseur) avant le volet.
  const { api, ctx, registered, setters, queue } = charger(undefined, [...panneau, null, ...etatsVolet], memorySession())
  api.apply(ctx)
  const rendu = registered.main({})
  const vue = findAll(rendu, 'MissionsView')[0]
  assert.ok(vue, 'la vue Missions est montée')
  const vueOut = vue.fn({ ...vue.props, children: vue.children.length === 1 ? vue.children[0] : vue.children })
  assert.ok(findAll(vueOut, 'Workbench')[0], 'la vue Missions monte son workbench')
  // Le volet est monté par le panneau, à côté de la vue : il consomme ses
  // états après elle, pas dans son arbre.
  const noeud = findAll(rendu, 'MissionDrawer')[0]
  assert.ok(noeud, 'le volet est monté')
  return { inner: renderTree(noeud), setters, queue }
}

test('chaque onglet du volet, la priorité, l’estimation et le tracker comptent un seul POST', () => {
  const spy = espionUsage()
  try {
    const { inner } = monterVoletAvec({ ...MISSION, url: 'https://github.com/daedalforge/missions/issues/42' })

    for (const onglet of findAll(inner, 'button').filter((node) => node.props.className === 'missions-drawer-tab')) {
      const libelle = textOf(onglet).trim()
      onglet.props.onClick()
      spy.geste(`mission.tab.${libelle.toLowerCase()}`)
    }

    const priorite = findAll(inner, 'select').find((node) => node.props.className === 'missions-priority-select')
    assert.ok(priorite, 'le sélecteur de priorité est rendu')
    priorite.props.onChange({ target: { value: 'urgent' } })
    spy.geste('mission.priority', 'urgent')

    const estimation = findAll(inner, 'select').find((node) => node.props.className === 'missions-points-select')
    assert.ok(estimation, 'le sélecteur de points est rendu')
    estimation.props.onChange({ target: { value: '5' } })
    spy.geste('mission.points', '5')

    const tracker = findAll(inner, 'a').find((node) => node.props['aria-label'] === 'Open on the tracker')
    assert.ok(tracker, 'le lien du tracker est rendu')
    tracker.props.onClick()
    spy.geste('mission.open-tracker')
  } finally {
    spy.restore()
  }
})

test('blocage, déclaration, session, remontées et revue à l’aveugle comptent un seul POST', async () => {
  const spy = espionUsage()
  try {
    // Le blocage demande la raison : on la donne, le formulaire armé comme le
    // second clic du menu l'aurait laissé.
    const arme = monterVoletAvec(MISSION, [
      null, MISSION.branch, MISSION.base, false, null, null, null, 'details', false, true, 'Le serveur de test est tombé',
    ])
    const bloquer = findAll(arme.inner, 'button').find((node) => node.props.className === 'missions-blocked-apply')
    assert.ok(bloquer, 'le bouton « Bloquer » est rendu dès que le formulaire est armé')
    await bloquer.props.onClick()
    spy.geste('mission.block', 'block')

    // Déclarer une branche : la mission n'en a pas encore, le formulaire est donc sale.
    const neuve = monterVoletAvec({ ...MISSION, branch: null, base: null })
    const enregistrer = findAll(neuve.inner, 'button').find((node) => node.props.className === 'missions-declare-save')
    assert.ok(enregistrer, 'le bouton de déclaration est rendu')
    assert.equal(enregistrer.props.disabled, false, 'une mission sans branche rend le formulaire sale')
    await enregistrer.props.onClick()
    spy.geste('mission.declare')

    // En revue, les trois gestes : la validation des collègues, les remontées
    // et la relecture à l'aveugle.
    const revue = monterVoletAvec({ ...MISSION, state: 'in-review' })
    const validation = boutonValidation(revue.inner)
    const remontees = boutonGeste(revue.inner, 'Check the PR feedback')
    const aveugle = boutonGeste(revue.inner, 'Blind review')
    assert.ok(validation, 'la validation est rendue en revue')
    assert.ok(remontees, 'la session des remontées est rendue')
    assert.ok(aveugle, 'la revue à l’aveugle est rendue en revue')
    await validation.props.onClick().catch(() => {})
    spy.geste('mission.session')
    await remontees.props.onClick().catch(() => {})
    spy.geste('mission.feedback-session')
    await aveugle.props.onClick().catch(() => {})
    spy.geste('mission.blind-review')

    // La validation de la mission est offerte sur une mission GitHub ouverte,
    // dans n'importe quel état : elle compte son propre geste.
    const aValider = monterVoletAvec({ ...MISSION, state: 'ready' })
    const valider = boutonValidationMission(aValider.inner)
    assert.ok(valider, 'la validation est rendue hors revue')
    await valider.props.onClick().catch(() => {})
    spy.geste('mission.validation-session')
  } finally {
    spy.restore()
  }
})

test('la clôture locale ne compte qu’au second clic', async () => {
  const spy = espionUsage()
  try {
    const { inner } = monterVoletAvec({ ...MISSION, state: 'ready-for-prod' })
    const fermer = findAll(inner, 'button').find((node) => /close the local checkout/i.test(nomDuGeste(node)))
    assert.ok(fermer, 'le bouton de clôture est rendu en ready-for-prod')
    await fermer.props.onClick()
    spy.aucunGeste('le premier clic arme seulement, il ne compte pas')
    await fermer.props.onClick()
    spy.geste('mission.close-checkout')
  } finally {
    spy.restore()
  }
})

test('ouvrir un dépôt et ses onglets, sa branche, sa page suivante comptent un seul POST', async () => {
  const spy = espionUsage()
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  try {
    // La ligne de dépôt est un bouton : le clic ouvre le volet et compte le dépôt.
    const lignes = montrerRepositories(scanReady(REPO_SCAN)).inner
    const ligne = findAll(lignes, 'button').find((node) => node.props['data-repository'] !== undefined)
    assert.ok(ligne, 'la ligne de dépôt est cliquable')
    ligne.props.onClick()
    spy.geste('repository.open', ligne.props['data-repository'])

    // Les trois onglets du volet du dépôt.
    const onglets = volet([
      ...repositoriesStates(scanReady(detail), repository),
      'details', null, null,
    ]).inner
    for (const onglet of findAll(onglets, 'button').filter((node) => node.props.className === 'missions-repo-tab')) {
      onglet.props.onClick()
      spy.geste(`repository.tab.${textOf(onglet).trim().toLowerCase()}`)
    }

    // La page de commits : changer de branche compte, et « Show more » aussi.
    const history = {
      loading: false,
      // `more` est l'état « page en cours » : au repos il est faux, et c'est
      // `data.hasMore` qui dit qu'il reste des commits.
      more: false,
      data: { branch: 'main', branches: ['main', 'feat/x'], commits: [{ sha: 'abc1234', date: REPO_NOW, subject: 'main' }], hasMore: true },
      error: null,
    }
    const lecture = volet([
      ...repositoriesStates(scanReady(detail), repository),
      'history', history, null,
    ]).inner
    const branche = findAll(lecture, 'select').find((node) => node.props['aria-label'] === 'Branch')
    assert.ok(branche, 'le sélecteur de branche est rendu')
    branche.props.onChange({ target: { value: 'main' } })
    spy.geste('repository.branch', 'main')

    const plus = findAll(lecture, 'button').find((node) => textOf(node).trim() === 'Show more')
    assert.ok(plus, 'le bouton de page suivante est rendu')
    plus.props.onClick()
    spy.geste('repository.more')
  } finally {
    spy.restore()
  }
})

test('chaque geste du graphe de workflows compte un seul POST', async () => {
  const spy = espionUsage()
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  try {
    const monterGraphe = (chosen = null, arc = null) => {
      const { api, ctx, registered, queue } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'workflows' }))
      api.apply(ctx)
      const vue = findAll(registered.main({}), 'WorkflowsView')[0]
      assert.ok(vue, 'l’onglet Workflows est monté')
      const etats = workflowStates(review, chosen)
      if (arc) etats[6] = arc
      queue.push(...etats)
      return renderTree(vue)
    }
    const bouton = (graph, texte, classe) => {
      const noeud = findAll(graph, 'button').find((node) => (classe ? node.props.className === classe : textOf(node).trim() === texte))
      assert.ok(noeud, `le bouton ${texte ?? classe} est rendu`)
      return noeud
    }

    const graph = monterGraphe()
    const carte = findAll(graph, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
    assert.ok(carte, 'la carte du workflow est rendue')
    carte.props.onClick()
    spy.geste('workflow.step', 'review')

    bouton(graph, 'Recharger').props.onClick()
    spy.geste('workflow.reload')

    bouton(graph, 'Enregistrer').props.onClick()
    spy.geste('workflow.save')

    // Sans geste choisi, la carte propose l'ajout ; avec, elle propose le retrait.
    bouton(graph, 'Ajouter un geste').props.onClick()
    spy.geste('workflow.gesture.add')

    const choisi = monterGraphe('decider')
    bouton(choisi, 'Supprimer le geste').props.onClick()
    spy.geste('workflow.gesture.remove')

    // Un couple libre : l'arc s'ajoute. Le même couple : il se met à jour.
    const pris = new Set((review.edges ?? []).map((edge) => `${edge.from}→${edge.to}`))
    let libre = null
    for (const depart of review.nodes) {
      for (const arrivee of review.nodes) {
        if (depart.id !== arrivee.id && !pris.has(`${depart.id}→${arrivee.id}`)) { libre = { from: depart.id, to: arrivee.id }; break }
      }
      if (libre) break
    }
    assert.ok(libre, 'le modèle de revue a un couple libre pour un nouvel arc')
    bouton(monterGraphe(null, { ...libre, when: '' }), 'Ajouter l’arc').props.onClick()
    spy.geste('workflow.arc.add')

    const existant = review.edges[0]
    const miseAJour = monterGraphe(null, { from: existant.from, to: existant.to, when: 'encore' })
    bouton(miseAJour, 'Mettre à jour l’arc').props.onClick()
    spy.geste('workflow.arc.update')

    bouton(miseAJour, null, 'wf-arc-del').props.onClick({ stopPropagation() {} })
    spy.geste('workflow.arc.remove')
  } finally {
    spy.restore()
  }
})

test('le dashboard compte l’ouverture d’une ligne et le « View all » de ses cartes', () => {
  const spy = espionUsage()
  try {
    // Onze bugs : de quoi dépasser les dix lignes de la carte et faire
    // apparaître son lien « View all ».
    const bugs = Array.from({ length: 11 }, (_, index) => ({
      ...MISSION,
      key: `MIS-9${index}`,
      type: 'bug',
      state: 'in-review',
      priority: 'urgent',
      updatedAt: MISSION.updated,
    }))
    const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, dashboardView(bugs)], memorySession())
    api.apply(ctx)
    const dash = renderTree(findAll(registered.main({}), 'DashboardView')[0])

    const toutVoir = findAll(dash, 'button').find((node) => node.props.className === 'missions-dash-link')
    assert.ok(toutVoir, 'le lien « View all » est rendu au-delà de dix lignes')
    toutVoir.props.onClick()
    spy.geste('dashboard.view-all', 'type,state')

    const ligne = findAll(dash, 'button').find((node) => node.props.className === 'missions-row')
    assert.ok(ligne, 'une ligne de mission est rendue')
    ligne.props.onClick()
    spy.geste('mission.open', 'row')
  } finally {
    spy.restore()
  }
})

function monterVoletArchive(mission = { ...MISSION, state: 'done', updatedAt: MISSION.updated }) {
  return monterVolet(mission)
}

function boutonArchive(tree) {
  return findAll(tree, 'button').find((node) => nomDuGeste(node) === 'Archive') ?? null
}

test('le volet ne propose l’archive qu’en done', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'blocked', null]) {
    const { tree } = monterVoletArchive({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(boutonArchive(tree), null, `aucun bouton d’archive pour ${state}`)
  }

  const { tree } = monterVoletArchive()
  const bouton = boutonArchive(tree)
  assert.ok(bouton, 'le bouton doit être rendu en done')
  assert.equal(bouton.props.className, 'missions-action missions-action--icon')
  assert.equal(bouton.props.disabled, false)
  // Le nom porte le geste ; la conséquence (le dossier part dans les archives)
  // se dit dans la note au premier clic, pas dans une infobulle.
  assert.equal(infobulleDe(tree, bouton), 'Archive')
  assert.equal(bouton.props['aria-label'], 'Archive')
  assert.equal(textOf(bouton), '')
  const dessins = findAll(bouton, 'svg')
  assert.equal(dessins.length, 1, 'une seule icône')
  assert.equal(dessins[0].props['aria-hidden'], 'true')

  // Il précède la session, qui reste le geste primaire en dernier.
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  const boutons = gestesDeLaRangee(actions)
  const iArchive = boutons.findIndex((node) => nomDuGeste(node) === 'Archive')
  const iSession = boutons.findIndex((node) => /^Start a session/.test(nomDuGeste(node)))
  assert.ok(iArchive >= 0 && iSession > iArchive)

  // Le câblage du bundle, en plus du rendu.
  assert.match(SOURCE, /const ARCHIVE_URL = 'missions\/api\/archive'/)
  // Armé, le bouton se remplit et sa coche remplace la boîte : l'état se lit
  // dans le dessin, comme pour la clôture locale.
  assert.match(SOURCE, /missions-action missions-action--icon missions-action--armed/)
  assert.match(SOURCE, /'aria-label': archiving \? 'Archiving…' : armedArchive \? 'Confirm — archive the mission' : 'Archive',/)
  assert.match(SOURCE, /h\(ActionIcon, \{ name: armedArchive && !archiving \? 'confirm' : 'archive' \}\)/)
  assert.match(SOURCE, /mission\.state === 'done'/)
  assert.match(SOURCE, /body: JSON\.stringify\(\{ key: mission\.key, project: mission\.project \?\? null \}\)/)
  assert.match(SOURCE, /onArchived: applyArchive/)
  assert.match(SOURCE, /const applyArchive = \(archived\) => \{/)
})

test('en done, la note du volet nomme l’archive au lieu du blocage de session', () => {
  const { tree } = monterVoletArchive()
  const texte = textOf(tree)
  // La phrase du ticket #174 ne doit plus être la réponse du volet : elle parlait
  // de session et se lisait comme un refus du clic d'archive.
  assert.doesNotMatch(texte, /Session blocked: mission is done/)
  assert.match(texte, /This mission is done: no session\. Archive moves the folder to missions\/archives\./)

  // La session reste désarmée et décrite par la note, via son identifiant.
  const session = findAll(tree, 'button').find((node) => /^Start a session/.test(nomDuGeste(node)))
  assert.equal(session.props.disabled, true)
  assert.equal(session.props['aria-describedby'], 'missions-session-blocked')
  const note = findAll(tree, 'p').find((node) => node.props.id === 'missions-session-blocked')
  assert.ok(note, 'la note garde son identifiant pour l’infobulle')
  assert.equal(note.props.className, 'missions-drawer-note', 'une indication, pas une alerte')

  // Les autres blocages gardent leur phrase et leur couleur d'alerte.
  const { tree: bloque } = monterVolet({ ...MISSION, state: 'in-progress', branch: null, updatedAt: MISSION.updated })
  assert.match(textOf(bloque), /Session blocked: branch is not declared/)
  const alerte = findAll(bloque, 'p').find((node) => node.props.id === 'missions-session-blocked')
  assert.equal(alerte.props.className, 'missions-drawer-note missions-drawer-note--blocked')
})

test('le premier clic arme l’archive, le second envoie la clé et ferme le volet', async () => {
  const calls = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return {
      ok: true,
      status: 200,
      json: async () => ({ archived: 'missions/archives/MIS-42', folder: 'MIS-42', project: 'missions' }),
    }
  }
  try {
    const archived = []
    const { tree: overridden, setters } = monterVolet({ ...MISSION, state: 'done', updatedAt: MISSION.updated }, {
      onArchived: (entry) => { archived.push(entry) },
    })
    const bouton = boutonArchive(overridden)
    assert.ok(bouton)

    await bouton.props.onClick()
    assert.deepEqual(calls, [], 'le premier clic n’écrit rien')
    const armeNote = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
    assert.equal(armeNote.error, false)
    assert.match(armeNote.text, /missions\/archives\/. Click again to confirm/)

    await bouton.props.onClick()
    // Le geste se compte au clic qui confirme, avant la demande d'archive : sans
    // cette trace, un clic d'archive ne laissait aucune preuve (MIS-174).
    assert.deepEqual(calls, [
      { url: 'missions/api/usage', method: 'POST', body: { element: 'mission.archive' } },
      { url: 'missions/api/archive', method: 'POST', body: { key: 'MIS-42', project: 'missions' } },
    ])
    const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
    assert.equal(note.error, false)
    assert.match(note.text, /Archived to missions\/archives\/MIS-42/)
    assert.deepEqual(archived, [{ key: 'MIS-42', folder: 'MIS-42' }])
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un refus d’archive se dit avec sa cause, et le bouton se réarme', async () => {
  const calls = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return { ok: false, status: 409, json: async () => ({ error: 'missions/archives/MIS-42 already exists' }) }
  }
  try {
    const { tree, setters } = monterVoletArchive()
    const bouton = boutonArchive(tree)

    await bouton.props.onClick()
    await bouton.props.onClick()

    assert.equal(calls.filter((url) => url === 'missions/api/archive').length, 1)
    const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
    assert.equal(note.error, true)
    assert.match(note.text, /Archive refused: missions\/archives\/MIS-42 already exists/)

    // Le refus ne touche pas la liste : aucun updater reçu ne perd la mission.
    const kept = setters.reduce(
      (state, next) => (typeof next === 'function' ? next(state) : state),
      { missions: [{ key: 'MIS-42' }, { key: 'MIS-43' }] },
    )
    assert.deepEqual(kept.missions.map((mission) => mission.key), ['MIS-42', 'MIS-43'], 'la ligne reste dans la vue')

    // Un refus réarme le geste : le clic suivant redemande confirmation.
    await bouton.props.onClick()
    assert.equal(calls.filter((url) => url === 'missions/api/archive').length, 1, 'le clic après refus réarme sans écrire')
    const rearme = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
    assert.match(rearme.text, /Click again to confirm/)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('archiver retire la ligne de Done et referme le volet', async () => {
  const calls = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return {
      ok: true,
      status: 200,
      json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }),
    }
  }
  try {
    const mission = { ...MISSION, state: 'done', updatedAt: MISSION.updated }
    const { drawer, setters } = monterVolet(mission)
    assert.equal(typeof drawer.props.onArchived, 'function')

    drawer.props.onArchived({ key: 'MIS-42', folder: 'MIS-42' })

    // Le volet est refermé.
    assert.ok(setters.includes(null), 'le volet doit se refermer')
    // La ligne quittée les deux copies de la liste, sans attendre le serveur.
    const filtered = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [{ key: 'MIS-42' }, { key: 'MIS-1' }] }))
    assert.ok(filtered.every((next) => next.missions.length === 1 && next.missions[0].key === 'MIS-1'))
    // La pastille perd la mission archivée tout de suite, elle aussi.
    const pastille = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [{ key: 'MIS-42' }, { key: 'MIS-1' }], count: 3 }))
      .find((next) => next.count === 2)
    assert.ok(pastille, 'la pastille décroît sans attendre la relecture')
    assert.deepEqual(calls, ['missions/api/list?done=1&refresh=1'])
  } finally {
    globalThis.fetch = vraiFetch
  }
})

const WORKFLOW_STATES = ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done']

/** Une entrée de la liste, telle que la route la rend. */
function workflowEntry(over = {}) {
  return {
    workflow: 'cadrage',
    kind: 'etape',
    title: 'Cadrage',
    document: 'workflows/cadrage.md',
    summary: 'Comprendre le ticket.',
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [
      { id: 'lire', label: 'Lire le ticket', section: "Ce qu'on fait", writer: 'session' },
      { id: 'ecrire', label: 'Écrire la fiche', section: "Ce qu'on fait", writer: 'session' },
    ],
    edges: [
      { from: 'to-refine', to: 'lire' },
      { from: 'lire', to: 'ecrire' },
      { from: 'ecrire', to: 'ready' },
    ],
    counts: { nodes: 2, edges: 3 },
    headings: ["Ce qu'on fait"],
    errors: [],
    orphanSections: [],
    file: 'workflows/model/cadrage.yml',
    text: 'workflow: cadrage',
    ...over,
  }
}

/** Le flow de découpe, tel que le serveur le rend au panneau. */
function actionFlowEntry(over = {}) {
  return {
    kind: 'action-flow',
    flow: 'decoupage',
    title: 'Découper une PR trop grosse',
    description: 'Transformer une PR trop grosse en plusieurs PR empilées.',
    workflow: 'review',
    action: 'decouper',
    section: 'Quand la PR est trop grosse',
    writer: 'session',
    entry: ['la PR est trop grosse pour une revue sérieuse', 'la mission tient en une paire'],
    steps: [
      'Retrouver la PR',
      'Lire les commits',
      'Proposer les bornes',
      'Créer les branches',
      'Pousser et ouvrir les PR',
      'Retargéter la PR',
      'Écrire branches:',
      'Consigner au journal',
    ],
    gate: 'le demandeur a confirmé le découpage',
    forbidden: ['merger une PR', 'fermer une PR ou le ticket', 'poser un libellé', 'approuver une PR', 'écrire sur main', 'force-push', 'créer un commit nouveau'],
    proof: 'la liste branches écrite par la route',
    counts: { entry: 2, steps: 8, forbidden: 7 },
    local: false,
    file: 'workflows/model/actions/decoupage.yml',
    errors: [],
    ...over,
  }
}

/** Le workflow des statuts, l'autre genre de modèle. */
function statutsEntry() {
  return {
    workflow: 'statuts',
    kind: 'statuts',
    title: 'Statuts des missions',
    document: 'workflows/statuts.md',
    summary: 'Les six états canoniques et les huit transitions qui les relient.',
    entry: 'to-refine',
    exit: ['done'],
    nodes: [
      { id: 'to-refine', label: 'À cadrer', description: 'Rien n’est décidé.', tracker: 'statut natif Backlog' },
      { id: 'ready', label: 'Prête', description: 'Le cadrage est validé.', tracker: 'statut natif Todo' },
      { id: 'in-progress', label: 'En cours', description: 'La branche est poussée.', tracker: 'statut natif In progress' },
      { id: 'in-review', label: 'En revue', description: 'La PR est ouverte.', tracker: 'statut natif In review' },
      { id: 'ready-for-prod', label: 'Prête à partir', description: 'La PR est approuvée.', tracker: 'label ready-for-prod' },
      { id: 'done', label: 'Terminée', description: 'Merge fait.', tracker: 'statut natif Done ou issue fermée' },
    ],
    edges: [
      { from: 'to-refine', to: 'ready', when: 'cadrage validé', writer: 'session' },
      { from: 'ready', to: 'in-progress', when: 'branche poussée', writer: 'session' },
      { from: 'in-progress', to: 'in-review', when: 'PR ouverte et complète', writer: 'session' },
      { from: 'in-progress', to: 'to-refine', when: 'cadrage faux', writer: 'demandeur' },
      { from: 'in-review', to: 'ready-for-prod', when: 'revue approuvée', writer: 'session' },
      { from: 'in-review', to: 'in-progress', when: 'changements demandés', writer: 'demandeur' },
      { from: 'in-review', to: 'to-refine', when: 'diff hors périmètre', writer: 'demandeur' },
      { from: 'ready-for-prod', to: 'done', when: 'merge et ticket fermé', writer: 'demandeur' },
    ],
    counts: { nodes: 6, edges: 8 },
    headings: [],
    errors: [],
    orphanSections: [],
    file: 'workflows/model/statuts.yml',
    text: 'workflow: statuts',
  }
}

/** Le panneau monté sur Workflows, avec la liste et l'entrée voulues. */
function montrerWorkflows(workflows, options = {}) {
  const actionFlows = options.actionFlows ?? []
  const activeFlow = actionFlows.find((flow) => `action-flow:${flow.flow}` === options.step) ?? null
  const active = activeFlow ?? workflows.find((workflow) => workflow.workflow === options.step) ?? workflows[0]
  const activeKey = activeFlow ? `action-flow:${activeFlow.flow}` : active.workflow
  const activeModel = activeFlow ? actionFlowModelOf(activeFlow) : modelOf(active)
  const { api, ctx, registered, queue, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'workflows' }))
  api.apply(ctx)
  const vue = findAll(registered.main({}), 'WorkflowsView')[0]
  assert.ok(vue, 'l’onglet Workflows est monté')
  const model = options.draft ?? activeModel
  queue.push(...WORKFLOW_HOOKS.map((name) => {
    if (name in options) return options[name]
    if (name === 'view') return { loading: false, error: null, workflows, actionFlows, writers: ['demandeur', 'session', 'outil'], states: WORKFLOW_STATES }
    if (name === 'step') return options.step ?? activeKey
    if (name === 'draft') return model
    if (name === 'baseline') return activeModel
    if (name === 'exitText') return (model.exit ?? []).join(', ')
    if (name === 'tab') return options.tab ?? 'graphe'
    if (name === 'form') return { title: '', description: '', kind: 'etape' }
    if (name === 'arc') return { from: '', to: '', when: '' }
    if (name === 'status' || name === 'chosen' || name === 'selectedArc') return null
    return false
  }))
  return { rendered: renderTree(vue), setters, queue }
}

test('la liste des workflows montre genre, résumé, compteurs et entrée → sorties', () => {
  const { rendered, setters } = montrerWorkflows([workflowEntry(), statutsEntry()])

  const cartes = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(cartes.length, 2)
  assert.deepEqual(cartes.map((carte) => carte.props['data-workflow']), ['cadrage', 'statuts'])
  assert.equal(cartes[0].props['data-kind'], 'etape')
  assert.equal(cartes[1].props['data-kind'], 'statuts')
  assert.match(textOf(cartes[0]), /Cadrage/)
  assert.match(textOf(cartes[0]), /étapes/)
  assert.match(textOf(cartes[0]), /Comprendre le ticket/)
  assert.match(textOf(cartes[0]), /2 gestes · 3 arcs/)
  assert.match(textOf(cartes[1]), /6 états · 8 événements/)
  assert.match(textOf(cartes[1]), /to-refine/)
  assert.match(textOf(cartes[1]), /done/)

  cartes[1].props.onClick()
  assert.equal(setters.at(-1), 'statuts', 'le clic choisit le workflow')
})

test('le workflow des statuts dessine six états, huit événements et sa légende', () => {
  const { rendered } = montrerWorkflows([workflowEntry(), statutsEntry()], { step: 'statuts' })

  const nodes = findAll(rendered, 'g').filter((node) => node.props['data-node'])
  assert.deepEqual(nodes.map((node) => node.props['data-node']), WORKFLOW_STATES)
  assert.ok(nodes.every((node) => node.props['data-kind'] === 'etat'), 'les points sont des états')
  const links = findAll(rendered, 'g').filter((node) => node.props.className === 'wf-link-group')
  assert.equal(links.length, 8, 'les huit transitions sont des arcs')
  assert.match(textOf(rendered), /arc retour/, 'la légende dit le retour')
  assert.match(textOf(rendered), /initial/)
  assert.match(textOf(rendered), /terminal/)

  const table = findAll(rendered, 'table').find((node) => node.props.className === 'wf-map-table')
  assert.ok(table, 'le mapping tracker est là')
  assert.equal(findAll(table, 'tr').length, 7, 'un en-tête et six états')
  assert.match(textOf(table), /statut natif Done ou issue fermée/)
})

test('un état de statuts se modifie par son libellé et sa description, le reste est en lecture seule', () => {
  const { rendered, setters } = montrerWorkflows([statutsEntry()], { step: 'statuts', chosen: 'in-review' })

  const titres = findAll(rendered, 'div').filter((node) => node.props.className === 'wf-card-title')
  assert.equal(textOf(titres[0]), 'État')
  const champs = findAll(rendered, 'input')
  const libelle = champs.find((input) => input.props.value === 'En revue')
  assert.ok(libelle, 'le libellé de l’état est un champ')
  libelle.props.onChange({ target: { value: 'En relecture' } })
  const miseAJour = setters.at(-2)
  const draft = typeof miseAJour === 'function' ? miseAJour(modelOf(statutsEntry())) : miseAJour
  assert.equal(draft.nodes.find((node) => node.id === 'in-review').label, 'En relecture')
  const description = findAll(rendered, 'textarea').find((node) => node.props.value === 'La PR est ouverte.')
  assert.ok(description, 'la description est un champ')
  assert.match(textOf(rendered), /Identifiant/)
  assert.match(textOf(rendered), /Rôle/)
  assert.match(textOf(rendered), /Tracker/)
  assert.match(textOf(rendered), /lecture seule/)
  const carteEtat = findAll(rendered, 'div').find((node) => node.props.className === 'wf-card' && textOf(node).includes('Identifiant'))
  assert.equal(findAll(carteEtat, 'select').length, 0, 'id, rôle et tracker ne sont pas des selects')
})

test('un événement montre départ et arrivée en lecture seule et s’édite par ses quatre champs', () => {
  const { rendered, setters } = montrerWorkflows([statutsEntry()], {
    step: 'statuts',
    selectedArc: { from: 'in-review', to: 'in-progress' },
  })

  const titres = findAll(rendered, 'div').filter((node) => node.props.className === 'wf-card-title')
  assert.equal(textOf(titres[0]), 'Événement')
  assert.match(textOf(rendered), /Dein-review/)
  assert.match(textOf(rendered), /Versin-progress/)
  assert.match(textOf(rendered), /changements demandés/)
  const quand = findAll(rendered, 'input').find((input) => input.props.value === 'changements demandés')
  quand.props.onChange({ target: { value: 'la revue demande un correctif' } })
  const miseAJour = setters.at(-2)
  const draft = typeof miseAJour === 'function' ? miseAJour(modelOf(statutsEntry())) : miseAJour
  assert.equal(draft.edges.find((edge) => edge.from === 'in-review' && edge.to === 'in-progress').when, 'la revue demande un correctif')
  const ecrivain = findAll(rendered, 'select').find((select) => select.props.value === 'demandeur')
  assert.ok(ecrivain, 'l’écrivain de l’arc est un select')
  assert.match(textOf(rendered), /lecture seule/)
})

test('Enregistrer envoie le brouillon entier à la route du modèle', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    appels.push({ url: String(url), options })
    return { ok: true, json: async () => ({ workflow: 'statuts', file: 'workflows/model/statuts.yml', entry: statutsEntry() }) }
  }
  try {
    const { rendered } = montrerWorkflows([statutsEntry()], { step: 'statuts' })
    findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Enregistrer').props.onClick()
    await new Promise((done) => setTimeout(done, 0))
    const envois = appels.filter((appel) => String(appel.url).includes('workflows/model'))
    assert.equal(envois.length, 1)
    assert.equal(envois[0].url, 'missions/api/workflows/model')
    const body = JSON.parse(envois[0].options.body)
    assert.equal(body.workflow, 'statuts')
    assert.equal(body.model.kind, 'statuts')
    assert.equal(body.model.nodes.length, 6)
    assert.equal(body.model.edges.length, 8)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('Annuler rend le brouillon au fichier lu, sans rien poster', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { appels.push(args); return { ok: true, json: async () => ({}) } }
  try {
    const { rendered, setters } = montrerWorkflows([statutsEntry()], { step: 'statuts', chosen: 'done' })
    const annuler = findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Annuler')
    assert.ok(annuler, 'Annuler est rendu')
    annuler.props.onClick()
    const draft = setters.findLast((value) => value && typeof value === 'object' && value.workflow === 'statuts')
    assert.equal(draft.nodes.find((node) => node.id === 'done').label, 'Terminée')
    assert.equal(appels.length, 0, 'Annuler n’écrit rien')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un action flow est une entrée de la liste, avec son badge et son lien', () => {
  // Given : un workflow homonyme du flow, et le flow de découpe.
  const { rendered, setters } = montrerWorkflows([workflowEntry({ workflow: 'decoupage', title: 'Découpage' })], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:decoupage',
  })

  // Then : les deux entrées partagent la liste, le flow porte son badge et son lien.
  const cartes = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(cartes.length, 2, 'les workflows puis les flows, une seule liste')
  const flow = cartes.find((node) => node.props['data-flow'] === 'decoupage')
  assert.ok(flow, 'le flow a sa carte')
  assert.equal(flow.props['data-kind'], 'action-flow')
  assert.equal(flow.props['aria-pressed'], true, 'la carte du flow ouvert est pressée')
  assert.match(textOf(flow), /Action flow/)
  assert.match(textOf(flow), /review/)
  assert.match(textOf(flow), /decouper/)
  assert.match(textOf(flow), /8 étapes/)
  const workflow = cartes.find((node) => node.props['data-workflow'] === 'decoupage')
  assert.ok(workflow, 'le workflow homonyme garde sa carte')
  assert.equal(workflow.props['aria-pressed'], false, 'le flow ouvert ne presse pas le workflow homonyme')

  // When / Then : le clic choisit la clé de son type, flow préfixé.
  workflow.props.onClick()
  assert.equal(setters.at(-1), 'decoupage')
  flow.props.onClick()
  assert.equal(setters.at(-1), 'action-flow:decoupage', 'la clé préfixée distingue un flow homonyme')
})

test('la fiche d’un action flow porte Informations et Procédure, et sa procédure se lit en listes', () => {
  const { rendered } = montrerWorkflows([workflowEntry()], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:decoupage',
    tab: 'procedure',
  })

  const onglets = findAll(rendered, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(onglets.map(textOf), ['Informations', 'Procédure'])
  assert.equal(onglets[1].props['aria-selected'], 'true')

  const text = textOf(rendered)
  for (const rubrique of ['Conditions d’entrée', 'Étapes', 'Gate', 'Interdits', 'Preuve de sortie']) {
    assert.match(text, new RegExp(rubrique), rubrique)
  }
  assert.match(text, /lecture seule/)
  const valeurs = findAll(rendered, 'input').map((node) => node.props.value)
  for (const condition of actionFlowEntry().entry) assert.ok(valeurs.includes(condition), condition)
  for (const interdit of actionFlowEntry().forbidden) assert.ok(valeurs.includes(interdit), interdit)
  for (const libelle of ['Ajouter une condition', 'Ajouter une étape', 'Ajouter un interdit']) {
    assert.ok(findAll(rendered, 'button').some((node) => textOf(node) === libelle), libelle)
  }
  assert.equal(findAll(rendered, 'svg').length, 0, 'un flow n’a pas de graphe')
})

test('les informations d’un flow éditent le titre et montrent le lien en lecture seule', () => {
  const { rendered, setters } = montrerWorkflows([workflowEntry()], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:decoupage',
    tab: 'infos',
  })

  const champs = findAll(rendered, 'input')
  assert.equal(champs.some((node) => node.props.value === 'review'), false, 'le workflow ne s’édite pas')
  assert.equal(champs.some((node) => node.props.value === 'decouper'), false, 'l’action ne s’édite pas')
  const codes = findAll(rendered, 'code').map(textOf)
  for (const valeur of ['decoupage', 'review', 'decouper', 'Quand la PR est trop grosse', 'session']) {
    assert.ok(codes.includes(valeur), valeur)
  }

  const titre = champs.find((node) => node.props.value === 'Découper une PR trop grosse')
  assert.ok(titre, 'le titre s’édite')
  titre.props.onChange({ target: { value: 'Découper autrement' } })
  const draft = setters
    .filter((value) => typeof value === 'function')
    .map((update) => update(actionFlowModelOf(actionFlowEntry())))
    .findLast((value) => value?.kind === 'action-flow')
  assert.equal(draft.title, 'Découper autrement')
})

test('les étapes d’un flow s’ajoutent, se suppriment et se réordonnent', () => {
  const base = actionFlowModelOf(actionFlowEntry())
  const { rendered, setters } = montrerWorkflows([workflowEntry()], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:decoupage',
    tab: 'procedure',
  })
  const dernierBrouillon = () => {
    for (const value of [...setters].reverse()) {
      if (typeof value !== 'function') {
        continue
      }
      const next = value(base)
      if (next && typeof next === 'object' && Array.isArray(next.steps)) {
        return next
      }
    }
    return null
  }

  findAll(rendered, 'button').find((node) => node.props['aria-label'] === 'Descendre l’étape 1').props.onClick()
  assert.deepEqual(dernierBrouillon().steps.slice(0, 2), ['Lire les commits', 'Retrouver la PR'], 'descendre échange deux étapes')

  findAll(rendered, 'button').find((node) => textOf(node) === 'Ajouter une étape').props.onClick()
  assert.equal(dernierBrouillon().steps.length, 9)
  assert.equal(dernierBrouillon().steps.at(-1), 'Nouvelle étape')

  findAll(rendered, 'button').find((node) => node.props['aria-label'] === 'Supprimer étape 1').props.onClick()
  assert.equal(dernierBrouillon().steps.length, 7)
  assert.equal(dernierBrouillon().steps[0], 'Lire les commits')
})

test('Enregistrer poste un action flow sur sa route et met la liste à jour', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  const relu = actionFlowEntry({ title: 'Découper autrement', steps: ['Lire les commits', 'Retrouver la PR'], gate: 'bornes confirmées' })
  globalThis.fetch = async (url, options) => {
    appels.push({ url: String(url), options })
    return { ok: true, json: async () => ({ flow: 'decoupage', file: 'workflows/model/actions/decoupage.yml', local: false, entry: relu }) }
  }
  try {
    const { rendered, setters } = montrerWorkflows([workflowEntry()], {
      actionFlows: [actionFlowEntry()],
      step: 'action-flow:decoupage',
      tab: 'procedure',
      draft: actionFlowModelOf(relu),
    })

    findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Enregistrer').props.onClick()
    await new Promise((done) => setTimeout(done, 0))

    const envois = appels.filter((appel) => String(appel.url).includes('action-flows/model'))
    assert.equal(envois.length, 1)
    assert.equal(envois[0].url, 'missions/api/action-flows/model')
    const body = JSON.parse(envois[0].options.body)
    assert.equal(body.flow, 'decoupage')
    assert.equal(body.model.kind, 'action-flow')
    assert.deepEqual(body.model.steps.slice(0, 2), ['Lire les commits', 'Retrouver la PR'])
    assert.equal(body.model.gate, 'bornes confirmées')
    assert.equal('local' in body.model, false, 'le rangement ne part pas dans le YAML')

    const vues = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ workflows: [workflowEntry()], actionFlows: [actionFlowEntry()], writers: [], states: [] }))
      .filter((value) => value && Array.isArray(value.actionFlows))
    assert.ok(vues.some((vue) => vue.actionFlows[0].title === 'Découper autrement'), 'la liste relit l’entrée enregistrée')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('Annuler rend le flow au fichier lu, sans rien poster', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { appels.push(args); return { ok: true, json: async () => ({}) } }
  try {
    const { rendered, setters } = montrerWorkflows([workflowEntry()], {
      actionFlows: [actionFlowEntry()],
      step: 'action-flow:decoupage',
      tab: 'procedure',
      draft: actionFlowModelOf(actionFlowEntry({ title: 'Brouillon', steps: ['une seule étape'] })),
    })

    findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Annuler').props.onClick()
    const base = actionFlowModelOf(actionFlowEntry({ title: 'Brouillon', steps: ['une seule étape'] }))
    const draft = setters
      .map((value) => (typeof value === 'function' ? value(base) : value))
      .findLast((value) => value?.kind === 'action-flow')
    assert.equal(draft.title, 'Découper une PR trop grosse')
    assert.equal(draft.steps.length, 8)
    assert.equal(appels.length, 0, 'Annuler n’écrit rien')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('la création dans le panneau ne demande que le titre, la description et le type', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { appels.push(args); return { ok: true, json: async () => ({}) } }
  try {
    const { rendered, setters } = montrerWorkflows([workflowEntry()], { creating: true, tab: 'infos' })
    assert.match(textOf(rendered), /Nouveau workflow/)
    assert.match(textOf(rendered), /la clé et le document s’en déduisent/)
    assert.match(textOf(rendered), /280 caractères/)
    assert.equal(findAll(rendered, 'form').length, 1, 'un seul formulaire : celui du panneau')
    assert.equal(findAll(rendered, 'div').some((node) => /wf-modal/.test(node.props.className ?? '')), false, 'aucune modale')

    const formulaire = findAll(rendered, 'form')[0]
    formulaire.props.onSubmit({ preventDefault() {} })
    const erreurs = setters.at(-1)
    assert.equal(erreurs.title, 'Le titre est obligatoire.')
    assert.equal(erreurs.key, undefined, 'aucun champ clé : il ne peut pas manquer')
    assert.equal(erreurs.document, undefined, 'aucun champ document : il ne peut pas manquer')
    assert.equal(appels.length, 0, 'un formulaire vide n’écrit rien')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

// --- Peau illustrée (MIS-170) ---------------------------------------------
// Un seul thème illustré : la structure vit une fois sous data-skin="paper",
// le thème n'apporte que ses tokens et ses rares variantes de décor.

const SANS_IMAGES = SOURCE.replace(/[A-Za-z0-9+/=]{200,}/g, '')

function paletteDe(debut) {
  const at = SOURCE.indexOf(debut)
  assert.ok(at >= 0, `palette absente : ${debut}`)
  const open = SOURCE.indexOf('{', at)
  const body = SOURCE.slice(open + 1, SOURCE.indexOf('}', open))
  const tokens = new Map()
  for (const match of body.matchAll(/--skin-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)) tokens.set(match[1], match[2].toLowerCase())
  return tokens
}

function contraste(texte, fond) {
  const luminance = (hex) => {
    const n = parseInt(hex.slice(1), 16)
    const canaux = [n >> 16 & 255, n >> 8 & 255, n & 255].map((v) => {
      const c = v / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * canaux[0] + 0.7152 * canaux[1] + 0.0722 * canaux[2]
  }
  const [haut, bas] = [luminance(texte), luminance(fond)].sort((a, b) => b - a)
  return (haut + 0.05) / (bas + 0.05)
}

function reglesDeTheme() {
  const start = SOURCE.indexOf('const THEME_CSS = `')
  assert.ok(start >= 0)
  const css = SOURCE.slice(start, SOURCE.indexOf('\n`', start)).replace(/\/\*[\s\S]*?\*\//g, '')
  const regles = []
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim().replace(/\s+/g, ' ')
    if (selector) regles.push({ selector, body: match[2] })
  }
  return regles
}

const MANGA_CLAIR = '.missions-panel[data-skin="paper"][data-theme="manga"]'
const MANGA_SOMBRE = ':root[data-ds-dark-theme] .missions-panel[data-skin="paper"][data-theme="manga"]'
const CLASSES_PARTAGEES = ['missions-card', 'missions-row', 'missions-toolbar', 'missions-tabs', 'missions-tab-count', 'missions-drawer-tabs']
const SEUILS_CONTRASTE = [7, 4.5, 4.5]

function arbreTheme(theme, session = {}, vue = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }, initial = [EMPTY_BAR, vue]) {
  const { api, ctx, registered } = charger({ getItem: () => theme, setItem: () => {} }, initial, memorySession(session))
  api.apply(ctx)
  return registered.main({})
}

function renduTheme(theme, session = {}, vue) {
  return renderTree(arbreTheme(theme, session, vue))
}

function themeDuStockage(storage) {
  const { api, ctx, registered } = charger(storage, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const panneau = findAll(registered.main({}), 'div').find((node) => node.props.className === 'missions-panel')
  assert.ok(panneau, 'le panneau est monté')
  return panneau.props['data-theme']
}

test('le thème illustré est unique et sa peau reste partagée', () => {
  // Given les deux thèmes rendus
  const manga = JSON.stringify(renduTheme('manga', { 'missions.tab': 'missions' }))
  const defaut = JSON.stringify(renduTheme('default'))

  // When la peau sombre surcharge la peau claire
  const clairs = new Set([...paletteDe(MANGA_CLAIR).keys()])
  const sombres = [...paletteDe(MANGA_SOMBRE).keys()]

  // Then la peau n'est demandée que par Naruto
  assert.match(manga, /"data-skin":"paper"/)
  assert.doesNotMatch(defaut, /"data-skin"/)

  // Then le bloc sombre ne nomme que des tokens déjà définis en clair
  assert.ok(clairs.size > 0, 'la palette claire porte ses tokens')
  for (const nom of sombres) assert.ok(clairs.has(nom), `token sombre inconnu : ${nom}`)

  // Then la structure vit sous data-skin et aucune règle de thème ne la recopie
  for (const classe of CLASSES_PARTAGEES) {
    assert.match(SOURCE, new RegExp(`\\.missions-panel\\[data-skin="paper"\\] \\.${classe}[ ,{]`), `${classe} absente de la peau`)
    assert.doesNotMatch(SOURCE, new RegExp(`\\[data-theme="manga"\\] \\.${classe}\\b`), `${classe} dupliquée par thème`)
  }
  assert.doesNotMatch(SOURCE, /\[data-skin="paper"\]\[data-theme="manga"\] \.missions-(card|row|group|toolbar|tabs|tab-count|drawer-tabs)\b/)
})

test('la palette Naruto garde les textes lisibles, clair comme sombre', () => {
  // Given la palette claire et sa surcharge sombre
  const claire = paletteDe(MANGA_CLAIR)
  const sombre = new Map([...claire, ...paletteDe(MANGA_SOMBRE)])

  // When chaque couple texte / fond est mesuré
  const paires = ['ink|page', 'ink-2|page-2', 'ink-3|page']

  // Then les textes restent au-dessus des seuils, dans les deux variantes
  for (const [nom, tokens] of [['clair', claire], ['sombre', sombre]]) {
    for (const [index, paire] of paires.entries()) {
      const [encre, fond] = paire.split('|')
      assert.ok(tokens.get(encre) && tokens.get(fond), `${nom} : token manquant pour ${encre} sur ${fond}`)
      const ratio = contraste(tokens.get(encre), tokens.get(fond))
      assert.ok(ratio >= SEUILS_CONTRASTE[index], `${nom} : ${encre} sur ${fond} sous le seuil (${ratio.toFixed(2)})`)
    }
  }

  // Then le thème sombre suit les deux attributs que le host pose
  assert.ok(SOURCE.includes(MANGA_SOMBRE), 'la variante sombre vise root')
  assert.ok(SOURCE.includes(`body[data-ds-dark-theme] .missions-panel[data-skin="paper"][data-theme="manga"]`), 'la variante sombre vise body')
})

test('la peau partagée ne porte aucun constant de Konoha', () => {
  // Given les règles de la peau, sans aucune variante de thème
  const partagees = reglesDeTheme().filter(({ selector }) => selector.includes('[data-skin="paper"]') && !selector.includes('[data-theme='))
  const texte = partagees.map(({ selector, body }) => `${selector} {${body}}`).join('\n')

  // When la part de la peau dans le bloc de thème est mesurée
  assert.ok(partagees.length > 50, 'la peau partagée est bien le gros du bloc de thème')

  // Then elle ne contient ni image, ni glyphe, ni teinte propre à Naruto
  assert.doesNotMatch(texte, /data:image|webp/i, 'aucune image embarquée dans la peau')
  assert.doesNotMatch(texte, /Naruto|忍/, 'aucun glyphe ni nom de Konoha dans la peau')
  assert.doesNotMatch(texte, /#f2a26f|#a85526|#fbf4e6|#aec7a7/i, 'aucune teinte Naruto en dur dans la peau')
})

test('le thème Naruto garde sa photo, son kicker et son glyphe', () => {
  // Given le thème Naruto monté sur la vue Missions
  const flat = JSON.stringify(renduTheme('manga', { 'missions.tab': 'missions' }))

  // When le panneau est rendu
  assert.match(flat, /"data-theme":"manga"/)
  assert.match(flat, /"data-skin":"paper"/)

  // Then le décor de Konoha est intact : photo, kicker et marque
  assert.match(flat, /missions-hero-photo/)
  assert.match(flat, /data:image\/webp/)
  assert.match(flat, /Konoha · mission log/)
  assert.match(flat, /忍/)
})

const CADRE_HERO = '.missions-panel[data-skin="paper"] .missions-hero-frame'
const PHOTO_HERO = '.missions-panel[data-skin="paper"] .missions-hero-photo'
const PORTRAIT_HERO = '.missions-panel[data-skin="paper"] .missions-hero-avatar'
const BULLE_HERO = '.missions-panel[data-skin="paper"] .missions-hero-bubble'
const AIR_HERO = '.missions-panel[data-skin="paper"] .missions-hero-air'

/** Le corps de la règle de peau, en tête de ligne : le bloc sombre la précède. */
function regleDePeau(selector) {
  const at = SOURCE.indexOf(`\n${selector} {`)
  assert.ok(at >= 0, `règle de peau absente : ${selector}`)
  return SOURCE.slice(at + selector.length + 1, SOURCE.indexOf('}', at))
}

test('le cadre ceinture le bandeau et porte la photo', () => {
  // Given le bandeau de Naruto rendu
  const arbre = arbreTheme('manga', { 'missions.tab': 'missions' })
  const hero = findAll(arbre, 'div').find((node) => node.props.className === 'missions-hero')
  assert.ok(hero, 'le bandeau est monté')

  // When ses enfants et les règles du cadre sont lus
  const enfants = hero.children.map((node) => node.props.className)
  const cadre = regle(CADRE_HERO)
  const photo = regleDePeau(PHOTO_HERO)

  // Then la photo vit dans un cadre unique, premier enfant du bandeau
  assert.deepEqual(enfants, ['missions-hero-frame', 'missions-hero-air', 'missions-hero-bubble', 'missions-hero-avatar'])
  const image = hero.children[0].children
  assert.equal(image.length, 1, 'le cadre ne porte que la photo')
  assert.equal(image[0].type, 'img')
  assert.equal(image[0].props.className, 'missions-hero-photo')
  assert.match(image[0].props.src, /^data:image\/webp;base64,/)

  // Then le cadre ceinture le bandeau au même liseré des deux côtés
  assert.match(cadre, /position: absolute/)
  assert.match(cadre, /inset: 9px 9px 0/)
  assert.match(cadre, /box-sizing: border-box/)
  assert.match(cadre, /width: calc\(100% - 18px\)/)
  assert.match(cadre, /height: calc\(100% - 7\.5px\)/)
  assert.match(cadre, /overflow: hidden/)
  assert.match(cadre, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(cadre, /border-radius: 6px/)
  assert.match(cadre, /filter: saturate\(\.62\) contrast\(1\) brightness\(1\.08\)/)

  // Then la photo remplit le cadre, sans bordure, filtre ni débordement propre
  assert.match(photo, /position: absolute/)
  assert.match(photo, /inset: 0/)
  assert.match(photo, /width: 100%/)
  assert.match(photo, /height: 100%/)
  assert.match(photo, /object-fit: cover/)
  assert.match(photo, /object-position: 50% 54%/)
  assert.doesNotMatch(photo, /filter/)
  assert.doesNotMatch(photo, /border/)
})

test('le thème sombre filtre le cadre, bordure comprise', () => {
  // Given les deux variantes sombres que le host pose sur le panneau
  // When la règle du filtre sombre du bandeau est relue
  const sombre = SOURCE.match(/[^}]*\{ filter: saturate\(\.45\) brightness\(\.55\) contrast\(1\.02\); \}/)

  // Then le filtre porte sur le cadre, qui tient la bordure, jamais sur la photo
  assert.ok(sombre, 'la règle sombre du bandeau existe')
  assert.match(sombre[0], /\.missions-hero-frame/)
  assert.doesNotMatch(sombre[0], /\.missions-hero-photo/)
  assert.match(sombre[0], /:root\[data-ds-dark-theme\]/)
  assert.match(sombre[0], /body\[data-ds-dark-theme\]/)
})

test('la dérive de la caméra dure quatorze secondes, avec sa réserve de cadrage', () => {
  // Given le bundle construit et son bloc de thème
  // When la règle de la photo et le keyframes de la dérive sont extraits
  const photo = regleDePeau(PHOTO_HERO)
  const derive = ligneDe('@keyframes missions-hero-drift')

  // Then la photo est cadrée en réserve, puis dérive d'un bord à l'autre
  assert.match(photo, /--hero-scale: 1\.12/)
  assert.match(photo, /--hero-pan: 4%/)
  // Then la réserve du zoom couvre le pan : aucun bord ne peut apparaître
  const echelle = Number(photo.match(/--hero-scale: ([\d.]+)/)[1])
  const pan = Number(photo.match(/--hero-pan: ([\d.]+)%/)[1])
  assert.ok(pan <= (echelle - 1) * 50, 'la réserve couvre le pan')
  assert.match(photo, /transform: scale\(var\(--hero-scale\)\)/)
  assert.match(photo, /animation: missions-hero-drift 14s ease-in-out infinite alternate/)

  // Then l'aller-retour revient exactement au départ : le raccord est invisible
  assert.match(derive, /from \{ transform: scale\(var\(--hero-scale, 1\.12\)\) translateX\(calc\(-1 \* var\(--hero-pan, 4%\)\)\); \}/)
  assert.match(derive, /to \{ transform: scale\(var\(--hero-scale, 1\.12\)\) translateX\(var\(--hero-pan, 4%\)\); \}/)
})

test('les docks étroits gardent une amplitude minimale', () => {
  // Given les deux paliers de largeur du bandeau
  // Then le pan ne descend pas sous 28 px et le zoom grandit pour le couvrir
  assert.match(SOURCE, /--hero-scale: 1\.28; --hero-pan: max\(6%, 28px\)/)
  assert.match(SOURCE, /--hero-scale: 1\.36; --hero-pan: max\(6%, 28px\)/)
})

test('le portrait, la pastille et la bulle s’alignent sur l’anneau', () => {
  // Given le bandeau de Konoha monté sous la peau papier
  const arbre = arbreTheme('manga', { 'missions.tab': 'missions' })
  const hero = findAll(arbre, 'div').find((node) => node.props.className === 'missions-hero')

  // When les règles du portrait et de la bulle sont extraites
  const portrait = regle(PORTRAIT_HERO)
  const bulle = regle(BULLE_HERO)

  // Then aucune des deux ne porte d'animation : le décor bouge, pas eux
  assert.doesNotMatch(portrait, /animation/)
  assert.doesNotMatch(bulle, /animation/)

  // Then leur géométrie partage l'axe de l'anneau et le centre du cercle
  assert.match(portrait, /right: 21px; bottom: 10\.5px; width: 112px; height: 112px/)
  assert.match(portrait, /box-shadow: 0 0 0 1\.5px var\(--skin-ink\), 4px 4px 0 var\(--skin-shadow\)/)
  assert.match(bulle, /right: 149px; bottom: 69\.5px/)
  assert.match(bulle, /transform: translateY\(50%\)/)
  assert.match(bulle, /box-shadow: 2px 2px 0 var\(--skin-shadow\)/)
  assert.match(regle(`${BULLE_HERO}::after`), /right: -7px; bottom: calc\(50% - 6\.25px\)/)

  // Then la pastille s'aligne sur le bord droit de l'anneau
  const actions = regle('.missions-panel[data-skin="paper"] .missions-head--hero .missions-actions')
  assert.match(actions, /right: 19px/)

  // Then la bulle garde son texte : un titre et un sous-titre, intacts
  const bulleNode = hero.children.find((node) => node.props.className === 'missions-hero-bubble')
  assert.deepEqual(bulleNode.children.map((node) => node.type), ['b', 'span'])
  assert.match(textOf(bulleNode.children[0]), /^\d+ missions?!$/)
  assert.match(textOf(bulleNode.children[1]), /^\d+ projects?$/)
  assert.match(regle(`${BULLE_HERO} b`), /font-size: 11px/)
  assert.match(regle(`${BULLE_HERO} span`), /font-size: 8\.5px/)
  assert.doesNotMatch(regle(`${BULLE_HERO} b`), /animation/)
  assert.doesNotMatch(regle(`${BULLE_HERO} span`), /animation/)
})

test('le bandeau étroit garde l’anneau à neuf pixels du bord', () => {
  // Given le palier de largeur étroite du bandeau
  const debut = SOURCE.indexOf('@container (max-width: 760px) {')
  assert.ok(debut >= 0, 'le palier étroit existe')

  // When son bloc de règles est extrait jusqu'à l'accolade de fermeture
  const bloc = SOURCE.slice(debut, SOURCE.indexOf('\n}', debut) + 2)

  // Then le bandeau et la coiffe raccourcissent ensemble
  assert.match(bloc, /\.missions-hero \{ height: 150px; \}/)

  // Then le portrait rétrécit sans reprendre l'ancrage de peau
  assert.match(bloc, /\.missions-hero-avatar \{ width: 84px; height: 84px; \}/)
  assert.doesNotMatch(bloc, /missions-hero-avatar \{[^}]*(?:right|bottom):/)

  // Then la bulle disparaît et la pastille garde son bord, sans reprise locale
  assert.match(bloc, /\.missions-hero-bubble \{ display: none; \}/)
  assert.doesNotMatch(bloc, /missions-actions/)
})

test('la brume glisse d’une tuile entière par cycle', () => {
  // Given la couche de brume du cadre et son keyframes
  // When la règle du pseudo-élément et la translation sont lues
  const brume = regle(`${CADRE_HERO}::before`)
  const glisse = ligneDe('@keyframes missions-hero-mist')

  // Then deux nappes tuilées horizontalement, d’une période par cycle
  assert.match(brume, /width: 200%/)
  assert.match(brume, /background-size: 50% 100%, 25% 100%/)
  assert.match(brume, /background-repeat: repeat-x/)
  assert.match(brume, /mix-blend-mode: screen/)
  assert.match(brume, /mask-image: linear-gradient\(#000 0 62%/)
  assert.match(brume, /animation: missions-hero-mist 60s linear infinite/)

  // Then la translation vaut une tuile de chaque nappe : le cycle se referme
  assert.match(glisse, /from \{ transform: translate3d\(0, 0, 0\); \}/)
  assert.match(glisse, /to \{ transform: translate3d\(-50%, 0, 0\); \}/)
})

test('la lumière balaie le cadre puis s’éteint hors champ', () => {
  // Given la couche de lumière du cadre et son keyframes
  // When la règle du pseudo-élément et la traversée sont lues
  const lumiere = regle(`${CADRE_HERO}::after`)
  const balayage = ligneDe('@keyframes missions-hero-sweep')

  // Then la bande est décorative et traversée en moins de la moitié du cycle
  assert.match(lumiere, /pointer-events: none/)
  assert.match(lumiere, /mix-blend-mode: screen/)
  assert.match(lumiere, /animation: missions-hero-sweep 12s linear infinite/)
  assert.match(balayage, /0% \{ transform: translateX\(-130%\); \}/)
  assert.match(balayage, /45% \{ transform: translateX\(130%\); \}/)

  // Then elle finit hors champ à droite et repart hors champ à gauche
  assert.match(balayage, /100% \{ transform: translateX\(130%\); \}/)
})

test('neuf poussières montent et s\'effacent aux deux bouts du cycle', () => {
  // Given le bandeau de Naruto rendu
  const arbre = arbreTheme('manga', { 'missions.tab': 'missions' })
  const hero = findAll(arbre, 'div').find((node) => node.props.className === 'missions-hero')

  // When la couche d'air et son keyframes sont lus
  const air = hero.children.find((node) => node.props.className === 'missions-hero-air')
  const grain = regle(`${AIR_HERO} i`)
  const montee = ligneDe('@keyframes missions-hero-mote')

  // Then neuf grains, chacun avec sa position et son retard, sur la cadence unique de la couche
  assert.equal(air.children.length, 9)
  for (const node of air.children) {
    assert.equal(node.type, 'i')
    assert.match(node.props.style.left, /^\d+%$/)
    assert.match(node.props.style.animationDelay, /^-\d+\.\d\ds$/)
    assert.equal(node.props.style.animationDuration, undefined)
  }

  // Then chacun monté dans sa propre boucle, invisible aux deux extrémités
  const retards = air.children.map((node) => node.props.style.animationDelay)
  assert.equal(new Set(retards).size, 9, 'chaque grain a son propre retard')
  assert.match(grain, /width: 3px; height: 3px/)
  // Then la poussière garde sa couleur claire en thème sombre, où --skin-page est noir
  assert.match(grain, /background: rgb\(255 249 235 \/ \.82\)/)
  assert.match(grain, /animation: missions-hero-mote 9s linear infinite/)
  assert.match(montee, /0% \{ transform: translate3d\(0, 16px, 0\) scale\(\.7\); opacity: 0; \}/)
  assert.match(montee, /100% \{ transform: translate3d\(6px, -54px, 0\) scale\(1\.05\); opacity: 0; \}/)
})

test('les animations du bandeau ne touchent que transform et opacity', () => {
  // Given les quatre keyframes du décor
  const keyframes = ['missions-hero-drift', 'missions-hero-mist', 'missions-hero-sweep', 'missions-hero-mote']

  // When chaque keyframe est lue
  // Then aucune ne déplace une propriété de mise en page, de peinture ou d'ombre
  for (const nom of keyframes) {
    const bloc = ligneDe(`@keyframes ${nom}`)
    assert.ok(bloc.includes(`@keyframes ${nom}`), `keyframe absent : ${nom}`)
    assert.doesNotMatch(bloc, /(?:^|[\s;{])(width|height|top|left|margin|box-shadow|filter)\s*:/)
  }
})

test('la cadence des poussières est la même dans le CSS et le markup', () => {
  // Given la période nommée dans le bloc du markup et la déclaration CSS
  const bloc = SOURCE.slice(SOURCE.indexOf('const HERO_MOTES = '), SOURCE.indexOf('const THEME_CSS = '))
  const periode = Number(bloc.match(/period: (\d+),/)[1])
  const declaration = ligneDe('animation: missions-hero-mote')

  // Then le CSS anime les poussières sur cette période
  assert.match(declaration, new RegExp(`animation: missions-hero-mote ${periode}s linear infinite`))
})

test('le mouvement réduit coupe les quatre animations du bandeau', () => {
  // Given le bloc de mouvement réduit dédié au bandeau
  const at = SOURCE.indexOf(`@media (prefers-reduced-motion: reduce) {\n  ${PHOTO_HERO}`)
  assert.ok(at >= 0, 'le bandeau a son propre bloc de mouvement réduit')

  // When les sélecteurs coupés sont lus
  const bloc = SOURCE.slice(at, SOURCE.indexOf('\n}', at))

  // Then la photo revient au cadrage d'origine, sans zoom ni dérive
  assert.match(bloc, /{ animation: none; transform: none; }/)

  // Then la brume, la lumière et les poussières s'arrêtent aussi
  for (const selecteur of [`${CADRE_HERO}::before`, `${CADRE_HERO}::after`, `${AIR_HERO} i`]) {
    assert.ok(bloc.includes(selecteur), `animation non coupée : ${selecteur}`)
  }
})

test('les animations du bandeau ne vivent que sous la peau papier', () => {
  // Given toutes les règles du bloc de thème
  const regles = reglesDeTheme()

  // When celles qui déclarent une animation du bandeau sont retenues
  const animees = regles.filter(({ body }) => /animation: missions-hero-/.test(body))

  // Then chaque déclaration est portée par la peau papier, jamais la peau nue
  assert.ok(animees.length >= 3, 'les trois animations sont déclarées')
  for (const { selector } of animees) {
    assert.ok(selector.startsWith('.missions-panel[data-skin="paper"] '), `animation hors peau : ${selector}`)
  }
})

test('le thème Default ne monte ni bandeau ni animation', () => {
  // Given le thème Default
  // When le panneau est rendu
  const flat = JSON.stringify(renduTheme('default'))

  // Then il ne porte ni le décor de Konoha, ni ses animations
  assert.doesNotMatch(flat, /missions-hero/)
  assert.doesNotMatch(flat, /missions-hero-drift|missions-hero-mist|missions-hero-sweep|missions-hero-mote/)
})

test('la source ne garde aucune trace du thème Noël', () => {
  // Given la source et le bundle, images embarquées mises de côté
  const sources = [SANS_IMAGES, SANS_IMAGES.replace(/\s+/g, ' ')]

  // When chaque motif du thème supprimé est cherché
  const motifs = [/noel/i, /noël/i, /snow/i, /flocon/i, /❄/, /missions-hero-scene/, /missions-empty-scene/, /missions-snowflake-turn/]

  // Then aucun n'apparaît
  for (const source of sources) {
    for (const motif of motifs) assert.doesNotMatch(source, motif, `trace restante : ${motif}`)
  }
})

test('le sélecteur de thème propose Default puis Naruto', () => {
  // Given
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions'])
  api.apply(ctx)
  const themeSelect = findAll(registered.main({}), 'ThemeSelect')[0]
  assert.ok(themeSelect, 'le sélecteur de thème est monté')

  // When
  const select = findAll(renderTree(themeSelect), 'select').find((node) => node.props['aria-label'] === 'Theme')

  // Then
  assert.ok(select, 'le select « Theme » est rendu')
  assert.deepEqual(select.children.map((option) => option.props.value), ['default', 'manga'])
  assert.deepEqual(select.children.map((option) => textOf(option)), ['Default', 'Naruto'])
  assert.equal(select.props.value, 'default')
})

test('THEMES déclare les deux thèmes dans l’ordre', () => {
  // Given
  const debut = SOURCE.indexOf('const THEMES = [')
  assert.ok(debut >= 0, 'THEMES est déclaré')

  // When
  const bloc = SOURCE.slice(debut, SOURCE.indexOf('\n    ]', debut))

  // Then
  const entrees = [...bloc.matchAll(/\{ id: '([^']+)', label: '([^']+)' \}/g)].map((match) => [match[1], match[2]])
  assert.deepEqual(entrees, [['default', 'Default'], ['manga', 'Naruto']])
})

test('un thème noel stocké retombe sur Default, sélecteur compris', () => {
  // Given un stockage qui garde encore l'identifiant du thème supprimé
  const stockage = { getItem: () => 'noel', setItem: () => {} }
  const { api, ctx, registered } = charger(stockage, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const tree = registered.main({})

  // When le panneau et son sélecteur lisent ce stockage
  const panneau = findAll(tree, 'div').find((node) => node.props.className === 'missions-panel')
  const select = findAll(renderTree(findAll(tree, 'ThemeSelect')[0]), 'select')
    .find((node) => node.props['aria-label'] === 'Theme')

  // Then le thème courant est Default, sans peau illustrée
  assert.equal(panneau.props['data-theme'], 'default')
  assert.equal(panneau.props['data-skin'], undefined)
  assert.equal(select.props.value, 'default')
  assert.equal(select.children.length, 2)
  assert.equal(themeDuStockage(stockage), 'default')
})

test('un thème stocké inconnu retombe sur Default', () => {
  // Given
  const stockage = { getItem: () => 'sapin', setItem: () => {} }

  // When
  const theme = themeDuStockage(stockage)

  // Then
  assert.equal(theme, 'default')
})

test('un stockage absent laisse le panneau en Default', () => {
  // Given
  const stockage = undefined

  // When
  const theme = themeDuStockage(stockage)

  // Then
  assert.equal(theme, 'default')
})

test('un stockage qui échoue laisse le panneau en Default', () => {
  // Given
  const stockage = { getItem: () => { throw new Error('blocked') }, setItem: () => {} }

  // When
  const theme = themeDuStockage(stockage)

  // Then
  assert.equal(theme, 'default')
})

test('changer de thème écrit missions.theme et compte le geste', () => {
  // Given
  const ecritures = []
  const stockage = { getItem: () => 'manga', setItem: (cle, valeur) => ecritures.push([cle, valeur]) }
  const { api, ctx, registered, setters } = charger(stockage, [EMPTY_BAR, dashboardView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const select = findAll(renderTree(findAll(registered.main({}), 'ThemeSelect')[0]), 'select')
    .find((node) => node.props['aria-label'] === 'Theme')
  const spy = espionUsage()

  try {
    // When
    select.props.onChange({ target: { value: 'default' } })

    // Then
    assert.deepEqual(ecritures, [['missions.theme', 'default']])
    assert.ok(setters.includes('default'), 'le thème courant redevient Default')
    spy.geste('action.theme', 'default')
  } finally {
    spy.restore()
  }
})

/*
 * L'archivage en lot : la liste Done archive exactement les lignes affichées,
 * en deux clics, et le refus d'une ligne ne défait pas les autres. Le harnais
 * monte le panneau sur l'onglet Done ; le bouton et sa note vivent dans
 * `MissionsView`, qui les tient d'un composant sans état propre au-dessus du
 * panneau.
 */
const BATCH_DONE = [
  { key: 'MIS-1', title: 'alpha one', state: 'done', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z' },
  { key: 'MIS-2', title: 'alpha two', state: 'done', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T11:00:00Z' },
  { key: 'MIS-3', title: 'beta three', state: 'done', type: 'story', priority: 'low', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T10:00:00Z' },
]

/** Le panneau sur Done : la liste, le compte du badge et la sélection du volet. */
function monterDoneBatch(missions, { count = missions.length, selected = null, query = '' } = {}) {
  const view = { loading: false, missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const doneView = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w', count }
  const panneau = [
    EMPTY_BAR, view, 'done', '', EMPTY_BAR.filters, selected, 'default', null,
    EMPTY_BAR, doneView, '', { ...EMPTY_BAR.filters, state: ['done'] },
  ]
  const { api, ctx, registered, setters, queue, resetHooks } = charger(undefined, [...panneau])
  api.apply(ctx)
  const rendu = ({ query: nextQuery = query, missions: nextMissions = missions } = {}) => {
    resetHooks()
    queue.length = 0
    queue.push(...panneau)
    // Done reads its own query and filters: index 10 is `doneQuery`, not the
    // open list's query at index 3. A silent refresh only replaces the read.
    queue[9] = { ...doneView, missions: nextMissions }
    queue[10] = nextQuery
    return findAll(registered.main({}), 'MissionsView')[0]
  }
  const arbre = (options) => renderTree(rendu(options))
  return { setters, arbre, rendu }
}

/** Le panneau monté sur Done, avec l'index des checklists et le volet. */
function monterDone({ query = '', filters = {}, checklists = null, selected = null, missions = BATCH_DONE } = {}) {
  const ouverte = { loading: false, missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const close = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w', count: missions.length }
  const etats = [
    EMPTY_BAR,
    ouverte,
    'done',
    '',
    { ...EMPTY_BAR.filters },
    selected,
    'default',
    null,
    EMPTY_BAR,
    close,
    query,
    { ...EMPTY_BAR.filters, ...filters, state: ['done'] },
    null,
    'usage',
    { loading: true, data: null, error: null },
    checklists,
    null,
    null,
  ]
  const harness = charger(undefined, etats, memorySession())
  harness.api.apply(harness.ctx)
  const tree = harness.registered.main({})
  const vue = findAll(tree, 'MissionsView')[0]
  assert.ok(vue, 'la vue Done est montée')
  return { ...harness, tree, vue }
}

/** Le bouton du lot, quel que soit son état, dans la barre de la liste. */
function boutonLot(tree) {
  return findAll(tree, 'button').find((node) => /missions-batch-btn/.test(node.props.className ?? '')) ?? null
}

/** La dernière note posée par le geste de lot : elle voyage dans l'état du composant. */
function noteLot(setters) {
  return setters
    .filter((value) => value && typeof value === 'object' && 'note' in value)
    .at(-1)?.note ?? null
}

/** Un faux `fetch` qui répond à la route de lot et note chaque requête. */
function fauxFetchLot(reponse) {
  const appels = []
  const vrai = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    appels.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null })
    const donnee = typeof reponse === 'function' ? reponse(String(url), options) : reponse
    if (donnee && donnee.reponse) {
      return donnee.reponse
    }
    return { ok: true, status: 200, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  return { appels, rendre: () => { globalThis.fetch = vrai } }
}

test('le bouton de lot n’existe qu’en Done et compte les lignes affichées', () => {
  // La liste ouverte ne reçoit pas la prop : aucun bouton de lot.
  const ouvert = renderTree(monter([EMPTY_BAR, dashboardView(DASH_MISSIONS.filter((mission) => mission.state !== 'done')), 'missions']))
  assert.equal(boutonLot(ouvert), null, 'la liste ouverte ne porte pas le geste de lot')

  // Done le porte, compté sur les lignes de l'arbre : trois done, la
  // recherche en garde deux.
  const { arbre } = monterDoneBatch(BATCH_DONE, { query: 'alpha' })
  const bouton = boutonLot(arbre())
  assert.ok(bouton, 'Done porte le bouton de lot')
  assert.equal(bouton.props['aria-label'], 'Archive 2 missions')
  assert.equal(bouton.props.title, 'Archive 2 missions')
  assert.equal(bouton.props.disabled, false)

  // Zéro ligne affichée : le bouton reste, désactivé, et ne nomme aucune ligne.
  const vide = boutonLot(arbre({ query: 'zzz' }))
  assert.ok(vide, 'le bouton reste dans la barre')
  assert.equal(vide.props.disabled, true)
  assert.equal(vide.props['aria-label'], 'Archive 0 missions')
  // L'arbre réutilise son `emptyText` sous une requête sans ligne : Done
  // hérite donc de son propre texte, et non du texte générique des filtres.
  // Comportement de l'arbre, consigné dans la fiche, pas une régression.
  assert.match(textOf(renderTree({ ...arbre({ query: 'zzz' }) })), /No done mission declared on this machine\./)
})

test('le lot confirmé n’envoie que les clés affichées', async () => {
  const fetchLot = fauxFetchLot(null)
  try {
    const { arbre } = monterDoneBatch(BATCH_DONE, { query: 'alpha' })
    const bouton = boutonLot(arbre())
    await bouton.props.onClick()
    await bouton.props.onClick()

    const envois = fetchLot.appels.filter((appel) => appel.url === 'missions/api/archive-batch')
    assert.equal(envois.length, 1, 'un seul envoi pour le lot')
    assert.deepEqual(envois[0].body, { keys: ['MIS-1', 'MIS-2'], projects: { 'MIS-1': 'missions', 'MIS-2': 'missions' } }, 'les clés envoyées sont exactement les lignes visibles')
  } finally {
    fetchLot.rendre()
  }
})

test('deux clics : le premier arme sans requête, le second envoie une fois', async () => {
  const fetchLot = fauxFetchLot({
    reponse: {
      ok: true,
      status: 200,
      json: async () => ({
        archived: [
          { key: 'MIS-1', folder: 'MIS-1', archived: 'missions/archives/MIS-1' },
          { key: 'MIS-2', folder: 'MIS-2', archived: 'missions/archives/MIS-2' },
        ],
        refused: [],
      }),
    },
  })
  try {
    const { setters, arbre } = monterDoneBatch(BATCH_DONE, { query: 'alpha' })
    const bouton = boutonLot(arbre())

    await bouton.props.onClick()
    assert.equal(fetchLot.appels.filter((appel) => appel.url === 'missions/api/archive-batch').length, 0, 'le premier clic n’envoie rien')
    const arme = noteLot(setters)
    assert.match(arme.text, /missions\/archives\//, 'la note dit où vont les dossiers')
    assert.match(arme.text, /Click again to confirm/)

    // Le rendu suivant porte l'état armé : le libellé et l'infobulle nomment la
    // confirmation, et le bouton garde les deux clés.
    const confirme = boutonLot(arbre())
    assert.equal(confirme.props['aria-label'], 'Confirm — archive 2 missions')
    assert.match(confirme.props.className, /missions-batch-btn--armed/)

    // Le même nœud, pas un rendu neuf : un composant remonté repart d'un garde
    // vierge, comme le fait un remontage React — c'est le même geste qui doit
    // se souvenir du premier clic.
    await bouton.props.onClick()
    assert.equal(fetchLot.appels.filter((appel) => appel.url === 'missions/api/archive-batch').length, 1, 'le second clic envoie une fois')
    assert.match(noteLot(setters).text, /Archived 2 mission folders to missions\/archives\/\./)
  } finally {
    fetchLot.rendre()
  }
})

test('un changement de liste entre les deux clics réarme au lieu d’envoyer', async () => {
  const fetchLot = fauxFetchLot(null)
  try {
    const { setters, arbre } = monterDoneBatch(BATCH_DONE, { query: 'alpha' })
    await boutonLot(arbre()).props.onClick()
    assert.match(noteLot(setters).text, /This moves 2 mission folders/)

    // La recherche est vidée : la liste affichée passe de deux à trois lignes.
    const suivant = boutonLot(arbre({ query: '' }))
    assert.doesNotMatch(suivant.props.className, /missions-batch-btn--armed/, 'le bouton n’est plus en état de confirmation')
    await suivant.props.onClick()

    assert.equal(fetchLot.appels.filter((appel) => appel.url === 'missions/api/archive-batch').length, 0, 'aucune clé de l’ancienne liste n’est envoyée')
    assert.match(noteLot(setters).text, /This moves 3 mission folders/, 'le clic a armé la nouvelle liste')

    const arme = boutonLot(arbre({ query: '' }))
    assert.match(arme.props.className, /missions-batch-btn--armed/)
    assert.equal(arme.props['aria-label'], 'Confirm — archive 3 missions')

    // La même garde vaut pour une relecture silencieuse : une ligne close de
    // plus dans la lecture Done change la liste affichée sans toucher aux
    // filtres, et le clic suivant arme la nouvelle liste.
    const ferme = { ...BATCH_DONE[2], key: 'MIS-4', title: 'delta four' }
    const rafraichi = boutonLot(arbre({ query: '', missions: [...BATCH_DONE, ferme] }))
    assert.doesNotMatch(rafraichi.props.className, /missions-batch-btn--armed/)
    await rafraichi.props.onClick()
    assert.equal(fetchLot.appels.filter((appel) => appel.url === 'missions/api/archive-batch').length, 0, 'un rafraîchissement silencieux n’est jamais confirmé à l’aveugle')
    assert.match(noteLot(setters).text, /This moves 4 mission folders/)
  } finally {
    fetchLot.rendre()
  }
})

test('le refus partiel se dit et laisse les refusées dans la liste', async () => {
  const fetchLot = fauxFetchLot({
    reponse: {
      ok: true,
      status: 200,
      json: async () => ({
        archived: [{ key: 'MIS-1', folder: 'MIS-1', archived: 'missions/archives/MIS-1' }],
        refused: [{ key: 'MIS-2', error: 'MIS-2 is not done' }],
      }),
    },
  })
  try {
    const { setters, arbre } = monterDoneBatch(BATCH_DONE)
    const bouton = boutonLot(arbre())
    await bouton.props.onClick()
    await bouton.props.onClick()

    const note = noteLot(setters)
    assert.equal(note.error, true)
    assert.match(note.text, /Archived 1 of 2; 1 refused: MIS-2 \(MIS-2 is not done\)/)

    // Seule la ligne archived quitte la liste : celle qui a refusé reste.
    const restants = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [{ key: 'MIS-1' }, { key: 'MIS-2' }, { key: 'MIS-3' }], count: 3 }))
      .filter((next) => next && Array.isArray(next.missions) && next.missions.length === 2)
    assert.ok(restants.length >= 1, 'le retrait suit les seules archivées')
    for (const restant of restants) {
      assert.deepEqual(restant.missions.map((mission) => mission.key), ['MIS-2', 'MIS-3'])
    }
  } finally {
    fetchLot.rendre()
  }
})

test('un échec de la route ne retire aucune ligne et laisse le bouton réarmable', async () => {
  const fetchLot = fauxFetchLot({ reponse: { ok: false, status: 502, json: async () => ({ error: 'done missions: token missing' }) } })
  try {
    const { setters, arbre } = monterDoneBatch(BATCH_DONE)
    const bouton = boutonLot(arbre())
    await bouton.props.onClick()
    await bouton.props.onClick()

    const note = noteLot(setters)
    assert.equal(note.error, true)
    assert.match(note.text, /Archive failed: done missions: token missing/)
    const retire = setters.filter((value) => typeof value === 'function' && value({ missions: [{ key: 'MIS-1' }] }).missions.length === 0)
    assert.equal(retire.length, 0, 'aucune ligne n’est retirée')

    // Un échec réarme : le clic suivant redemande confirmation sans envoyer.
    await boutonLot(arbre()).props.onClick()
    assert.equal(fetchLot.appels.filter((appel) => appel.url === 'missions/api/archive-batch').length, 1)
    assert.match(noteLot(setters).text, /Click again to confirm/)
  } finally {
    fetchLot.rendre()
  }
})

test('le lot retire les lignes, décrémente le compte et referme le volet', async () => {
  const fetchLot = fauxFetchLot({
    reponse: {
      ok: true,
      status: 200,
      json: async () => ({
        archived: [
          { key: 'MIS-1', folder: 'MIS-1', archived: 'missions/archives/MIS-1' },
          { key: 'MIS-2', folder: 'MIS-2', archived: 'missions/archives/MIS-2' },
        ],
        refused: [],
      }),
    },
  })
  try {
    // Le volet montre une mission du lot : il doit se refermer avec elle.
    const { setters, arbre } = monterDoneBatch(BATCH_DONE, { count: 4, selected: BATCH_DONE[0] })
    const bouton = boutonLot(arbre())
    await bouton.props.onClick()
    await bouton.props.onClick()

    const reduits = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: BATCH_DONE.map((mission) => ({ key: mission.key })), count: 4 }))
    // Chaque reducer du retrait rend la même liste amputée : la vue et le volet
    // lisent les mêmes clés archivées.
    const retraits = reduits.filter((next) => next && Array.isArray(next.missions) && next.missions.length === 1)
    assert.ok(retraits.length >= 2, 'la vue et le compte suivent les deux archivées')
    for (const retrait of retraits) {
      assert.deepEqual(retrait.missions.map((mission) => mission.key), ['MIS-3'], 'les lignes archivées quittent les deux copies')
    }
    assert.ok(reduits.some((next) => next.count === 2), 'le compte Done décroît du nombre archivé')

    // Le volet ouvert sur une mission archivée est refermé ; un updater rend null.
    const fermeture = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], count: 4, key: 'MIS-1' }))
      .some((next) => next === null)
    assert.equal(fermeture, true, 'le volet se referme sur la mission archivée')

    // Une seule relecture silencieuse de Done, sans attendre.
    const relues = fetchLot.appels.filter((appel) => appel.url === 'missions/api/list?done=1&refresh=1')
    assert.equal(relues.length, 1)
  } finally {
    fetchLot.rendre()
  }
})

test('le lot se compte au clic confirmé seulement, avec son nombre de clés', async () => {
  const fetchLot = fauxFetchLot(null)
  try {
    const { arbre } = monterDoneBatch(BATCH_DONE, { query: 'alpha' })
    const bouton = boutonLot(arbre())
    await bouton.props.onClick()
    const usageArme = fetchLot.appels.filter((appel) => appel.url === 'missions/api/usage')
    assert.equal(usageArme.length, 0, 'l’armement ne compte rien')

    await bouton.props.onClick()
    const usage = fetchLot.appels.filter((appel) => appel.url === 'missions/api/usage')
    assert.equal(usage.length, 1, 'un seul POST d’usage')
    assert.deepEqual(usage[0].body, { element: 'mission.archive.batch', detail: '2' })
  } finally {
    fetchLot.rendre()
  }
})

test('le bouton dit son état, sa note est une région de statut, et l’envoi le désactive', async () => {
  let resoudre
  const reponseLot = new Promise((resolve) => { resoudre = resolve })
  const vrai = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url) === 'missions/api/archive-batch') {
      return reponseLot.then(() => ({ ok: true, status: 200, json: async () => ({ archived: [], refused: [] }) }))
    }
    return { ok: true, status: 200, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { setters, arbre } = monterDoneBatch(BATCH_DONE, { query: 'alpha' })
    const bouton = boutonLot(arbre())
    await bouton.props.onClick()
    const arme = boutonLot(arbre())
    // La note est une région de statut, et le bouton armé reste actif.
    const notes = findAll(arbre(), 'p').filter((node) => node.props.role === 'status')
    assert.ok(notes.some((node) => /Click again to confirm/.test(textOf(node))))
    assert.equal(arme.props.disabled, false)

    // L'envoi en cours désactive le bouton et l'annonce.
    const envoi = bouton.props.onClick()
    const enCours = boutonLot(arbre())
    assert.equal(enCours.props.disabled, true, 'le bouton est inactif pendant l’envoi')
    assert.equal(enCours.props.title, 'Archiving…')
    assert.equal(enCours.props['aria-label'], 'Archiving…')
    assert.equal(enCours.props['aria-busy'], 'true')

    resoudre()
    await envoi
    assert.match(noteLot(setters).text, /Archived 0 mission folders/)
  } finally {
    globalThis.fetch = vrai
  }
})

test('un lot d’une seule archivée ne referme pas le volet d’une autre mission', async () => {
  const fetchLot = fauxFetchLot({
    reponse: {
      ok: true,
      status: 200,
      json: async () => ({
        archived: [{ key: 'MIS-1', folder: 'MIS-1', archived: 'missions/archives/MIS-1' }],
        refused: [],
      }),
    },
  })
  try {
    // Given : le volet montre une mission que le lot n'archive pas.
    const { setters, arbre } = monterDoneBatch(BATCH_DONE, { count: 4, selected: BATCH_DONE[2] })
    const bouton = boutonLot(arbre())

    // When : les deux clics du lot archivent une seule ligne.
    await bouton.props.onClick()
    await bouton.props.onClick()

    // Then : la sélection survit au geste de la liste.
    const fermetures = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], count: 4, key: 'MIS-3' }))
      .filter((next) => next === null)
    assert.equal(fermetures.length, 0, 'le volet garde une mission hors du lot')
  } finally {
    fetchLot.rendre()
  }
})


test('la carte et la tête du détail portent la pastille Local, et seulement pour un local', () => {
  const local = montrerWorkflows([workflowEntry({ local: true })], { tab: 'infos' })
  const carte = findAll(local.rendered, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  const pastilles = findAll(carte, 'span').filter((node) => node.props.className === 'wf-pick-local')
  assert.equal(pastilles.length, 1, 'la carte porte la pastille')
  assert.equal(textOf(pastilles[0]), 'Local')
  const tete = findAll(local.rendered, 'div').find((node) => node.props.className === 'wf-detail-head')
  assert.ok(tete, 'la tête du détail est rendue')
  assert.match(textOf(tete), /Local/, 'la tête du détail porte la pastille')

  const versionne = montrerWorkflows([workflowEntry({ local: false })]).rendered
  const carteVersionnee = findAll(versionne, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(findAll(carteVersionnee, 'span').filter((node) => node.props.className === 'wf-pick-local').length, 0)
  assert.match(regle('.wf-pick-local'), /color: #8250df/, 'la pastille locale a sa teinte, distincte du type')
  assert.match(regle('.wf-pick-summary'), /white-space: pre-line/)
  assert.match(regle('.wf-pick-summary'), /-webkit-line-clamp: 2/)
})

test('Informations rend la description en textarea et le versionnement en switch', () => {
  const { rendered, setters } = montrerWorkflows([workflowEntry({ local: false })], { tab: 'infos' })
  const description = findAll(rendered, 'textarea')[0]
  assert.ok(description, 'la description est un textarea')
  assert.ok(Number(description.props.rows) >= 3)
  assert.equal(description.props.maxLength, 280)

  const versionne = findAll(rendered, 'button').find((node) => node.props.role === 'switch')
  assert.ok(versionne, 'le switch est dans Informations')
  assert.equal(versionne.props['aria-checked'], 'true', 'versionné par défaut')

  const avant = setters.length
  versionne.props.onClick()
  const misesAJour = setters.slice(avant).filter((value) => typeof value === 'function')
  assert.ok(misesAJour.length, 'le basculement marque le brouillon')
  const bascule = misesAJour[0](modelOf(workflowEntry({ local: false })))
  assert.equal(bascule.local, true, 'décocher range en local')
  assert.notDeepEqual(bascule, modelOf(workflowEntry({ local: false })), 'le brouillon devient sale')

  const local = montrerWorkflows([workflowEntry({ local: true })], { tab: 'infos' }).rendered
  const switchLocal = findAll(local, 'button').find((node) => node.props.role === 'switch')
  assert.equal(switchLocal.props['aria-checked'], 'false', 'un local n’est pas coché versionné')
})

// ---------------------------------------------------------------------------
// L'arbre de l'onglet Missions : douze missions, un épic et une checklist.
// ---------------------------------------------------------------------------

const ARBRE_EPIC = { ...MISSION, key: 'MIS-2', title: 'Workflows skeleton', type: 'epic', state: 'in-progress', epic: null }
const ARBRE_LOT = ['MIS-201', 'MIS-202', 'MIS-203', 'MIS-204'].map((key, index) => ({
  ...MISSION,
  key,
  title: `Lot step ${index + 1}`,
  epic: 'MIS-2',
  state: ['in-progress', 'in-review', 'ready', 'in-progress'][index],
}))
const ARBRE_CHECK = { ...MISSION, key: 'MIS-206', title: 'Tab restore after reload', epic: null, state: 'in-review' }
const ARBRE_RESTE = [
  ['MIS-205', 'Mission list keyboard'],
  ['MIS-207', 'Cold checkout'],
  ['MIS-208', 'Usage ledger'],
  ['MIS-209', 'Repository scan'],
  ['MIS-210', 'Playbook reader'],
  ['MIS-211', 'Card extraction'],
].map(([key, title]) => ({ ...MISSION, key, title, epic: null }))
const ARBRE_MISSIONS = [ARBRE_EPIC, ...ARBRE_LOT, ARBRE_CHECK, ...ARBRE_RESTE]
const ARBRE_CHECKLISTS = {
  'MIS-206': {
    counts: { total: 5, checked: 3, partial: 0, open: 2 },
    lines: [
      { text: 'The session key still restores the tab', state: 'open' },
      { text: 'A session timeout is documented', state: 'checked' },
      { text: 'Session writes one journal line', state: 'checked' },
      { text: 'Session store is shared', state: 'checked' },
      { text: 'Keyboard shortcuts are tested', state: 'open' },
    ],
  },
}

/**
 * Le panneau monté sur l'onglet Missions, avec ses dix-huit états puis les deux
 * hooks de la vue : le curseur et l'aperçu. `noeud` rend l'arbre non résolu,
 * pour le rejouer avec une autre requête ou un autre curseur sans remonter le
 * panneau ; `arbre` le résout.
 */
function monterArbre({ query = '', filters = {}, checklists = ARBRE_CHECKLISTS, missions = ARBRE_MISSIONS } = {}) {
  const view = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const vide = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
  const etats = [
    EMPTY_BAR,
    view,
    'missions',
    query,
    { ...EMPTY_BAR.filters, ...filters },
    null,
    'default',
    null,
    EMPTY_BAR,
    vide,
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    null,
    'usage',
    { loading: true, data: null, error: null },
    checklists,
    // La couche d'infobulle, éteinte au repos.
    null,
    // Le curseur de l'arbre, seul état de la vue.
    null,
  ]
  const harness = charger(undefined, etats, memorySession())
  harness.api.apply(harness.ctx)
  const tree = harness.registered.main({})
  const vue = findAll(tree, 'MissionsView')[0]
  assert.ok(vue, 'la vue Missions est montée')

  const noeud = (patch = {}, vuePatch = {}) => {
    const brut = vue.fn({ ...vue.props, ...vuePatch })
    const wb = findAll(brut, 'Workbench')[0]
    assert.ok(wb, "l'arbre est monté")
    // Le curseur et la fiche sont des états : sans patch, le rendu part du
    // repos, ce qui garde un test indépendant du rendu précédent.
    return { ...wb, props: { ...wb.props, cursor: null, drawerOpen: false, ...patch } }
  }
  const arbre = (patch = {}, vuePatch = {}) => renderTree(noeud(patch, vuePatch))
  return { ...harness, tree, vue, noeud, arbre }
}

// La bande d'états : le nom et le nombre de chaque segment, dans l'ordre rendu.
function bandOf(rendu) {
  return findAll(rendu, 'button')
    .filter((node) => node.props.className === 'missions-band-seg')
    .map((node) => {
      const spans = findAll(node, 'span')
      return [textOf(spans[0]), textOf(spans[1])]
    })
}

test('les deux onglets montent le même arbre générique, jamais une carte', () => {
  // Un seul Workbench dans la source, monté une seule fois : le composant est
  // générique, il sert Missions et Done, et la carte de mission n'existe plus.
  assert.equal((SOURCE.match(/function Workbench\(/g) ?? []).length, 1)
  assert.equal((SOURCE.match(/h\(Workbench, \{/g) ?? []).length, 1)
  assert.doesNotMatch(SOURCE, /MissionCard/, 'la carte de mission a quitté le bundle')
  assert.doesNotMatch(SOURCE, /missions-card--mission/, 'sa coque aussi')

  const { arbre } = monterArbre()
  const rendu = arbre()

  // Aucune carte ne vient doubler l'arbre : la carte de mission n'existe plus.
  assert.deepEqual(findAll(rendu, 'MissionCard'), [])
  assert.deepEqual(findAll(rendu, 'Card'), [])
  const cartes = findAll(rendu, 'div').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-card'))
  assert.deepEqual(cartes, [])

  // Un seul niveau : douze missions à plat, aucun en-tête de groupe.
  const lignes = findAll(rendu, 'div').filter((node) => node.props.role === 'treeitem')
  assert.equal(lignes.length, 12, 'les douze missions sont dans la liste')
  assert.ok(lignes.every((node) => node.props['aria-level'] === 1), 'chaque ligne est un élément de premier niveau')
  assert.deepEqual(
    findAll(rendu, 'div').filter((node) => node.props.className === 'missions-wb-group'),
    [],
    'plus aucun groupe : l’épic est une référence, pas une section',
  )
  assert.equal(findAll(rendu, 'button').filter((node) => node.props['data-view'] !== undefined).length, 0)

  // Done monte le même arbre, plat, avec ses trois closes.
  const done = renderTree(monterDone().vue)
  const lignesDone = findAll(done, 'div').filter((node) => node.props.role === 'treeitem')
  assert.equal(lignesDone.length, 3, 'les trois closes sont dans l’arbre de Done')
  assert.ok(lignesDone.every((node) => node.props['aria-level'] === 1), 'Done ne groupe pas non plus')
  assert.deepEqual(
    findAll(done, 'div').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-card')),
    [],
    'aucune carte dans Done',
  )
})

test('la liste plate ne lit que les lignes qu’on lui donne', () => {
  const { noeud } = monterArbre()
  const rang = { type: 'span', fn: null, props: { className: 'spec-row' }, children: ['A custom row'] }
  const rendu = renderTree(noeud({
    groups: [{
      id: '',
      label: '',
      rows: [{ row: { id: 'row-1', key: 'row-1', title: 'A foreign row' }, kind: 'mission', anchors: [], hidden: 0 }],
    }],
    flat: true,
    query: '',
    filters: null,
    renderRow: () => rang,
  }))

  // Aucun champ de mission n'est lu : la ligne est celle du rendu fourni, telle
  // quelle, et la liste ne fabrique pas d'en-tête.
  assert.match(textOf(rendu), /A custom row/)
  assert.doesNotMatch(textOf(rendu), /MIS-/)
  assert.deepEqual(findAll(rendu, 'div').filter((node) => node.props.className === 'missions-wb-group'), [])
})

test('le champ est la barre de l’arbre et son compte nomme une famille, jamais un total', () => {
  const { arbre } = monterArbre({ query: '206' })
  const rendu = arbre()

  const champ = findAll(rendu, 'input').find((node) => node.props.type === 'search')
  assert.ok(champ, 'le champ de l’arbre est rendu')
  const colonne = findAll(rendu, 'div').find((node) => node.props.className === 'missions-wb-column')
  assert.ok(colonne, "la colonne de l'arbre est rendue")
  assert.ok(findAll(colonne, 'input').includes(champ), 'le champ vit dans la colonne de l’arbre')

  // La barre de l'ancienne liste ne double plus le champ.
  assert.deepEqual(findAll(rendu, 'label').filter((node) => node.props.className === 'missions-search'), [])
  assert.equal(textOf(findAll(rendu, 'span').find((node) => node.props.className === 'missions-wb-kbd')), '⌘K')

  // Une famille, un compte : la clé répond, le compte dit « 1 of 12 ».
  const compte = findAll(rendu, 'span').find((node) => node.props.className === 'missions-wb-count')
  assert.equal(textOf(compte), '1 of 12 · esc')

  // Échap vide la requête sans quitter l'arbre ni ouvrir quoi que ce soit.
  const efface = []
  const ouverts = []
  const vide = arbre({ query: 'abc', onQuery: (value) => efface.push(value) }, { onSelect: (...args) => ouverts.push(args) })
  vide.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(efface, [''])
  assert.deepEqual(ouverts, [])
})

test('⌘K met le focus dans le champ, la touche seule ne prend rien', () => {
  // Given: l'arbre monté, son effet de raccourci collecté.
  const { arbre, effects } = monterArbre()
  arbre()
  const ecoutes = new Map()
  const fauxDocument = {
    addEventListener: (type, callback) => { ecoutes.set(type, callback) },
    removeEventListener: (type) => { ecoutes.delete(type) },
  }
  const vraiDocument = globalThis.document
  globalThis.document = fauxDocument
  try {
    const raccourcis = effects.filter((effect) => /addEventListener\('keydown'/.test(String(effect.fn)) && /toLowerCase\(\) !== 'k'/.test(String(effect.fn)))
    assert.equal(raccourcis.length, 1, 'un seul effet arme ⌘K')

    // When: l'effet s'arme, comme au montage du composant.
    const retirer = raccourcis[0].fn()
    assert.equal(typeof retirer, 'function', 'le raccourci rend son désabonnement')
    const touche = ecoutes.get('keydown')
    assert.ok(touche, 'le raccourci écoute le document')

    // Then: avec un modificateur, la touche est prise à la page...
    let empeche = 0
    touche({ key: 'k', metaKey: true, preventDefault: () => { empeche += 1 } })
    assert.equal(empeche, 1, '⌘K prend la touche')
    touche({ key: 'K', ctrlKey: true, preventDefault: () => { empeche += 1 } })
    assert.equal(empeche, 2, 'Ctrl+K prend la touche, quelle que soit la casse')
    // ...sans modificateur ou sur une autre touche, elle reste à la page.
    touche({ key: 'k', preventDefault: () => { empeche += 1 } })
    assert.equal(empeche, 2, 'la touche seule ne prend rien')
    touche({ key: 'j', metaKey: true, preventDefault: () => { empeche += 1 } })
    assert.equal(empeche, 2, 'une autre touche modifiée ne prend rien')
    retirer()
    assert.equal(ecoutes.has('keydown'), false, 'le raccourci ne survit pas au composant')
  } finally {
    if (vraiDocument === undefined) delete globalThis.document
    else globalThis.document = vraiDocument
  }
})

test('la ligne active est annoncée par le champ focalisé, pas par l’arbre', () => {
  // Given: le curseur posé sur une mission, tel que le clavier le déplace.
  const { arbre } = monterArbre()

  // When: l'arbre est rendu.
  const rendu = arbre({ cursor: 'mission:MIS-206' })

  // Then: le champ porte la référence de la ligne active, vers un nœud qui
  // existe ; le conteneur de l'arbre, lui, ne la porte plus.
  const champ = findAll(rendu, 'input').find((node) => node.props.type === 'search')
  assert.equal(champ.props['aria-activedescendant'], 'missions-wb-mission-MIS-206')
  const arbreDiv = findAll(rendu, 'div').find((node) => node.props.role === 'tree')
  assert.ok(arbreDiv, "l'arbre est rendu")
  assert.equal(arbreDiv.props['aria-activedescendant'], undefined, "l'arbre ne porte pas l'annonce")
  const ligne = findAll(rendu, 'div').find((node) => node.props.id === champ.props['aria-activedescendant'])
  assert.ok(ligne, 'la référence désigne une ligne rendue')
  assert.equal(ligne.props.role, 'treeitem', 'la ligne annoncée est un élément d’arbre')

  // Sans curseur, aucune ligne n'est annoncée.
  const repos = findAll(arbre({ cursor: null }), 'input').find((node) => node.props.type === 'search')
  assert.equal(repos.props['aria-activedescendant'], undefined)
})

test('une clé ou une ligne de checklist trouve sa mission, deux ancres au plus', () => {
  const { arbre } = monterArbre()

  // « 206 » : la clé sans son préfixe, et rien d'autre.
  const cle = arbre({ query: '206' })
  const lignesCle = findAll(cle, 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(lignesCle.length, 1)
  assert.match(textOf(lignesCle[0]), /MIS-206/)

  // « session » : la ligne de checklist porte la mission, avec son ancre et ses
  // comptes. Trois lignes répondent, deux sont montrées, la troisième est « +1 ».
  const session = arbre({ query: 'session' })
  const ligne = findAll(session, 'div').find((node) => node.props.className === 'missions-tree-row')
  assert.ok(ligne, 'la mission de la ligne trouvée est dans l’arbre')
  assert.match(textOf(ligne), /MIS-206/)
  const ancres = findAll(ligne, 'div').filter((node) => node.props.className === 'missions-tree-anchor')
  assert.equal(ancres.length, 2)
  assert.match(textOf(ancres[0]), /The session key still restores the tab/)
  assert.match(textOf(ligne), /checklist 3 \/ 5/)
  assert.match(textOf(findAll(ligne, 'div').find((node) => node.props.className === 'missions-tree-overflow')), /\+2/)
})

test('une requête ne fait plus d’un épic un résultat : la liste reste plate', () => {
  const { arbre } = monterArbre({ query: 'workflows' })
  const rendu = arbre()

  // « workflows » ne répond que par le titre de la mission épic : pas de
  // groupe, pas d'entrée de lot, pas de compte d'épic.
  const lignes = findAll(rendu, 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(lignes.length, 1, 'une seule mission répond')
  assert.match(textOf(lignes[0]), /MIS-2/)
  assert.deepEqual(
    findAll(rendu, 'div').filter((node) => node.props.className === 'missions-wb-group'),
    [],
    'aucun groupe de lot n’est rendu',
  )
  const compte = findAll(rendu, 'span').find((node) => node.props.className === 'missions-wb-count')
  assert.equal(textOf(compte), '1 of 12 · esc')
})

test('la colonne d’épic montre la clé courte, ou une cellule vide', () => {
  // Given les missions du lot sous l'épic tel que les trackers le composent,
  // et un épic dont la clé n'est pas elle-même dans la liste (le cas Jira).
  const composees = [
    ...ARBRE_MISSIONS.map((mission) => (
      mission.epic === 'MIS-2' ? { ...mission, epic: 'MIS-2 · Workflows skeleton' } : mission
    )),
    { ...MISSION, key: 'MIS-212', title: 'Theme checklist', epic: 'MIS-6 · Theme v1' },
  ]
  const { arbre } = monterArbre({ missions: composees })

  // When la liste est rendue.
  const rendu = arbre()
  const ligne = (cle) => findAll(rendu, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(cle))
  const ref = (cle) => findAll(ligne(cle), 'span').find((span) => span.props.className === 'missions-tree-epic-ref')

  // Then la colonne ne garde que la clé courte : le titre reste dans le groupe,
  // et le curseur annonce déjà cette clé.
  assert.equal(textOf(ref('MIS-201')), 'MIS-2')
  assert.equal(textOf(ref('MIS-212')), 'MIS-6')
  assert.doesNotMatch(textOf(ligne('MIS-201')), /Workflows skeleton/)

  // Then une mission sans épic garde sa cellule, vide : la colonne ne se décale
  // pas d'une ligne à l'autre.
  assert.ok(ref('MIS-205'), 'la cellule existe même vide')
  assert.equal(textOf(ref('MIS-205')), '')

  // Then la clé garde sa teinte tertiaire, sa police mono et sa largeur fixe.
  const colonne = regle('.missions-tree-epic-ref')
  assert.match(colonne, /width: 52px/)
  assert.match(colonne, /color: var\(--dsw-alias-label-tertiary/)
  assert.match(colonne, /font-family: var\(--dsw-font-mono/)
  assert.match(colonne, /text-overflow: ellipsis/)
})

test('une valeur d’épic sans séparateur s’affiche une fois, sans clé inventée', () => {
  // Given le lot rangé sous une valeur d'épic sans séparateur (Jira sans summary).
  const simples = ARBRE_MISSIONS.map((mission) => (
    mission.epic === 'MIS-2' ? { ...mission, epic: 'SO-483' } : mission
  ))
  const { arbre } = monterArbre({ missions: simples })

  // When la liste est rendue.
  const rendu = arbre()
  const ligne = findAll(rendu, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('SO-483'))
  assert.ok(ligne, 'la mission du lot est rendue')

  // Then la valeur paraît une seule fois : ni titre, ni clé en double.
  assert.equal(textOf(ligne).split('SO-483').length - 1, 1)
})

test('une ligne dit ses points, et rien quand la mission n’en porte pas', () => {
  // Given trois missions : cinq points, un point, aucun point.
  const liste = [
    { ...MISSION, key: 'MIS-401', title: 'Cinq points', points: 5 },
    { ...MISSION, key: 'MIS-402', title: 'Un point', points: 1 },
    { ...MISSION, key: 'MIS-403', title: 'Sans point', points: null },
  ]
  const { arbre } = monterArbre({ missions: liste })

  // When la liste plate est rendue.
  const rendu = arbre()
  const ligne = (cle) => findAll(rendu, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(cle))
  const suffixe = (cle) => findAll(ligne(cle), 'span').find((span) => span.props.className === 'missions-tree-points')

  // Then les points se lisent en texte, au pluriel de la ligne de Done.
  assert.equal(textOf(suffixe('MIS-401')), '5 pts')
  assert.equal(textOf(suffixe('MIS-402')), '1 pt')
  assert.equal(textOf(ligne('MIS-401')).split(' pts').length - 1, 1, 'le suffixe n’est pas doublé')

  // Then une mission sans points ne porte aucun suffixe : ni « null pts »,
  // ni « 0 pts ».
  assert.equal(suffixe('MIS-403'), undefined, 'aucun nœud de points sans points')
  assert.doesNotMatch(textOf(ligne('MIS-403')), /\d+ pt/)
})

test('la ligne lit ses points entre la priorité et la clé', () => {
  // Given deux missions de l'onglet, l'une à cinq points, l'autre sans point.
  const liste = [
    { ...MISSION, key: 'MIS-431', title: 'Cinq points', points: 5 },
    { ...MISSION, key: 'MIS-432', title: 'Sans point', points: null },
  ]
  const { arbre } = monterArbre({ missions: liste })

  // When la liste plate est rendue.
  const rendu = arbre()
  const rangs = (cle) => findAll(rendu, 'div')
    .find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(cle))
    .children.map((node) => node?.props?.className)

  // Then les points se lisent entre la priorité et la clé, dans l'ordre où la
  // liste se trie.
  const avecPoints = rangs('MIS-431')
  assert.ok(avecPoints.indexOf('missions-tree-prio') < avecPoints.indexOf('missions-tree-points'), 'la priorité précède les points')
  assert.ok(avecPoints.indexOf('missions-tree-points') < avecPoints.indexOf('missions-tree-key'), 'les points précèdent la clé')
  assert.deepEqual(avecPoints.slice(0, 3), ['missions-tree-prio', 'missions-tree-points', 'missions-tree-key'])

  // Then sans point, la clé suit la priorité : aucune cellule vide ne
  // s'intercale.
  const sansPoints = rangs('MIS-432')
  assert.deepEqual(sansPoints.slice(0, 2), ['missions-tree-prio', 'missions-tree-key'])
  assert.equal(sansPoints.includes('missions-tree-points'), false, 'aucun nœud de points sans point')
})

test('la ligne épinglée et bloquée garde l’ordre de ses cellules', () => {
  // Given une mission de l'onglet, épinglée, bloquée et porteuse de points.
  const liste = [{ ...MISSION, key: 'MIS-441', title: 'Épinglée', pinned: true, blocked: true, points: 3 }]
  const { arbre } = monterArbre({ missions: liste })

  // When la ligne est rendue.
  const ligne = findAll(arbre(), 'div').find((node) => node.props.className === 'missions-tree-row')
  assert.ok(ligne, 'la ligne est rendue')

  // Then l'ordre des cellules reste priorité, punaise, points, clé, épic, titre,
  // blocked, âge : la punaise reste une préférence locale, collée à la priorité.
  assert.deepEqual(ligne.children.map((node) => node?.props?.className), [
    'missions-tree-prio',
    'missions-tree-pin',
    'missions-tree-points',
    'missions-tree-key',
    'missions-tree-epic-ref',
    'missions-tree-title',
    'missions-tree-blocked',
    'missions-tree-age',
  ])
})

test('la priorité de la ligne parvient au lecteur d’écran', () => {
  // Given deux missions de l'onglet, l'une de priorité haute, l'autre sans
  // priorité connue.
  const liste = [
    { ...MISSION, key: 'MIS-411', title: 'Priorité haute', priority: 'high' },
    { ...MISSION, key: 'MIS-412', title: 'Sans priorité', priority: null },
  ]
  const { arbre } = monterArbre({ missions: liste })

  // When la liste plate est rendue.
  const rendu = arbre()
  const ligne = (cle) => findAll(rendu, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(cle))
  const conteneur = (cle) => findAll(ligne(cle), 'span').find((span) => span.props.className === 'missions-tree-prio')
  const repere = (cle) => findAll(ligne(cle), 'span').find((span) => span.props.className === 'missions-prio')

  // Then le conteneur du repère ne cache plus le niveau au lecteur d'écran.
  assert.equal(conteneur('MIS-411').props['aria-hidden'], undefined, 'le niveau n’est plus masqué')
  assert.equal(conteneur('MIS-412').props['aria-hidden'], undefined)

  // Then le repère porte son nom et son infobulle, comme sur la carte.
  assert.equal(repere('MIS-411').props.role, 'img')
  assert.equal(repere('MIS-411').props['aria-label'], 'Priority: High')
  assert.equal(repere('MIS-411').props.title, 'Priority: High')
  assert.equal(repere('MIS-412').props['aria-label'], 'No priority')
  assert.equal(repere('MIS-412').props.title, 'No priority')
})

test('une mission épinglée porte sa punaise et passe devant, sous une requête aussi', () => {
  // Given trois missions, dont une épinglée et priorités inverses.
  const liste = [
    { ...MISSION, key: 'MIS-301', title: 'Alpha one', priority: 'low', pinned: true },
    { ...MISSION, key: 'MIS-302', title: 'Bravo', priority: 'normal', pinned: false },
    { ...MISSION, key: 'MIS-303', title: 'Alpha two', priority: 'urgent', pinned: false },
  ]
  const { arbre } = monterArbre({ missions: liste })
  const cles = (rendu) => findAll(rendu, 'div')
    .filter((node) => node.props.className === 'missions-tree-row')
    .map((node) => textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-tree-key')))

  // Then l'épingle passe devant l'urgence du tri.
  assert.deepEqual(cles(arbre()), ['MIS-301', 'MIS-303', 'MIS-302'])

  // Then sous une requête qui trouve l'épingle et une autre mission, l'épingle
  // reste devant : l'ordre est appliqué aux lignes trouvées, pas seulement au repos.
  assert.deepEqual(cles(arbre({ query: 'alpha' })), ['MIS-301', 'MIS-303'])

  // Then seule la ligne épinglée porte la punaise, décorative et non cliquable.
  const ligne = findAll(arbre(), 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('MIS-301'))
  const pin = findAll(ligne, 'svg').find((node) => node.props.className === 'missions-tree-pin')
  assert.ok(pin, 'la ligne épinglée porte sa punaise')
  assert.equal(pin.props['aria-label'], 'Pinned')
  assert.equal(pin.props.focusable, 'false')
  assert.equal(pin.props.onClick, undefined, 'la punaise ne prend pas le clic de la ligne')
  const autre = findAll(arbre(), 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('MIS-303'))
  assert.deepEqual(findAll(autre, 'svg').filter((node) => node.props.className === 'missions-tree-pin'), [])
})

test('le pied compte les missions ouvertes, sans note de groupe', () => {
  const { arbre } = monterArbre()
  const pied = findAll(arbre(), 'div').find((node) => node.props.className === 'missions-wb-foot')
  assert.ok(pied, 'le pied est rendu')
  assert.match(textOf(pied), /12 open/)
  assert.doesNotMatch(textOf(pied), /Group by Epic/)
})

test('les flèches déplacent le surlignage sans ouvrir, Entrée ouvre', () => {
  const { noeud, arbre } = monterArbre()
  const deplacements = []
  const noter = (entry) => deplacements.push(entry.id)
  const ouverts = []
  const noterOuverture = (...args) => ouverts.push(args)

  const repos = renderTree(noeud({ onCursor: noter, onActivate: noterOuverture }))
  repos.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.deepEqual(deplacements, ['mission:MIS-2'], 'la liste plate commence par la première mission')

  const suivant = renderTree(noeud({ cursor: 'mission:MIS-2', onCursor: noter, onActivate: noterOuverture }))
  suivant.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.equal(deplacements[1], 'mission:MIS-201')

  const retour = renderTree(noeud({ cursor: 'mission:MIS-201', onCursor: noter, onActivate: noterOuverture }))
  retour.props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
  assert.equal(deplacements[2], 'mission:MIS-2')
  // Aucune flèche ne pose l'ancien curseur de lot : il n'existe plus.
  assert.ok(deplacements.every((id) => id.startsWith('mission:') || id.startsWith('action:')))

  // Les flèches ne montent pas la fiche : elles déplacent le surlignage seul.
  assert.deepEqual(ouverts, [], 'surligner n’ouvre pas')

  // Entrée, elle, ouvre la mission surlignée, depuis la ligne.
  const entrees = []
  const arbreEntree = arbre({ cursor: 'mission:MIS-201' }, { onSelect: (mission, from) => entrees.push([mission.key, from]) })
  arbreEntree.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(entrees, [['MIS-201', 'row']])
})

test('un clic sur une ligne l’ouvre et la surligne', () => {
  // Given l'arbre monté, l'ouverture du panneau espionnée.
  const { arbre, setters } = monterArbre()
  const ouverts = []
  const rendu = arbre({}, { onSelect: (mission, from) => ouverts.push([mission.key, from]) })
  const ligne = findAll(rendu, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('MIS-206'))
  assert.ok(ligne, 'la ligne de la mission est rendue')

  // When le clic tombe sur la ligne.
  ligne.props.onClick()

  // Then le curseur suit le clic et la fiche s'ouvre sur la mission de la ligne :
  // le clic ouvre, il ne retient plus le geste pour l'aperçu.
  assert.equal(setters[0], 'mission:MIS-206', 'le clic déplace le surlignage')
  assert.equal(setters.length, 1, 'le clic ne pose plus d’aperçu')
  assert.deepEqual(ouverts, [['MIS-206', 'row']], 'le clic monte la fiche')
})

test('les actions passent avant les missions et se déclenchent au clavier', () => {
  const { arbre, noeud } = monterArbre()

  const declare = arbre({ query: 'declare' })
  const actions = findAll(declare, 'button').filter((node) => node.props.className === 'missions-wb-action')
  assert.deepEqual(actions.map(textOf), ['Declare a mission', 'Declare from a tracker key'])

  // Elles sont rendues avant les missions, et aucune mission ne répond.
  // « key » trouve les deux actions et une ligne de checklist : les deux blocs
  // sont rendus, les actions d'abord.
  const deux = arbre({ query: 'key' })
  const blocs = findAll(deux, 'div').filter((node) => ['missions-wb-actions', 'missions-wb-rows missions-wb-rows--flat'].includes(node.props.className))
  assert.equal(blocs[0].props.className, 'missions-wb-actions', 'les actions passent avant la liste')
  assert.equal(blocs[1].props.className, 'missions-wb-rows missions-wb-rows--flat', 'la liste suit, à plat')
  assert.ok(findAll(blocs[1], 'div').some((node) => node.props.className === 'missions-tree-row'), 'la liste porte ses lignes')
  assert.deepEqual(findAll(declare, 'div').filter((node) => node.props.className === 'missions-wb-group'), [],
    'plus de groupe : la liste est plate même quand une action répond')
  assert.equal(findAll(declare, 'div').filter((node) => node.props.className === 'missions-tree-row').length, 0)
  assert.equal(
    textOf(findAll(declare, 'span').find((node) => node.props.className === 'missions-wb-count')),
    '0 of 12 · 2 actions · esc',
  )

  // Une action ne se montre que si elle correspond : la requête d'un épic n'en
  // offre aucune, et le repos non plus.
  assert.equal(findAll(arbre({ query: 'workflows' }), 'button').filter((node) => node.props.className === 'missions-wb-action').length, 0)
  assert.equal(findAll(arbre(), 'button').filter((node) => node.props.className === 'missions-wb-action').length, 0)

  // Le surlignage descend jusqu'aux actions, et Entrée déclenche celle qui est
  // surlignée : aucune fiche ne s'interpose.
  const captures = []
  const surActions = renderTree(noeud({ query: 'declare', onCursor: (entry) => captures.push(entry) }))
  surActions.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.equal(captures[0].kind, 'action')

  const declenchees = []
  const surAction = renderTree(noeud({
    query: 'declare',
    cursor: 'action:declare-mission',
    onAction: (action, entry) => declenchees.push([action.id, entry.kind]),
  }))
  assert.equal(findAll(surAction, 'aside').length, 0, 'aucun volet ne tient la place')
  surAction.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(declenchees, [['declare-mission', 'action']])
})

test('au repos, la bande compte les missions du portefeuille', () => {
  // Given la fixture de douze missions, une prête et deux en revue.
  const { arbre } = monterArbre()

  // When la vue rend la bande, sans requête ni filtre.
  const bande = bandOf(arbre())

  // Then les trois états du workflow gardent leur ordre et leurs comptes.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '9'],
    ['in review', '2'],
  ])
})

test('une requête par titre réduit la bande au compte qu’elle montre', () => {
  // Given la fixture de douze missions.
  const { arbre } = monterArbre()

  // When la requête ne garde que « Workflows skeleton ».
  const bande = bandOf(arbre({}, { query: 'workflows' }))

  // Then seule la mission en cours entre dans la bande, les autres à zéro.
  assert.deepEqual(bande, [
    ['ready', '0'],
    ['in progress', '1'],
    ['in review', '0'],
  ])
})

test('une mission trouvée par sa checklist compte dans la bande', () => {
  // Given la fixture dont la checklist de MIS-206 porte « session key ».
  const { arbre } = monterArbre()

  // When la requête ne correspond qu'à cette ligne de checklist.
  const bande = bandOf(arbre({}, { query: 'session' }))

  // Then sa mission, en revue, entre dans la bande.
  assert.deepEqual(bande, [
    ['ready', '0'],
    ['in progress', '0'],
    ['in review', '1'],
  ])
})

test('un filtre d’épopée réduit la bande aux missions qu’il montre', () => {
  // Given la fixture et les quatre lots qui portent l'épic MIS-2.
  const { arbre } = monterArbre()

  // When la vue rend la bande sous le filtre d'épopée MIS-2.
  const bande = bandOf(arbre({}, { filters: { epic: 'MIS-2' } }))

  // Then la bande somme les quatre missions du lot, pas l'épic qui les porte.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '2'],
    ['in review', '1'],
  ])
})

test('un état que les filtres excluent reste affiché à zéro', () => {
  // Given la fixture et le filtre de type « epic ».
  const { arbre } = monterArbre()

  // When la vue rend la bande sous ce filtre.
  const bande = bandOf(arbre({}, { filters: { type: 'epic' } }))

  // Then les trois segments gardent leur nom et leur ordre, l'épic comptée seule.
  assert.deepEqual(bande, [
    ['ready', '0'],
    ['in progress', '1'],
    ['in review', '0'],
  ])
})

test('sélectionner des états laisse les comptes de la bande intacts', () => {
  // Given la fixture, montée avec deux états sélectionnés.
  const { arbre } = monterArbre({ filters: { state: ['ready', 'in-review'] } })

  // When la vue rend la bande sous cette sélection.
  const bande = bandOf(arbre())

  // Then ses segments comptent le portefeuille, et Clear retrouve le repos.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '9'],
    ['in review', '2'],
  ])
  assert.deepEqual(bandOf(arbre({}, { filters: EMPTY_BAR.filters })), bandOf(arbre()))
})

test('une mission dont l’état n’est pas du workflow compte dans « unknown state »', () => {
  // Given la fixture plus une mission que le tracker n'a pas su classer.
  const inconnue = { ...ARBRE_EPIC, key: 'MIS-999', title: 'État inconnu', state: null }
  const { arbre } = monterArbre({ missions: [...ARBRE_MISSIONS, inconnue] })

  // When la vue rend la bande.
  const bande = bandOf(arbre())

  // Then son segment la compte, comme la liste la montre.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '9'],
    ['in review', '2'],
    ['unknown state', '1'],
  ])
})

test('l’arbre tient dans la largeur et ses titres sont ellipsés', () => {
  const colonne = regle('.missions-wb-column')
  assert.match(colonne, /min-width: 0/)

  // L'indentation de l'arbre est de 12 px, une ligne de titre ne se coupe pas.
  assert.match(regle('.missions-tree-row'), /margin-left: 12px/)
  const titre = regle('.missions-tree-title')
  assert.match(titre, /text-overflow: ellipsis/)
  assert.match(titre, /white-space: nowrap/)

  // La peau papier reste lisible : la référence d'épic prend la teinte du thème.
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-tree-epic-ref,/)
  // Plus aucune règle ne nomme l'épic d'autrefois.
  assert.doesNotMatch(SOURCE, /\.missions-tree-epic-name/)
  assert.doesNotMatch(SOURCE, /\.missions-tree-epic \{/)
})

test('au repos, la grille du workbench n’a qu’une colonne', () => {
  // Given la grille du workbench et l'onglet Missions monté au repos.
  const grille = regle('.missions-workbench')
  const { arbre } = monterArbre()
  const rendu = arbre()

  // Then une seule piste, pleine largeur : le workbench ne porte pas de moitié
  // droite, son volet vit à côté de lui, dans le panneau (MIS-11).
  assert.match(grille, /grid-template-columns: minmax\(0, 1fr\)/)
  assert.doesNotMatch(grille, /minmax\(340px, 1fr\)/, 'la liste ne partage plus la largeur')
  assert.doesNotMatch(SOURCE, /data-preview/, 'plus de grille à deux colonnes selon l’aperçu')
  assert.doesNotMatch(SOURCE, /data-drawer/, 'le workbench ne se replie plus à l’ouverture d’une fiche')

  // Then l'arbre n'a ni fiche ni aperçu : aucun aside monté.
  assert.equal(findAll(rendu, 'aside').length, 0)
  assert.equal(findAll(rendu, 'MissionDrawer').length, 0)

  // Then plus de bascule sous 900 px : une colonne est déjà le seul cas.
  assert.doesNotMatch(SOURCE, /@media \(max-width: 900px\) \{\s*\n\s*\.missions-workbench/)
  assert.doesNotMatch(SOURCE, /@media \(max-width: 900px\) \{\s*\n\s*\.missions-panel\[data-skin="paper"\] \.missions-wb-column/)
})

test('les filtres vivent dans la colonne, sous le champ et au-dessus de la bande', () => {
  const { vue } = monterArbre()
  const rendu = renderTree(vue)

  const colonne = findAll(rendu, 'div').find((node) => node.props.className === 'missions-wb-column')
  assert.ok(colonne, 'la colonne est rendue')
  const filtres = findAll(colonne, 'div').find((node) => node.props.className === 'missions-wb-filters')
  assert.ok(filtres, 'la barre de filtres est dans la colonne')
  const rang = (classe) => colonne.children.findIndex((node) => node?.props?.className === classe)
  assert.ok(rang('missions-wb-field') < rang('missions-wb-filters'), 'les filtres passent sous le champ')
  assert.ok(rang('missions-wb-filters') < rang('missions-band'), 'les filtres passent au-dessus de la bande')

  // Les mêmes filtres, mêmes libellés : la barre du dessus n'en garde aucun.
  const libelles = findAll(filtres, 'span')
    .filter((node) => node.props.className === 'missions-select-label')
    .map(textOf)
  assert.deepEqual(libelles, ['Type', 'Epic', 'Repository', 'Priority'])
  // L'ordre est fixe : plus aucun select de tri dans la barre.
  assert.deepEqual(findAll(filtres, 'select'), [], 'la barre ne porte plus de select de tri')
  assert.doesNotMatch(textOf(filtres), /Sort/)
  assert.match(textOf(filtres), /Priority/)
  assert.match(textOf(filtres), /Missing/)

  const toolbar = findAll(rendu, 'div').find((node) => node.props.className === 'missions-toolbar')
  assert.ok(toolbar, 'la barre du dessus reste')
  assert.match(textOf(toolbar), /Outline/)
  assert.ok(findAll(toolbar, 'button').some((node) => node.props['aria-label'] === 'Refresh'), 'Refresh reste au-dessus')
  assert.equal(findAll(toolbar, 'div').filter((node) => node.props.className === 'missions-filters').length, 0)
  assert.deepEqual(findAll(toolbar, 'select'), [], 'aucun filtre ne reste au-dessus du workbench')
})

test('les lignes de mission sont aérées et séparées par un filet', () => {
  const ligne = regle('.missions-tree-row')
  assert.match(ligne, /min-height: 38px/)
  assert.match(ligne, /box-sizing: border-box/)
  // Le filet sépare deux lignes voisines : ni avant la première, ni après la dernière.
  assert.match(SOURCE, /\.missions-wb-row \+ \.missions-wb-row > \.missions-tree-row \{ border-top: 1px solid/)

  const { arbre } = monterArbre()
  const groupe = findAll(arbre(), 'div').find((node) => /missions-wb-rows/.test(String(node.props.className ?? '')) && node.children.length > 1)
  assert.ok(groupe, 'un groupe porte au moins deux missions')
  assert.ok(groupe.children.every((node) => node?.props?.className === 'missions-wb-row'), 'chaque rang est une ligne voisine')
})

test('la ligne garde sa hauteur et ses titres une fois les points ajoutés', () => {
  // Then la classe des points suit la facture de l'âge : discrète, tabulaire,
  // insécable, et pas plus grosse que lui.
  const points = regle('.missions-tree-points')
  assert.match(points, /flex: none/)
  assert.match(points, /font-variant-numeric: tabular-nums/)
  assert.match(points, /white-space: nowrap/)
  assert.match(points, /font-size: 9\.5px/)

  // Then sous 900 px, le texte se resserre au lieu de pousser le titre.
  const compact = SOURCE.slice(SOURCE.indexOf('@media (max-width: 900px)'))
  assert.match(compact.slice(0, compact.indexOf('\n}')), /\.missions-tree-points \{ font-size: 9px; \}/)

  // Then la peau papier nomme la même teinte que l'âge.
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-tree-points/)

  // Then la ligne garde ses 38 px, et son titre son ellipse.
  assert.match(regle('.missions-tree-row'), /min-height: 38px/)
  assert.match(regle('.missions-tree-title'), /min-width: 0/)
  assert.match(regle('.missions-tree-title'), /text-overflow: ellipsis/)

  // Then dans la ligne, les points passent avant l'âge, une seule fois.
  const { arbre } = monterArbre({ missions: [{ ...MISSION, key: 'MIS-421', title: 'Ligne dense', points: 3 }] })
  const ligne = findAll(arbre(), 'div').find((node) => node.props.className === 'missions-tree-row')
  const rangs = ligne.children.map((node) => node?.props?.className)
  assert.equal(rangs.filter((classe) => classe === 'missions-tree-points').length, 1)
  assert.ok(rangs.indexOf('missions-tree-points') < rangs.indexOf('missions-tree-age'), 'les points passent avant l’âge')
})

test('les missions épinglées gardent le haut de la liste quand elle défile', () => {
  // La feuille : le bloc se colle au haut de la zone qui défile, et la peau
  // papier lui donne sa page opaque pour couvrir les rangs qui passent dessous.
  const collant = regle('.missions-wb-pins')
  assert.match(collant, /position: sticky/)
  assert.match(collant, /top: 0/)
  assert.match(collant, /z-index: 2/)
  // La bande se détache du reste de la liste : elle porte son propre air sous
  // les épinglées, une règle plus marquée que les séparateurs de rangs et une
  // ombre douce, au lieu de se fondre dans la première ligne du dessous.
  assert.match(collant, /padding-bottom: 8px/, 'la bande garde son air sous les épinglées')
  assert.match(collant, /border-bottom: 1px solid var\(--dsw-alias-border-l2/, 'une règle plus marquée ferme la bande')
  assert.match(collant, /box-shadow: 0 8px 10px -10px/, 'la bande se soulève de la liste')
  assert.doesNotMatch(SOURCE, /\.missions-wb-pins \.missions-tree-row:last-child/, 'la bande ne se fond plus dans les séparateurs de rangs')
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-wb-pins \{ background: var\(--skin-page\); border-bottom: 1\.5px solid var\(--skin-ink\); box-shadow: none; \}/)

  // La zone qui défile n'a pas d'air en haut : cet air (2 px) est une marge
  // hors du défilement, sinon les rangs passent dans la bande au-dessus du
  // bloc collant.
  const zone = regle('.missions-wb-tree')
  assert.match(zone, /margin-top: 2px/, 'l’air du haut reste hors de la zone qui défile')
  assert.match(zone, /padding: 0 6px 10px/, 'la zone qui défile commence à ras du bloc')
  assert.doesNotMatch(zone, /padding: 2px/, 'aucun rang ne défile au-dessus de la bande')

  // Sans épingle, aucun bloc : la liste reste une seule colonne de rangs.
  const sans = monterArbre()
  assert.deepEqual(
    findAll(sans.arbre(), 'div').filter((node) => node.props.className === 'missions-wb-pins'),
    [],
    'aucun bloc collant sans épingle',
  )

  // Avec une épingle, le bloc ouvre la liste et ne porte qu'elle.
  const missions = [{ ...MISSION, key: 'MIS-1', title: 'Ticket épinglé', pinned: true }, ...ARBRE_RESTE]
  const { arbre } = monterArbre({ missions })
  const rendu = arbre()
  const blocs = findAll(rendu, 'div').filter((node) => node.props.className === 'missions-wb-pins')
  assert.equal(blocs.length, 1, 'un seul bloc collant')
  const dedans = findAll(blocs[0], 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(dedans.length, 1, 'le bloc ne porte que les épinglées')
  assert.match(textOf(dedans[0]), /MIS-1/)
  assert.equal(dedans[0].props.role, 'treeitem', 'la ligne reste un élément de la liste')
  assert.equal(dedans[0].props['data-pinned'], 'true')
  const liste = findAll(rendu, 'div').find((node) => String(node.props.className ?? '').includes('missions-wb-rows--flat'))
  assert.ok(liste, 'la liste plate est rendue')
  assert.equal(liste.children[0].props.className, 'missions-wb-pins', 'le bloc passe avant les autres rangs')
})

test('ouvrir une mission monte sa fiche dans le volet de l’onglet, sans second panneau', () => {
  // Given l'onglet Missions monté sur une mission choisie.
  const { tree } = monterVolet(ARBRE_CHECK)

  // Then la fiche est un seul aside, de la famille du volet de Done : le même
  // composant, la même largeur, et plus de rendu en ligne dans l'arbre.
  const asides = findAll(tree, 'aside')
  assert.equal(asides.length, 1, 'un seul volet de détail')
  const fiche = asides[0]
  assert.match(fiche.props.className, /(^|\s)missions-drawer(\s|$)/)
  assert.equal(fiche.props['aria-label'], `Mission ${ARBRE_CHECK.key}`)
  assert.equal(fiche.props['data-inline'], undefined, 'la fiche n’est plus rendue dans l’arbre')

  // Then elle porte la fiche entière : ses onglets, son titre, ses gestes.
  assert.equal(findAll(fiche, 'div').filter((node) => node.props.className === 'missions-drawer-tabs').length, 1)
  assert.equal(findAll(fiche, 'h2').length, 1)
  assert.equal(textOf(findAll(fiche, 'h2')[0]), ARBRE_CHECK.title)

  // Then l'arbre, lui, garde sa colonne et ses lignes, sans moitié droite.
  const { workbench } = monterVolet(ARBRE_CHECK)
  const colonne = findAll(workbench, 'div').find((node) => node.props.className === 'missions-wb-column')
  assert.ok(colonne, 'la colonne de l’arbre reste')
  assert.equal(findAll(colonne, 'div').filter((node) => node.props.className === 'missions-tree-row').length > 0, true)
  assert.equal(findAll(workbench, 'aside').length, 0, 'l’arbre ne rend aucun volet')
})

test('au repos, l’onglet Missions monte sa liste et son volet vide', () => {
  // Given l'onglet Missions monté sans sélection.
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions'])

  // Then la liste est seule à porter des lignes, la fiche ne se monte pas, et
  // le volet vide reprend la place du volet de Done (MIS-11).
  assert.equal(findAll(tree, 'MissionDrawer').length, 0)
  const asides = findAll(tree, 'aside')
  assert.equal(asides.length, 1)
  assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')
  assert.equal(textOf(asides[0]), 'Select a mission to see its details and act on it.')
  const restes = findAll(tree, 'div').filter((node) => /missions-wb-preview/.test(String(node.props.className ?? '')))
  assert.deepEqual(restes, [])

  // Then le corps passe avant le volet, et garde la largeur restante.
  const contenu = findAll(tree, 'div').find((node) => node.props.className === 'missions-content')
  const enfants = contenu.children.filter((enfant) => enfant !== null && enfant !== undefined)
  assert.equal(enfants.length, 2)
  assert.equal(enfants[0].props.className, 'missions-body')
  assert.equal(enfants[1].props.className, 'missions-drawer missions-drawer--empty')

  // Then l'arbre rend ses lignes dans une grille à une piste.
  const rendu = renderTree(findAll(tree, 'MissionsView')[0])
  assert.ok(findAll(rendu, 'div').filter((node) => node.props.className === 'missions-tree-row').length > 0)
  assert.match(regle('.missions-workbench'), /grid-template-columns: minmax\(0, 1fr\)/)
})

test('la fiche garde la largeur du volet Done, 380 px et 404 px en papier', () => {
  // Given le volet de détail et celui de Done : une seule et même classe.
  const volet = regle('.missions-drawer')

  // Then la fiche prend la largeur du volet, pas la moitié de l'onglet.
  assert.match(volet, /flex: none/)
  assert.match(volet, /width: 380px/)
  assert.match(volet, /max-width: 46%/)
  assert.doesNotMatch(volet, /width: 50%/, 'la fiche ne prend pas la moitié')

  // Then la peau papier élargit les deux volets de la même façon.
  assert.match(
    SOURCE,
    /\.missions-panel\[data-skin="paper"\] \.missions-drawer \{ position: relative; width: 404px; max-width: 46%;/,
  )

  // Then volet fermé, la même largeur lui reste et le corps prend le reste :
  // le volet vide reprend la place de la fiche (MIS-11).
  assert.match(regle('.missions-content'), /display: flex/)
  assert.match(regle('.missions-body'), /flex: 1/)
  assert.match(regle('.missions-body'), /min-width: 0/)
  assert.match(regle('.missions-drawer--empty'), /justify-content: center/)
  assert.match(regle('.missions-drawer--empty'), /border-left: 1px dashed/)
})

test('la fiche se ferme par sa croix, et Échap ne vide pas la requête tant qu’elle est ouverte', () => {
  // Given le volet monté par le panneau, avec la croix espionnée.
  const fermetures = []
  const { tree } = monterVolet(ARBRE_CHECK, { onClose: () => fermetures.push('close') })
  const croix = findAll(tree, 'button').find((node) => node.props.className === 'missions-drawer-close')
  assert.ok(croix, 'la croix du volet est montée')

  // When la croix est cliquée.
  croix.props.onClick()

  // Then le volet demande sa fermeture, la fiche ne se referme pas seule.
  assert.deepEqual(fermetures, ['close'])

  // Then Échap rend d'abord la fermeture au volet : la requête reste posée.
  const { arbre } = monterArbre()
  const efface = []
  const ouverte = arbre({ query: '20', onQuery: (value) => efface.push(value), drawerOpen: true })
  ouverte.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(efface, [], 'Échap est au volet, pas au champ')

  // Then le volet fermé, le même Échap vide la requête et la liste reprend la
  // largeur : plus aucun aside.
  const fermee = arbre({ query: '20', onQuery: (value) => efface.push(value), drawerOpen: false })
  fermee.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(efface, [''])
  assert.equal(findAll(fermee, 'aside').length, 0)
})

/**
 * Le tiroir de création, monté comme le panneau le monte : l'onglet Missions
 * ouvert et `creating` vrai. Le panneau consomme ses vingt états, le tiroir les
 * siens — le même ordre à chaque rendu, donc les setters retombent juste.
 */
const CREATE_OPTIONS = {
  status: 'to-refine',
  defaultPriority: 'normal',
  trackers: [
    { id: 'mis', name: 'Missions board', tracker: 'github', types: ['bug', 'story'], priorities: ['urgent', 'high', 'normal', 'low'] },
    { id: 'leg', name: 'Legacy board', tracker: 'github', types: ['bug', 'story'], priorities: ['urgent', 'high', 'normal', 'low'] },
  ],
  repositories: [
    { id: 'missions', name: 'Workspace missions', repo: '~/projects/missions' },
    { id: 'legacy', name: 'Legacy', repo: '~/projects/legacy' },
  ],
}

const CREATE_MISSION = {
  key: 'MIS-42',
  project: 'missions',
  projectName: 'Workspace missions',
  title: 'Créer une mission',
  state: 'to-refine',
  type: 'story',
  priority: 'high',
  updatedAt: '2026-11-14T10:00:00Z',
}

function etatsCreation({ title = '', description = '', epic = '', options = CREATE_OPTIONS } = {}) {
  const vide = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
  return [
    EMPTY_BAR,
    { loading: false, missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w', count: 0 },
    'missions',
    '',
    { ...EMPTY_BAR.filters },
    null,
    'default',
    null,
    EMPTY_BAR,
    vide,
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    null,
    'usage',
    { loading: true, data: null, error: null },
    null,
    true,
    // La couche d'infobulle, éteinte au repos, puis la pastille de Tasks.
    null,
    null,
    // Le tiroir : options lues, board et dépôt choisis, puis le formulaire.
    options,
    null,
    'mis',
    'missions',
    title,
    description,
    'story',
    'normal',
    epic,
    [{ id: '1', label: 'MIS-1 · Fondations' }],
    false,
    null,
    false,
    null,
    null,
  ]
}

function monterCreation(reglages = {}) {
  const etats = etatsCreation(reglages)
  const charge = charger(undefined, [...etats])
  charge.api.apply(charge.ctx)
  const monter = () => {
    const rendu = charge.registered.main({})
    const noeud = findAll(rendu, 'MissionCreateDrawer')[0]
    assert.ok(noeud, 'le panneau monte le tiroir de création')
    return noeud
  }
  const node = monter()
  const close = []
  const created = []
  const inner = renderTree({ ...node, props: {
    ...node.props,
    onClose: () => close.push('close'),
    // Le vrai rappel du panneau suit : c'est lui qui relit la liste.
    onCreated: (value) => { created.push(value); node.props.onCreated(value) },
  } })
  const rerendre = () => {
    charge.resetHooks()
    charge.queue.length = 0
    charge.queue.push(...etats)
    return renderTree(monter())
  }
  return { ...charge, node, inner, close, created, rerendre, etats }
}

test('le bouton « Create a mission » vit dans la barre des Missions seulement', () => {
  const { api, ctx, registered } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions'])
  api.apply(ctx)
  const vue = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(vue, 'la vue Missions est montée')

  const clique = []
  const avec = renderTree({ ...vue, props: { ...vue.props, onNew: () => clique.push('new') } })
  const bouton = findAll(avec, 'button').find((node) => node.props['aria-label'] === 'Create a mission')
  assert.ok(bouton, 'le bouton porte son nom accessible')
  assert.equal(bouton.props['data-tip'], 'Create a mission')
  assert.equal(bouton.props.disabled, undefined)
  bouton.props.onClick()
  assert.deepEqual(clique, ['new'])

  // Done et le Dashboard ne passent pas la prop : aucune vue ne crée par accident.
  const sans = renderTree({ ...vue, props: { ...vue.props, onNew: null } })
  assert.equal(findAll(sans, 'button').some((node) => node.props['aria-label'] === 'Create a mission'), false)
  assert.equal((SOURCE.match(/onNew: /g) ?? []).length, 1, 'un seul onglet passe le geste')
})

test('le tiroir montre les sept champs et les deux lignes du serveur', () => {
  const { inner, close, effects } = monterCreation()
  const labels = findAll(inner, 'label')
    .filter((node) => node.props.className === 'wf-field')
    .map((node) => textOf(node.children[0]))
  assert.deepEqual(labels, ['Project', 'Repository', 'Title', 'Description', 'Type', 'Priority', 'Epic'])
  const texte = textOf(inner)
  assert.match(texte, /Status/)
  assert.match(texte, /to-refine/)
  assert.match(texte, /Assigned to me/)
  assert.match(texte, /No epic/)
  assert.match(texte, /MIS-1 · Fondations/)

  const create = findAll(inner, 'button').find((node) => textOf(node) === 'Create')
  assert.equal(create.props.disabled, true, 'titre vide : Créer est désactivé')
  // Même forcé, le formulaire vide ne part pas : aucun POST n'est émis.
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url) => { appels.push(String(url)); throw new Error('fetch inattendu') }
  try {
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.deepEqual(appels, [])
  } finally {
    globalThis.fetch = vraiFetch
  }
  const annuler = findAll(inner, 'button').find((node) => textOf(node) === 'Cancel')
  annuler.props.onClick()
  assert.deepEqual(close, ['close'])

  // Échap ferme : l'effet du tiroir écoute la touche.
  const vraiDocument = globalThis.document
  const listeners = {}
  globalThis.document = { addEventListener: (name, fn) => { listeners[name] = fn }, removeEventListener: () => {} }
  try {
    const escape = effects.find((effect) => String(effect.fn).includes("'Escape'") && /onClose/.test(String(effect.fn)))
    assert.ok(escape, 'le tiroir écoute Échap')
    escape.fn()
    listeners.keydown({ key: 'Escape' })
    assert.deepEqual(close, ['close', 'close'])
  } finally {
    globalThis.document = vraiDocument
  }
})

test('changer de board recharge ses listes et remet l’epic à « No epic »', () => {
  const { inner, setters, rerendre } = monterCreation({ epic: '1' })

  const board = findAll(inner, 'select').find((node) => node.props['aria-label'] === 'Project')
  board.props.onChange({ target: { value: 'leg' } })
  assert.ok(setters.includes('leg'), 'la board choisie est posée')
  assert.ok(setters.includes(''), 'l’epic revient à « No epic »')

  const apres = rerendre()
  const boardApres = findAll(apres, 'select').find((node) => node.props['aria-label'] === 'Project')
  assert.equal(boardApres.props.value, 'leg')
  const epicApres = findAll(apres, 'select').find((node) => node.props['aria-label'] === 'Epic')
  assert.equal(epicApres.props.value, '')
  // L'effet des épics ne part qu'une fois une board choisie, et la nomme.
  assert.match(SOURCE, /if \(!trackerId\) return undefined/)
  assert.match(SOURCE, /CREATE_EPICS_URL\}\?tracker=\$\{encodeURIComponent\(trackerId\)\}/)
})

test('créer envoie le canonique une seule fois, puis relit la liste et ouvre la ligne', async () => {
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const cible = String(url)
    appels.push({ url: cible, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (cible === 'missions/api/create') {
      return { ok: true, status: 201, json: async () => CREATE_MISSION }
    }
    if (cible === 'missions/api/list?refresh=1') {
      return { ok: true, json: async () => ({ missions: [CREATE_MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    throw new Error(`appel inattendu : ${cible}`)
  }
  try {
    const { inner, setters, created } = monterCreation({ title: 'Créer une mission', description: 'Le formulaire.', epic: '1' })
    const form = findAll(inner, 'form')[0]
    form.props.onSubmit({ preventDefault() {} })
    form.props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))

    assert.equal(appels.filter((appel) => appel.method === 'POST').length, 1, 'un double clic ne crée qu’une mission')
    assert.deepEqual(appels[0], {
      url: 'missions/api/create',
      method: 'POST',
      body: { tracker: 'mis', project: 'missions', title: 'Créer une mission', description: 'Le formulaire.', type: 'story', priority: 'normal', epic: '1' },
    })
    assert.equal(appels[1].url, 'missions/api/list?refresh=1', 'la liste est relue avant tout détail')
    assert.deepEqual(created, [CREATE_MISSION])
    assert.deepEqual(setters.at(-1), CREATE_MISSION, 'la mission créée est sélectionnée par sa clé')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un refus affiche son message, garde la saisie et n’ouvre aucun tiroir', async () => {
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({ error: 'GitHub: validation failed' }) })
  try {
    const { inner, setters, created, rerendre } = monterCreation({ title: 'Créer une mission' })
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))

    assert.deepEqual(created, [])
    assert.ok(setters.includes('GitHub: validation failed'))
    const apres = rerendre()
    assert.match(textOf(apres), /GitHub: validation failed/)
    assert.equal(findAll(apres, 'input').find((node) => node.props['aria-label'] === 'Title').props.value, 'Créer une mission')
    assert.equal(findAll(apres, 'button').find((node) => textOf(node) === 'Create').props.disabled, false)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un avertissement de création se lit, puis la ligne s’ouvre sur fermeture', async () => {
  const avertissement = 'the issue was created, but its mission folder could not be written: EACCES'
  const appels = []
  const vraiFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const cible = String(url)
    appels.push({ url: cible, method: init.method ?? 'GET' })
    if (cible === 'missions/api/create') {
      return { ok: true, status: 201, json: async () => ({ ...CREATE_MISSION, warning: avertissement }) }
    }
    if (cible === 'missions/api/list?refresh=1') {
      return { ok: true, json: async () => ({ missions: [CREATE_MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    throw new Error(`appel inattendu : ${cible}`)
  }
  try {
    // Given le tiroir monté, dont la création répond 201 avec un avertissement.
    const montage = monterCreation({ title: 'Créer une mission' })
    findAll(montage.inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))

    // Then aucune ligne ne s'ouvre, et l'avertissement est l'état du tiroir.
    assert.deepEqual(montage.created, [], 'aucune ligne ouverte tant que l’avertissement est affiché')
    const etat = montage.setters.filter((value) => value && typeof value === 'object' && 'warning' in value).at(-1)
    assert.match(etat.warning, new RegExp(avertissement.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    // Then le formulaire rendu gèle et dit ce qui n'a pas été écrit.
    const etats = montage.etats
    etats[etats.length - 1] = etat
    montage.resetHooks()
    montage.queue.length = 0
    montage.queue.push(...etats)
    const apres = renderTree(findAll(montage.registered.main({}), 'MissionCreateDrawer')[0])
    assert.match(textOf(apres), /its mission folder could not be written/)
    assert.equal(findAll(apres, 'button').some((node) => textOf(node) === 'Create'), false, 'le formulaire ne peut plus être rejoué')
    assert.equal(findAll(apres, 'input').find((node) => node.props['aria-label'] === 'Title').props.disabled, true)

    // When on ferme.
    findAll(apres, 'button').find((node) => textOf(node) === 'Close').props.onClick()
    await new Promise((done) => setTimeout(done, 10))

    // Then la ligne créée est relue, sans avoir rejoué la création.
    assert.equal(appels.filter((appel) => appel.method === 'POST').length, 1, 'un seul POST de création')
    assert.ok(appels.some((appel) => appel.url === 'missions/api/list?refresh=1'), 'la liste est relue à la fermeture')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('une réponse de liste périmée ne retire pas la ligne créée', async () => {
  const vraiFetch = globalThis.fetch
  let liberer = null
  const retenue = new Promise((resolve) => { liberer = resolve })
  let lectures = 0
  globalThis.fetch = async (url, init = {}) => {
    const cible = String(url)
    if (cible === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
    if (cible === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
    if (cible === 'missions/api/create') return { ok: true, status: 201, json: async () => CREATE_MISSION }
    if (cible === 'missions/api/list' || cible === 'missions/api/list?refresh=1') {
      lectures += 1
      // La première lecture, celle du montage, reste en vol : elle répond la
      // page d'avant la création quand le test la libère.
      if (lectures === 1) {
        await retenue
        return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
      }
      return { ok: true, json: async () => ({ missions: [CREATE_MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    throw new Error(`appel inattendu : ${cible}`)
  }
  try {
    // Given un panneau monté dont la lecture de liste est retenue
    const { inner, setters, effects, created } = monterCreation({ title: 'Créer une mission' })
    const montage = effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()'))
    montage.fn()
    await new Promise((done) => setTimeout(done, 0))
    assert.equal(lectures, 1, 'la lecture de montage est en vol')

    // When la création répond, puis la liste rafraîchie porte la clé
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))
    assert.deepEqual(created, [CREATE_MISSION])

    // Then la réponse périmée arrive sans retirer la ligne, et le tiroir reste
    // ouvert : la lecture neuve garde la main sur la vue.
    liberer()
    await new Promise((done) => setTimeout(done, 10))
    const vue = vuesPubliees(setters, vueSansReponse()).at(-1)
    assert.deepEqual(vue.missions.map((mission) => mission.key), ['MIS-42'])
    assert.deepEqual(setters.at(-1), CREATE_MISSION, 'le tiroir reste ouvert sur la ligne créée')
  } finally {
    globalThis.fetch = vraiFetch
  }
})

/* Infobulles : une couche au panneau, un `data-tip` par geste muet, pas de title. */

/** Un déclencheur factice : le harnais n'a pas de DOM, la couche ne lit que
 * `closest`, `getAttribute`, `matches`, `isConnected` et le rectangle. */
function declencheurFactice({
  nom = 'Refresh',
  rect = { top: 120, left: 40, width: 34, height: 34 },
  focusMatches = () => true,
  ...over
} = {}) {
  const declencheur = {
    getAttribute: (attribut) => (attribut === 'data-tip' ? nom : null),
    getBoundingClientRect: () => ({ ...rect }),
    matches: () => true,
    isConnected: true,
    contains: (noeud) => noeud === declencheur,
    ...over,
  }
  return {
    declencheur,
    cible: {
      closest: (selecteur) => (selecteur === '[data-tip]' ? declencheur : null),
      matches: focusMatches,
    },
  }
}

/** Le panneau monté sur la liste, prêt à recevoir ses événements. */
function panneauPourInfobulle() {
  const charge = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions', '', { ...EMPTY_BAR.filters }])
  charge.api.apply(charge.ctx)
  return { ...charge, panneau: charge.registered.main({}) }
}

test('une seule infobulle, montée à la racine du panneau et éteinte au repos', () => {
  // Given le panneau monté sur la liste, rien de survolé
  const tree = monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions', '', { ...EMPTY_BAR.filters }])

  // When on cherche la couche d'infobulle
  const couches = findAll(tree, 'div').filter((node) => node.props.role === 'tooltip')
  const panneau = findAll(tree, 'div').find((node) => node.props.className === 'missions-panel')

  // Then une seule, enfant de la racine, et invisible
  assert.equal(couches.length, 1, 'une seule couche, toujours la même')
  assert.ok(panneau.children.includes(couches[0]), 'la couche est enfant de la racine du panneau')
  assert.equal(couches[0].props['data-shown'], 'false', 'aucune infobulle au repos')
  assert.equal(couches[0].props['aria-hidden'], 'true')
  assert.equal(textOf(couches[0]), '')
  // Aucun portail : la couche reste dans le composant qui la déclare.
  assert.doesNotMatch(SOURCE, /createPortal/)
  assert.doesNotMatch(SOURCE, /document\.body/)
  assert.doesNotMatch(SOURCE, /@deepseek-ai\/dsh-client-ui-primitives/)
})

test('chaque bouton à icône seule, dans tous les volets, est nommé par un data-tip', () => {
  // Given les huit arbres qui portent un bouton sans texte visible
  const arbres = [
    monter([EMPTY_BAR, dashboardView(DASH_MISSIONS), 'missions', '', { ...EMPTY_BAR.filters }]),
    monterVolet({ ...MISSION, state: 'in-review', translations: TRANSLATIONS, updatedAt: MISSION.updated }).tree,
    monterVolet({ ...MISSION, url: null, updatedAt: MISSION.updated }).tree,
    monterVoletCloture().tree,
    monterVoletArchive().tree,
    monterCreation({}).inner,
    montrerRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN)).inner,
    voletDepot(REPO_SCAN.repositories[1]).inner,
  ]

  // When on parcourt chaque bouton muet
  let muets = 0
  for (const arbre of arbres) {
    for (const bouton of findAll(arbre, 'button')) {
      if (textOf(bouton).trim() !== '') continue
      muets += 1
      // Then il est nommé par l'infobulle, jamais par le title natif
      assert.equal(bouton.props.title, undefined, `${nomDuGeste(bouton)} ne porte plus de title natif`)
      const nom = infobulleDe(arbre, bouton)
      assert.equal(typeof nom, 'string', `${nomDuGeste(bouton)} porte une infobulle`)
      assert.notEqual(nom.trim(), '')
    }
  }
  assert.ok(muets >= 15, 'l’inventaire monte bien tous les gestes muets des volets')
})

test('l’inventaire couvre les vingt-cinq gestes muets, y compris ceux de l’éditeur de workflow', () => {
  // La fiche en comptait dix-neuf : la bascule « Bring … into … » du worktree,
  // icône seule elle aussi, manquait à l'appel, la validation des collègues est
  // arrivée avec la revue, l'envoi du worktree avec MIS-119, la validation
  // de la mission avec MIS-125 et la revue à l’aveugle avec MIS-136.
  // Given le bundle livré
  // Then il porte un déclencheur par geste muet, et les quatre croix muettes
  assert.equal((SOURCE.match(/'data-tip':/g) ?? []).length, 25, 'vingt-cinq déclencheurs, un par geste muet')
  assert.equal(
    (SOURCE.match(/className: 'missions-drawer-close'[^}]*'data-tip': 'Close'/g) ?? []).length,
    3,
    'volet mission, création et dépôt : la croix porte son infobulle',
  )
})

test('l’éditeur de workflow nomme ses deux boutons à icône seule', () => {
  // Given l'éditeur ouvert sur le graphe, un arc par ligne
  const graphe = montrerWorkflows([workflowEntry()], { tab: 'graphe' }).rendered

  // When on lit le geste qui retire un arc
  const retirer = findAll(graphe, 'button').find((node) => node.props.className === 'wf-arc-del')

  // Then il porte son nom accessible et son infobulle, sans title
  assert.ok(retirer, 'le graphe rend le retrait d’arc')
  assert.equal(nomDuGeste(retirer), 'Supprimer l’arc')
  assert.equal(infobulleDe(graphe, retirer), 'Supprimer l’arc')
  assert.equal(retirer.props.title, undefined, 'plus de title natif')

  // Given la création ouverte sur son formulaire
  const creation = montrerWorkflows([workflowEntry()], { tab: 'infos', creating: true }).rendered

  // When on lit la croix du tiroir
  const fermer = findAll(creation, 'button').find((node) => node.props.className === 'missions-drawer-close')

  // Then elle dit ce qu'elle ferme, et rien d'autre
  assert.ok(fermer, 'la création rend sa croix')
  assert.equal(nomDuGeste(fermer), 'Fermer la création')
  assert.equal(infobulleDe(creation, fermer), 'Fermer la création')
  assert.equal(fermer.props.title, undefined, 'plus de title natif')
})

test('un geste désactivé dit pourquoi dans le conteneur qui porte son infobulle', () => {
  // Given une mission sans branche : le bouton de session est désactivé
  const sansBranche = monterVolet({ ...MISSION, branch: null, base: null, updatedAt: MISSION.updated }).tree

  // When on lit le geste de session
  const session = boutonSession(sansBranche)
  const conteneur = conteneurDe(sansBranche, session)

  // Then le motif de la désactivation vit dans le conteneur, seul à recevoir
  // le pointeur, et le bouton garde son nom accessible
  assert.ok(conteneur, 'le geste désactivable vit dans son conteneur')
  assert.equal(conteneur.props.className, 'missions-tip-anchor')
  assert.equal(conteneur.props['data-tip'], 'branch is not declared, set it below or in the mission folder')
  assert.equal(session.props['data-tip'], undefined, 'le bouton cède l’infobulle à son conteneur')
  assert.equal(session.props.title, undefined)
  assert.equal(session.props.disabled, true)
  assert.equal(nomDuGeste(session), 'Start a session — exécution', 'le nom accessible ne bouge pas')
  assert.equal(session.props['aria-describedby'], 'missions-session-blocked', 'la note reste celle du verrou')

  // Cas symétrique : le geste « No tracker link », désactivé en dur.
  const sansTracker = monterVolet({ ...MISSION, url: null, updatedAt: MISSION.updated }).tree
  const sansLien = boutonGeste(sansTracker, 'No tracker link')
  assert.ok(sansLien, 'le geste sans lien est rendu')
  assert.equal(sansLien.props.disabled, true)
  assert.equal(nomDuGeste(sansLien), 'No tracker link')
  assert.equal(infobulleDe(sansTracker, sansLien), 'No tracker link')
})

test('un geste que le blocage peut désarmer dit pourquoi dans son conteneur, au pied des dépôts', () => {
  // Given un worktree dont le principal est hors du dépôt
  const worktree = REPO_SCAN.repositories[2]
  const scan = {
    ...REPO_SCAN,
    repositories: [{ ...worktree, name: 'dehors', main: { name: null, path: '/Users/moi/ailleurs/missions' } }],
  }
  const { inner: liste } = montrerRepositories(scanReady(scan), null, memorySession(WORKTREES_SHOWN))

  // When on lit la bascule désarmée
  const bascule = findAll(liste, 'button').find((button) => button.props.className === 'missions-repo-main')

  // Then son conteneur dit pourquoi, là où le bouton désactivé ne reçoit rien
  assert.ok(bascule, 'le worktree porte sa bascule')
  assert.equal(bascule.props.disabled, true)
  assert.equal(infobulleDe(liste, bascule), 'outside the workspace root : /Users/moi/ailleurs/missions')

  // Given la liste pendant un geste : la ligne active travaille
  const { api, ctx, registered } = charger(undefined, [
    ...repositoriesStates(scanReady(REPO_SCAN), null),
    { name: 'missions-gh20', state: 'running', message: 'Removing missions-gh20…' },
  ], memorySession(WORKTREES_SHOWN))
  api.apply(ctx)
  const active = renderTree(findAll(registered.main({}), 'RepositoriesView')[0])
  const retirer = findAll(active, 'button').find((button) => button.props.className === 'missions-repo-remove')

  // Then le bouton désactivé garde son conteneur, qui seul reçoit le pointeur
  assert.ok(retirer, 'la ligne active porte sa corbeille')
  assert.equal(retirer.props.disabled, true)
  assert.equal(infobulleDe(active, retirer), 'Remove missions-gh20 (gh-20-hover) — its branch is kept')

  // Given un dépôt dont le détail est en cours de lecture
  const chargement = voletSquash(REPO_SCAN.repositories[1], { detail: { loading: true, data: null, error: null } }).inner

  // When on lit « Squash »
  const squash = boutonSquash(chargement)

  // Then son motif de désactivation est lisible, même désactivé
  assert.equal(squash.props.disabled, true)
  assert.ok(conteneurDe(chargement, squash), '« Squash » vit dans son conteneur')
  assert.equal(infobulleDe(chargement, squash), 'Reading the repository…')
})

test('la racine du panneau arme le survol', async () => {
  // Given le panneau monté sur la liste
  const { panneau, setters } = panneauPourInfobulle()

  // Then les écouteurs du pointeur sont posés sur la racine, pas sur chaque bouton
  for (const nom of ['onPointerOver', 'onPointerOut', 'onPointerDown']) {
    assert.equal(typeof panneau.props[nom], 'function', `la racine écoute ${nom}`)
  }

  const { declencheur, cible } = declencheurFactice()

  // When le pointeur entre dans le déclencheur
  panneau.props.onPointerOver({ target: cible })

  // Then l'infobulle attend son délai, puis lit le nom du déclencheur
  assert.equal(setters.length, 0, 'le survol n’ouvre pas tout de suite')
  await new Promise((done) => setTimeout(done, 160))
  assert.equal(setters.at(-1).text, 'Refresh', 'le survol ouvre l’infobulle')
  assert.deepEqual(setters.at(-1).trigger, { top: 120, left: 40, width: 34, height: 34 })

  // When le pointeur bouge dans le déclencheur
  panneau.props.onPointerOut({ target: cible, relatedTarget: declencheur })
  // Then la bulle reste
  assert.equal(setters.at(-1).text, 'Refresh', 'un mouvement dans le déclencheur ne referme pas')

  // When le pointeur sort vers l'extérieur
  panneau.props.onPointerOut({ target: cible, relatedTarget: null })
  // Then la bulle se referme
  assert.equal(setters.at(-1), null, 'sortir referme')

  // When un clic tombe sur la racine, bulle ouverte
  panneau.props.onPointerOver({ target: cible })
  await new Promise((done) => setTimeout(done, 160))
  panneau.props.onPointerDown()
  // Then le clic referme avant que le geste ne déplace le panneau
  assert.equal(setters.at(-1), null, 'un clic referme')

  // When le pointeur entre dans une zone sans geste, bulle ouverte
  panneau.props.onPointerOver({ target: cible })
  panneau.props.onPointerOver({ target: { closest: () => null } })
  // Then la bulle ne survit pas hors de son déclencheur
  assert.equal(setters.at(-1), null, 'hors de tout geste, la bulle se referme')
})

test('la racine du panneau arme le focus et Échap', () => {
  // Given le panneau monté et un déclencheur atteint au clavier
  const { panneau, setters, effects } = panneauPourInfobulle()

  // Then les écouteurs du focus sont posés sur la racine
  for (const nom of ['onFocusIn', 'onFocusOut']) {
    assert.equal(typeof panneau.props[nom], 'function', `la racine écoute ${nom}`)
  }

  const { cible } = declencheurFactice()

  // When le focus arrive au clavier
  panneau.props.onFocusIn({ target: cible })
  // Then l'infobulle s'ouvre sans attendre
  assert.equal(setters.at(-1).text, 'Refresh', 'le focus ouvre sans délai')

  // When le focus sort de la racine
  panneau.props.onFocusOut({ target: cible, relatedTarget: null })
  // Then la bulle se referme
  assert.equal(setters.at(-1), null)

  // When un clic pose le focus sur un bouton, qui n'est alors pas `:focus-visible`
  const souris = declencheurFactice({ focusMatches: () => false })
  panneau.props.onFocusIn({ target: souris.cible })
  // Then rien ne s'ouvre : le clic n'appelle pas d'infobulle
  assert.equal(setters.at(-1), null, 'le focus d’un clic n’ouvre rien')

  // When le focus clavier entre dans un bouton enveloppé : le conteneur qui
  // porte `data-tip` est un `span` qui ne matche jamais `:focus-visible`, mais
  // c'est le bouton focalisé qui décide
  const enveloppe = declencheurFactice({ matches: () => false, focusMatches: () => true })
  panneau.props.onFocusIn({ target: enveloppe.cible })
  // Then l'infobulle s'ouvre quand même
  assert.equal(setters.at(-1).text, 'Refresh', 'le bouton focalisé décide, pas le conteneur')

  // When Échap tombe sur le document, bulle ouverte au clavier
  assert.match(SOURCE, /const TIP_DELAY = 120/)
  const ecoutes = new Map()
  const vraiDocument = globalThis.document
  globalThis.document = {
    addEventListener: (type, callback) => { ecoutes.set(type, callback) },
    removeEventListener: (type) => { ecoutes.delete(type) },
  }
  try {
    const touche = effects.find((effect) => /addEventListener\('keydown'/.test(String(effect.fn)) && /dropTip/.test(String(effect.fn)))
    assert.ok(touche, 'Échap est armé pour la couche')
    panneau.props.onFocusIn({ target: cible })
    const retirer = touche.fn()
    ecoutes.get('keydown')({ key: 'Escape' })
    // Then la touche referme sans déplacer le focus
    assert.equal(setters.at(-1), null, 'Échap referme')
    retirer()
    assert.equal(ecoutes.has('keydown'), false, 'la touche ne survit pas au panneau')
  } finally {
    globalThis.document = vraiDocument
  }
})

test('un déclencheur démonté n’ouvre pas d’infobulle', async () => {
  // Given un déclencheur que le survol a quitté, puis que le panneau a démonté
  const { panneau, setters } = panneauPourInfobulle()
  const { cible } = declencheurFactice({ isConnected: false })

  // When le pointeur entre puis attend le délai
  panneau.props.onPointerOver({ target: cible })
  await new Promise((done) => setTimeout(done, 160))

  // Then rien ne s'ouvre : un nœud détaché n'a pas de boîte où se poser
  assert.equal(setters.length, 0, 'un déclencheur détaché n’ouvre rien')
})

test('la couche se pose depuis le rectangle du déclencheur, jamais au jugé', () => {
  // Given le bundle livré
  // When on lit l'effet de placement
  // Then il passe par la fonction pure, avec les boîtes mesurées du panneau et
  // de la couche, et la couche reste inerte sous le pointeur
  assert.match(SOURCE, /const placed = placeTooltip\(tip\.trigger, panel\.getBoundingClientRect\(\), layer\.getBoundingClientRect\(\), TIP_GAP\)/)
  assert.match(regle('.missions-tip'), /pointer-events: none/)
})

test('la couche a sa règle dans les deux thèmes, sans couleur en dur', () => {
  // Given les règles du bundle
  // When on lit la règle de la couche
  // Then elle se pose en absolu, au-dessus du contenu, et ne prend pas le pointeur
  const base = regle('.missions-tip')
  assert.match(base, /position: absolute/)
  assert.match(base, /z-index: 40/)
  assert.match(regle('.missions-tip[data-shown="true"]'), /opacity: 1/)
  assert.match(regle('.missions-tip-anchor'), /display: inline-flex/)
  // La face rendue par `placeTooltip` est consommée par la feuille.
  assert.match(regle('.missions-tip[data-side="top"]'), /transform-origin: 50% 100%/)
  assert.match(regle('.missions-tip[data-side="bottom"]'), /transform-origin: 50% 0/)
  // Aucune couleur en dur : les deux thèmes passent par leurs variables.
  assert.doesNotMatch(base, /#[0-9a-fA-F]{3,6}\b/)
  assert.match(base, /var\(--dsw-alias-border-l2/)
  const papier = regle('.missions-panel[data-skin="paper"] .missions-tip')
  assert.match(papier, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(papier, /background: var\(--skin-page-2\)/)
  // Le thème sombre ne réécrit que l'ombre.
  assert.match(SOURCE, /:root\[data-ds-dark-theme\] \.missions-tip,\s+body\[data-ds-dark-theme\] \.missions-tip \{/)
  // Les transitions se coupent pour qui les refuse.
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{\s*\.missions-tip \{ transition: none; \}/)
})

test('la peau papier dessine la pastille du switch en shuriken à quatre lames', () => {
  // Given les règles papier de la pastille et de son trou
  const pastille = regleDePeau('.missions-panel[data-skin="paper"] .missions-switch-thumb')
  const trou = regleDePeau('.missions-panel[data-skin="paper"] .missions-switch-thumb::after')

  // When la forme et le trou se lisent
  // Then la pastille est l'étoile à quatre lames de la maquette, à l'encre
  assert.match(pastille, /clip-path: polygon\(50% 0%, 72\.6% 27\.4%, 100% 50%, 72\.6% 72\.6%, 50% 100%, 27\.4% 72\.6%, 0% 50%, 27\.4% 27\.4%\)/)
  assert.match(pastille, /background: var\(--skin-ink\)/)
  // Le rond de 12 px et son ombre ont quitté la pastille : la forme porte le sens
  assert.match(pastille, /border-radius: 0/)
  assert.match(pastille, /box-shadow: none/)
  // Le trou central est un rond de 4 px, peint par un pseudo-élément centré
  assert.match(trou, /width: 4px/)
  assert.match(trou, /height: 4px/)
  assert.match(trou, /border-radius: 50%/)
  assert.match(trou, /inset: 0/)
  assert.match(trou, /margin: auto/)
})

test('le switch papier ne peint qu’avec les tokens du thème', () => {
  // Given chaque règle papier qui touche le switch
  const selecteurs = [
    '.missions-panel[data-skin="paper"] .missions-switch',
    '.missions-panel[data-skin="paper"] .missions-switch-track',
    '.missions-panel[data-skin="paper"] .missions-switch-thumb',
    '.missions-panel[data-skin="paper"] .missions-switch-thumb::after',
    '.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-track',
    '.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-thumb',
    '.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-thumb::after',
    '.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-track',
    '.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-thumb::after',
  ]

  // When les corps de ces règles sont lus
  const corps = selecteurs.map((selecteur) => regleDePeau(selecteur))

  // Then aucune ne porte de couleur en dur : ni hexadécimal, ni fonction
  for (const [index, texte] of corps.entries()) {
    assert.doesNotMatch(texte, /#[0-9a-fA-F]{3,8}\b/, `couleur en dur dans ${selecteurs[index]}`)
    assert.doesNotMatch(texte, /\b(?:rgb|rgba|hsl|hsla)\(/, `couleur en dur dans ${selecteurs[index]}`)
  }
  // et chaque teinte posée vient d'un token --skin- du thème
  for (const [index, texte] of corps.entries()) {
    for (const [, valeur] of texte.matchAll(/(?:background|border|border-color|color):\s*([^;]+);/g)) {
      assert.match(valeur, /var\(--skin-/, `teinte hors tokens dans ${selecteurs[index]}`)
    }
  }
})

test('seul le volet Bloqué garde le rouge du danger sur le switch', () => {
  // Given la règle de l'état actif ordinaire et celle du volet bloqué
  const actif = regleDePeau('.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-track')
  const bloque = regleDePeau('.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-track')
  const trou = regleDePeau('.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-thumb::after')
  const pastille = regleDePeau('.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-thumb')

  // When leurs déclarations se lisent
  // Then l'activation ordinaire prend l'accent orange et le bord encre
  assert.match(actif, /background: var\(--skin-accent\)/)
  assert.match(actif, /border-color: var\(--skin-ink\)/)
  // et le volet bloqué garde le rouge, trou de la pastille compris
  assert.match(bloque, /background: var\(--skin-danger\)/)
  assert.match(bloque, /border-color: var\(--skin-danger-strong\)/)
  assert.match(trou, /background: var\(--skin-danger\)/)
  // La pastille active reste à l'encre d'accent : elle contraste sur les deux
  // pistes actives, orange comme rouge, dans les deux thèmes.
  assert.match(pastille, /background: var\(--skin-accent-ink\)/)
})

test('le switch garde son markup : un bouton nommé, une piste et une pastille', () => {
  // Given le composant Switch de la base
  const debut = SOURCE.indexOf('function Switch({ label, checked, onChange, disabled = false })')
  assert.ok(debut >= 0, 'le composant Switch est celui de la base')
  const corps = SOURCE.slice(debut, SOURCE.indexOf('function ', debut + 1))

  // When son corps se lit
  // Then il reste un button[role=switch] avec son état, sa piste et sa pastille
  assert.match(corps, /role: 'switch'/)
  assert.match(corps, /'aria-checked': checked \? 'true' : 'false'/)
  assert.match(corps, /className: 'missions-switch'/)
  assert.match(corps, /className: 'missions-switch-track'/)
  assert.match(corps, /className: 'missions-switch-thumb'/)
  assert.match(corps, /className: 'missions-switch-label'/)
  // et le dessin n'a ajouté aucun attribut au markup : pas de forme portée en dur
  assert.doesNotMatch(corps, /clip-path|shuriken|data-form/)
})

test('le mouvement réduit coupe la transition du switch papier', () => {
  // Given la media query du panneau
  const at = SOURCE.indexOf('@media (prefers-reduced-motion: reduce) { .missions-switch-track, .missions-switch-thumb { transition: none; } }')

  // When la règle se cherche dans la source
  // Then elle coupe la piste et la pastille, celles que la peau papier anime
  assert.ok(at >= 0, 'la media query couvre la piste et la pastille')

  // et le bloc papier ne rallume aucune transition que cette media query ne
  // couperait pas.
  const papier = SOURCE.slice(
    SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-switch {'),
    SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-clear {'),
  )
  assert.doesNotMatch(papier, /transition/)
})

test('le volet ne rend le bouton de découpe qu’en revue, pour une mission à une paire', () => {
  const decoupe = (tree) => boutonGeste(tree, 'Split into several PRs')

  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod', 'done', 'blocked', null]) {
    const { tree } = monterVolet({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(decoupe(tree), null, `aucune découpe pour ${state}`)
  }

  const { tree } = monterVolet({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated })
  const bouton = decoupe(tree)
  assert.ok(bouton, 'la découpe est rendue en revue')
  assert.equal(bouton.props.className, 'missions-action missions-action--icon')
  assert.equal(bouton.props.disabled, false)
  assert.equal(bouton.props['aria-label'], 'Split into several PRs')
  assert.equal(infobulleDe(tree, bouton), 'Split into several PRs')
  // Une mission déjà découpée ne propose plus le geste.
  const deja = monterVolet({
    ...MISSION,
    state: 'in-review',
    branches: [
      { branch: 'fix/mis-42-p1', base: 'main' },
      { branch: 'fix/mis-42', base: 'fix/mis-42-p1' },
    ],
    updatedAt: MISSION.updated,
  }).tree
  assert.equal(decoupe(deja), null, 'le bouton disparaît après la découpe')
})

test('le bouton de découpe est désarmé par le même verrou que la session', () => {
  const { tree } = monterVolet({
    ...MISSION,
    state: 'in-review',
    branch: null,
    updatedAt: MISSION.updated,
  })
  const bouton = boutonGeste(tree, 'Split into several PRs')
  assert.ok(bouton, 'le bouton reste rendu, désarmé')
  assert.equal(bouton.props.disabled, true)
  assert.equal(infobulleDe(tree, bouton), 'branch is not declared, set it below or in the mission folder')
  assert.equal(bouton.props['aria-label'], 'Split into several PRs')
  assert.equal(bouton.props['aria-describedby'], 'missions-session-blocked')
})

test('le clic sur la découpe ouvre la session du prompt de découpe', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push(options?.prompt) }
        : null,
  }
  const { tree } = monterVolet(
    { ...MISSION, state: 'in-review', repo: '~/projects/missions', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )
  await boutonGeste(tree, 'Split into several PRs').props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0], /^Travaille sur la mission MIS-42 — Reload onglet mission\./)
  assert.match(captures[0], /Étape en cours : revue \(statut in-review\)\./)
  assert.match(captures[0], /Tu ne fais que la découpe de la PR/)
  assert.match(captures[0], /attends une confirmation explicite/)
  assert.match(captures[0], /POST \/missions\/api\/branches/)
  assert.match(captures[0], /Branche : fix\/mis-42 ; base : main\./)
  assert.match(captures[0], /Playbook à lire : playbook\/revue\.md/)
  assert.match(captures[0], /tu n’écris pas sur main/)
})

test('le volet d’une mission découpée affiche la liste et masque l’éditeur', () => {
  const paires = [
    { branch: 'fix/mis-42-p1', base: 'main' },
    { branch: 'fix/mis-42-p2', base: 'fix/mis-42-p1' },
    { branch: 'fix/mis-42', base: 'fix/mis-42-p2' },
  ]
  const { tree } = monterVolet({ ...MISSION, state: 'in-review', branches: paires, updatedAt: MISSION.updated })

  const liste = findAll(tree, 'ul').find((node) => node.props.className === 'missions-pairs-list')
  assert.ok(liste, 'la liste des paires est rendue')
  assert.equal(findAll(liste, 'li').length, 3)
  const items = findAll(liste, 'li')
  assert.match(textOf(items[0]), /fix\/mis-42-p1 sur main/)
  assert.match(textOf(items[0]), /base de mission/)
  assert.match(textOf(items[1]), /fix\/mis-42-p2 sur fix\/mis-42-p1/)
  assert.doesNotMatch(textOf(items[1]), /base de mission/)
  assert.match(textOf(items[2]), /fix\/mis-42 sur fix\/mis-42-p2/)

  // L'éditeur d'une paire est masqué : ni champ Branch/Base, ni Save.
  assert.equal(findAll(tree, 'input').filter((node) => node.props.className === 'missions-declare-input').length, 0)
  assert.equal(findAll(tree, 'button').filter((node) => node.props.className === 'missions-declare-save').length, 0)
  assert.match(textOf(tree), /la liste se lit ici et s’écrit par la session de découpe/)

  // À une paire, le volet garde ses deux champs et son Save.
  const simple = monterVolet({ ...MISSION, state: 'in-progress', updatedAt: MISSION.updated }).tree
  assert.equal(findAll(simple, 'input').filter((node) => node.props.className === 'missions-declare-input').length, 2)
  assert.equal(findAll(simple, 'button').filter((node) => node.props.className === 'missions-declare-save').length, 1)
})

test('applyDeclaration suit les paires renvoyées par le serveur', () => {
  const paires = [
    { branch: 'fix/mis-42-p1', base: 'main' },
    { branch: 'fix/mis-42', base: 'fix/mis-42-p1' },
  ]
  const { drawer, setters } = monterVolet({ ...MISSION, updatedAt: MISSION.updated })
  const onSaved = drawer.props.onSaved
  assert.equal(typeof onSaved, 'function')

  onSaved({ key: MISSION.key, folder: 'MIS-42', branch: 'fix/mis-42-p1', base: 'main', branches: paires })
  const [setView, setDoneView, setSelected] = setters.slice(-3)
  const vue = setView({ missions: [{ ...MISSION }] })
  assert.deepEqual(vue.missions[0].branches, paires)
  assert.equal(vue.missions[0].branch, 'fix/mis-42-p1')
  assert.deepEqual(setDoneView({ missions: [{ ...MISSION }] }).missions[0].branches, paires)
  assert.deepEqual(setSelected({ ...MISSION }).branches, paires)

  // Une sauvegarde héritée efface la liste : la mission redevient une paire.
  onSaved({ key: MISSION.key, folder: 'MIS-42', branch: 'fix/mis-42', base: 'main' })
  const [setView2, , setSelected2] = setters.slice(-3)
  const vue2 = setView2({ missions: [{ ...MISSION, branches: paires }] })
  assert.equal('branches' in vue2.missions[0], false)
  assert.equal('branches' in setSelected2({ ...MISSION, branches: paires }), false)
})

/* Tasks : l'onglet, sa liste locale, sa recherche et son volet. */

const EMPTY_TASK_VIEW = { loading: false, tasks: [], errors: [] }
const EMPTY_TASK_FORM_TEST = { id: null, title: '', description: '', priority: 'normal', due: '' }
const TASK = {
  id: 1,
  title: 'Relancer le comptable',
  description: 'Facture #4210,\npaiement attendu le 15.',
  priority: 'high',
  due: '2026-12-10',
  done: false,
  createdAt: '2026-12-03T10:00:00.000Z',
  updatedAt: '2026-12-03T10:00:00.000Z',
}

const VRAI_FETCH = globalThis.fetch

test.after(() => {
  globalThis.fetch = VRAI_FETCH
})

function tachesStates(view, {
  query = '',
  selectedId = null,
  creating = false,
  form,
  editing = false,
  busy = false,
  message = null,
  cursor = null,
  count = null,
  workspaceRoot = null,
  workspaceId = null,
} = {}) {
  return [
    EMPTY_BAR,
    { ...dashboardView(DASH_MISSIONS), workspaceId, workspaceRoot },
    'tasks',
    '',
    { ...EMPTY_BAR.filters },
    null,
    'default',
    null,
    EMPTY_BAR,
    { loading: false, missions: [], errors: [], workspaceId, workspaceRoot, count: null },
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    null,
    'usage',
    { loading: true, data: null, error: null },
    null,
    false,
    null,
    count,
    view,
    query,
    selectedId,
    creating,
    form ?? EMPTY_TASK_FORM_TEST,
    editing,
    busy,
    message,
    cursor,
  ]
}

/**
 * L'onglet Tasks monté : le panneau consomme ses dix-neuf états, la vue les
 * siens. Le `fetch` est observé pour prouver qu'aucun geste ne sort du store.
 */
function monterTaches(view, options = {}) {
  const { api, ctx, registered, effects, setters } = charger(undefined, tachesStates(view, options), memorySession({ 'missions.tab': 'tasks' }))
  api.apply(ctx)
  const tree = registered.main({ services: options.services })
  const node = findAll(tree, 'TasksView')[0]
  assert.ok(node, 'l’onglet Tasks porte sa vue')
  const inner = renderTree(node)

  const appels = []
  globalThis.fetch = async (url, init = {}) => {
    const cible = String(url)
    appels.push({
      url: cible,
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    })
    if (typeof options.fetch === 'function') return options.fetch(cible, init)
    return { ok: true, json: async () => ({ tasks: view.tasks ?? [], errors: view.errors ?? [] }) }
  }

  return {
    tree,
    node,
    inner,
    effects,
    setters,
    appels,
  }
}

function lignesDeTaches(inner) {
  return findAll(inner, 'li').filter((li) => String(li.props.className ?? '').startsWith('missions-task'))
}

function textesDeLignes(inner) {
  return lignesDeTaches(inner).map((li) => textOf(li))
}

function voletDe(inner) {
  return findAll(inner, 'aside')[0]
}

function boutonDe(root, label) {
  return findAll(root, 'button').find((button) => textOf(button) === label)
}

function champDeRecherche(inner) {
  return findAll(inner, 'input').find((input) => input.props.type === 'search')
}

function colonneDeListe(inner) {
  return findAll(inner, 'div').find((node) => node.props.className === 'missions-body missions-tasks')
}

function nextTurn() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test('l’onglet Tasks monte ses deux colonnes et son volet vide', () => {
  // Given l'onglet Tasks ouvert, sans tâche choisie.
  const { tree, inner } = monterTaches(EMPTY_TASK_VIEW)

  // Then la vue remplace le corps du panneau, aucun volet de mission ne double
  assert.equal(findAll(tree, 'TasksView').length, 1)
  assert.equal(findAll(tree, 'MissionsView').length, 0)
  assert.equal(findAll(tree, 'DashboardView').length, 0)
  assert.equal(findAll(tree, 'aside').length, 0, 'le volet de mission n’est pas monté')
  const onglet = ongletDe(tree, 'tasks')
  assert.equal(onglet.props['aria-selected'], 'true')
  assert.equal(onglet.props['aria-controls'], 'missions-view-tasks')

  // Then la vue rend deux colonnes : la liste en premier, le volet ensuite
  assert.equal(inner.type, 'fragment')
  assert.equal(inner.children.length, 2, 'la liste et son volet')
  const [liste, volet] = inner.children
  assert.equal(liste.props.className, 'missions-body missions-tasks')
  assert.equal(liste.props.role, 'tabpanel')
  assert.equal(liste.props.id, 'missions-view-tasks')
  assert.equal(liste.props['aria-labelledby'], 'missions-tab-tasks')
  assert.equal(volet.props.className, 'missions-drawer missions-drawer--empty')
  assert.equal(volet.props.role, 'complementary')
  assert.equal(volet.props['aria-label'], 'Task details')
  assert.equal(textOf(volet), 'Select a task to see its details and act on it.')

  // Then la largeur du volet est celle des missions, 380 px au plus 46 %
  assert.match(regle('.missions-drawer'), /width: 380px/)
  assert.match(regle('.missions-drawer'), /max-width: 46%/)
})

test('une ligne de tâche ne porte que sa référence et son titre', () => {
  // Given deux tâches, une ouverte et une terminée
  const tasks = [
    TASK,
    { ...TASK, id: 2, title: 'Renouveler l’abonnement', description: null, priority: 'normal', due: null, done: true },
  ]
  const { inner } = monterTaches({ loading: false, tasks, errors: [] })

  // Then chaque ligne n'est qu'un bouton qui porte `#id` et le titre
  const lignes = lignesDeTaches(inner)
  assert.equal(lignes.length, 2)
  for (const [index, ligne] of lignes.entries()) {
    const bouton = findAll(ligne, 'button')[0]
    assert.equal(bouton.props.className, 'missions-task-row')
    assert.equal(textOf(bouton), `#${tasks[index].id}${tasks[index].title}`)
    assert.equal(findAll(ligne, 'input').length, 0, 'ni case à cocher')
    assert.equal(findAll(ligne, 'button').length, 1, 'un seul geste par ligne')
    assert.equal(bouton.props['aria-selected'], 'false')
  }

  // Then la terminée reste après l'ouverte, barrée par sa classe
  assert.equal(lignes[1].props.className, 'missions-task missions-task--done')
  assert.match(regle('.missions-task--done .missions-task-title'), /line-through/)

  // Then les classes de la ligne pleine largeur ne sont plus rendues ni servies
  for (const ancienne of ['missions-task-priority', 'missions-task-meta', 'missions-task-description', 'missions-task-check', 'missions-task-main']) {
    assert.equal(SOURCE.includes(ancienne), false, `${ancienne} n'existe plus`)
  }
})

test('la barre de recherche garde les tâches par référence, titre ou description', () => {
  // Given quatre tâches : 2, 12, 112 et une terminée qui porte une échéance.
  const tasks = [
    { ...TASK, id: 2, title: 'Relancer le comptable' },
    { ...TASK, id: 12, title: 'Préparer la réunion', description: null },
    { ...TASK, id: 112, title: 'Archiver les reçus', description: null },
    { ...TASK, id: 3, title: 'Renouveler l’abonnement', description: 'Échéance annuelle', done: true },
  ]
  const rendu = (query) => monterTaches({ loading: false, tasks, errors: [] }, { query })

  // Then une requête de chiffres ne garde que l'identifiant exact, jamais 112
  assert.deepEqual(textesDeLignes(rendu('#12').inner), ['#12Préparer la réunion'])
  assert.deepEqual(textesDeLignes(rendu('12').inner), ['#12Préparer la réunion'])
  assert.deepEqual(textesDeLignes(rendu('#112').inner), ['#112Archiver les reçus'])

  // Then le titre et la description répondent, sans casse ni accent
  assert.deepEqual(textesDeLignes(rendu('REUNION').inner), ['#12Préparer la réunion'])
  assert.deepEqual(textesDeLignes(rendu('echeance').inner), ['#3Renouveler l’abonnement'])
  assert.deepEqual(textesDeLignes(rendu('reçus').inner), ['#112Archiver les reçus'])

  // Then le champ porte son nom, sa touche, son compte et le nombre de résultats
  const [premier] = rendu('').inner.children
  const champ = champDeRecherche(premier)
  assert.equal(champ.props['aria-label'], 'Tasks search')
  assert.equal(champ.props['aria-describedby'], 'missions-tasks-count')
  assert.equal(champ.props['aria-controls'], 'missions-tasks-outline')
  assert.equal(textOf(findAll(premier, 'span').find((span) => span.props.className === 'missions-wb-kbd')), '⌘K')
  assert.equal(textOf(findAll(rendu('12').inner, 'span').find((span) => span.props.id === 'missions-tasks-count')), '1 of 4')
  assert.deepEqual(textesDeLignes(rendu('zzz').inner), [])
  assert.match(textOf(rendu('zzz').inner), /No task matches this search\./)
})

test('⌘K met le focus dans le champ, les flèches déplacent le surlignage et Entrée ouvre la tâche', () => {
  // Given trois tâches, et un rendu par état de surlignage : le harnais fige
  // les hooks au montage, donc chaque frappe repart de l'état qu'elle atteint.
  const tasks = [
    { ...TASK, id: 1, title: 'Première' },
    { ...TASK, id: 2, title: 'Seconde' },
    { ...TASK, id: 3, title: 'Troisième' },
  ]
  const avance = (cursor, key) => {
    const rendu = monterTaches({ loading: false, tasks, errors: [] }, { cursor })
    const avant = rendu.setters.length
    colonneDeListe(rendu.inner).props.onKeyDown({ key, preventDefault() {} })
    return rendu.setters.slice(avant)
  }

  // Then ↓ depuis rien prend la première, puis avance ligne par ligne
  assert.deepEqual(avance(null, 'ArrowDown'), [1])
  assert.deepEqual(avance(1, 'ArrowDown'), [2])
  assert.deepEqual(avance(2, 'ArrowDown'), [3])

  // Then la dernière ligne ne déborde pas, et ↑ recule puis bute sur la première
  assert.deepEqual(avance(3, 'ArrowDown'), [3])
  assert.deepEqual(avance(3, 'ArrowUp'), [2])
  assert.deepEqual(avance(2, 'ArrowUp'), [1])
  assert.deepEqual(avance(1, 'ArrowUp'), [1])

  // Then ↑ depuis rien prend la dernière ligne
  assert.deepEqual(avance(null, 'ArrowUp'), [3])

  // Then la frappe pose la requête et surligne son premier résultat
  const frappe = monterTaches({ loading: false, tasks, errors: [] })
  champDeRecherche(frappe.inner).props.onChange({ target: { value: '#2' } })
  assert.ok(frappe.setters.includes('#2'), 'la requête est posée')
  const curseur = frappe.setters[frappe.setters.length - 1]
  assert.equal(curseur, 2, 'le premier résultat est surligné')

  // Then Entrée, sans toucher aux flèches, ouvre la tâche issue de la frappe
  const surligne = monterTaches({ loading: false, tasks, errors: [] }, { query: '#2', cursor: curseur })
  assert.equal(champDeRecherche(surligne.inner).props['aria-activedescendant'], 'missions-task-row-2')
  colonneDeListe(surligne.inner).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.ok(surligne.setters.includes(2), 'la tâche surlignée est sélectionnée')

  // Then une requête vidée ne surligne plus rien
  const efface = monterTaches({ loading: false, tasks, errors: [] })
  champDeRecherche(efface.inner).props.onChange({ target: { value: '   ' } })
  assert.equal(efface.setters[efface.setters.length - 1], null, 'le surlignage tombe avec la requête')

  // Then ⌘K prend la touche, et l'écouteur ne survit pas à la vue
  const ecoutes = new Map()
  const vraiDocument = globalThis.document
  globalThis.document = {
    addEventListener: (type, callback) => { ecoutes.set(type, callback) },
    removeEventListener: (type) => { ecoutes.delete(type) },
  }
  try {
    const raccourcis = surligne.effects.filter((effect) => /toLowerCase\(\) !== 'k'/.test(String(effect.fn)))
    assert.equal(raccourcis.length, 1, 'un seul champ prend ⌘K')
    const retirer = raccourcis[0].fn()
    const touche = ecoutes.get('keydown')
    assert.ok(touche, 'le raccourci écoute le document')
    let empeche = 0
    touche({ key: 'k', metaKey: true, preventDefault: () => { empeche += 1 } })
    assert.equal(empeche, 1, '⌘K prend la touche')
    touche({ key: 'K', ctrlKey: true, preventDefault: () => { empeche += 1 } })
    assert.equal(empeche, 2, 'Ctrl+K prend la touche, quelle que soit la casse')
    touche({ key: 'k', preventDefault: () => { empeche += 1 } })
    assert.equal(empeche, 2, 'la touche seule ne prend rien')
    retirer()
    assert.equal(ecoutes.has('keydown'), false, 'le raccourci ne survit pas à la vue')
  } finally {
    globalThis.document = vraiDocument
  }
})

test('le volet montre la tâche choisie et Échap le ferme avant de vider la requête', () => {
  // Given la tâche 1 ouverte, sélectionnée.
  const rendu = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1 })
  const volet = voletDe(rendu.inner)

  // Then le volet porte sa référence, son titre et les quatre champs du détail
  assert.equal(volet.props.className, 'missions-drawer')
  assert.equal(volet.props['aria-label'], 'Task details')
  assert.match(textOf(volet), /#1Relancer le comptable/)
  assert.match(textOf(volet), /Facture #4210,/)
  assert.match(textOf(volet), /High/)
  assert.match(textOf(volet), /2026-12-10/)
  assert.match(textOf(volet), /Open/)

  // When la croix est cliquée, la sélection est vidée
  findAll(volet, 'button').find((button) => button.props.className === 'missions-drawer-close').props.onClick()
  assert.ok(rendu.setters.includes(null), 'plus de sélection')

  // Then Échap ferme le volet ouvert sans toucher à la requête
  const ouverte = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { query: '20', selectedId: 1 })
  const avant = ouverte.setters.length
  colonneDeListe(ouverte.inner).props.onKeyDown({ key: 'Escape', preventDefault() {} })
  const fermeture = ouverte.setters.slice(avant)
  assert.ok(fermeture.includes(null), 'la sélection est vidée')
  assert.equal(fermeture.includes(''), false, 'la requête reste posée')

  // Then le volet fermé, le même Échap vide la requête
  const fermee = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { query: '20' })
  const avantFermee = fermee.setters.length
  colonneDeListe(fermee.inner).props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(fermee.setters.slice(avantFermee), [''])

  // Then Échap reçu dans le volet le referme aussi
  voletDe(ouverte.inner).props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.ok(ouverte.setters.includes(null))
})

test('New task ouvre le volet sur un formulaire vide, Add crée la tâche', async () => {
  // Given l'onglet Tasks sans tâche choisie.
  const rendu = monterTaches(EMPTY_TASK_VIEW)

  // When New task est cliqué, le volet passe en création
  boutonDe(rendu.inner, 'New task').props.onClick()
  assert.ok(rendu.setters.includes(true), 'le volet passe en création')
  assert.ok(rendu.setters.includes(null), 'aucune tâche n’est sélectionnée')

  // Given le volet de création et ses quatre champs, la tâche créée à la réponse
  const formulaire = { id: null, title: 'Relancer le comptable', description: 'Facture #4210.', priority: 'high', due: '2026-12-10' }
  const creee = { ...TASK, description: 'Facture #4210.' }
  const ecriture = monterTaches(EMPTY_TASK_VIEW, {
    creating: true,
    form: formulaire,
    fetch: async () => ({ ok: true, json: async () => ({ action: 'create', task: creee, tasks: [creee], errors: [] }) }),
  })
  const volet = voletDe(ecriture.inner)
  assert.equal(volet.props.className, 'missions-drawer')
  for (const label of ['Title', 'Priority', 'Due date', 'Description']) {
    assert.ok(findAll(volet, 'input').concat(findAll(volet, 'select'), findAll(volet, 'textarea')).some((node) => node.props['aria-label'] === label), `${label} est dans le volet`)
  }
  assert.ok(boutonDe(volet, 'Add'), 'le geste est Add, pas Save')

  // Then le formulaire du volet tient en une colonne, pas en grille de barre
  assert.match(regle('.missions-tasks-form'), /grid-template-columns: minmax\(0, 1fr\)/)

  // When Add est cliqué
  await findAll(volet, 'form')[0].props.onSubmit({ preventDefault() {} })
  await nextTurn()

  // Then la route reçoit l'action et les quatre champs, sans catégorie
  assert.deepEqual(ecriture.appels, [{
    url: 'missions/api/tasks',
    method: 'POST',
    body: { action: 'create', id: null, title: 'Relancer le comptable', description: 'Facture #4210.', priority: 'high', due: '2026-12-10' },
  }])

  // Then la réponse remplace la liste, la création se referme sur la tâche créée
  assert.ok(ecriture.setters.some((next) => next && Array.isArray(next.tasks) && next.tasks[0].id === 1), 'la réponse remplace la liste')
  assert.ok(ecriture.setters.includes(1), 'la tâche créée est sélectionnée et la pastille la compte')
  assert.ok(ecriture.setters.some((next) => next && next.kind === 'status' && /Added/.test(next.text)), 'la création se dit')

  // Then le volet rendu avec cet état montre la tâche créée et sa référence
  const montre = monterTaches({ loading: false, tasks: [creee], errors: [] }, { selectedId: 1 })
  assert.match(textOf(voletDe(montre.inner)), /#1Relancer le comptable/)

  // Then Cancel revient au volet vide sans écrire
  const annule = monterTaches(EMPTY_TASK_VIEW, { creating: true, form: formulaire })
  boutonDe(voletDe(annule.inner), 'Cancel').props.onClick()
  assert.ok(annule.setters.includes(false), 'la création se referme')
  assert.equal(annule.appels.length, 0, 'aucune écriture')
})

test('Edit charge les quatre champs, Save les enregistre, Cancel rend le détail', async () => {
  // Given la tâche 1 sélectionnée, au détail.
  const rendu = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1 })

  // When Edit est cliqué
  boutonDe(voletDe(rendu.inner), 'Edit').props.onClick()

  // Then le formulaire reçoit les quatre champs et le volet passe en édition
  assert.ok(rendu.setters.some((next) => next && next.id === 1 && next.title === TASK.title && next.description === TASK.description && next.priority === 'high' && next.due === '2026-12-10'), 'les quatre champs sont chargés')
  assert.ok(rendu.setters.includes(true), 'le volet passe en édition')

  // Given le formulaire d'édition rempli, Save enregistre
  const form = { id: 1, title: 'Relancer le comptable et l’expert', description: 'Recette envoyée.', priority: 'urgent', due: '2026-12-12' }
  const modifiee = { ...TASK, ...form }
  const enregistre = monterTaches({ loading: false, tasks: [TASK], errors: [] }, {
    selectedId: 1,
    editing: true,
    form,
    fetch: async () => ({ ok: true, json: async () => ({ action: 'update', task: modifiee, tasks: [modifiee], errors: [] }) }),
  })
  assert.ok(boutonDe(voletDe(enregistre.inner), 'Save'), 'le geste est Save, pas Add')
  await findAll(voletDe(enregistre.inner), 'form')[0].props.onSubmit({ preventDefault() {} })
  await nextTurn()

  // Then la route reçoit l'action et les quatre champs
  assert.deepEqual(enregistre.appels, [{
    url: 'missions/api/tasks',
    method: 'POST',
    body: { action: 'update', id: 1, title: 'Relancer le comptable et l’expert', description: 'Recette envoyée.', priority: 'urgent', due: '2026-12-12' },
  }])
  assert.ok(enregistre.setters.some((next) => next && Array.isArray(next.tasks) && next.tasks[0].title === 'Relancer le comptable et l’expert'), 'la réponse remplace la liste')
  assert.ok(enregistre.setters.includes(false), 'le volet rend le détail')

  // Then Cancel rend le détail sans écrire
  const annule = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1, editing: true, form })
  boutonDe(voletDe(annule.inner), 'Cancel').props.onClick()
  assert.ok(annule.setters.includes(false), 'l’édition se referme')
  assert.equal(annule.appels.length, 0, 'aucune écriture')
})

test('Done déplace la tâche terminée après les ouvertes, Delete la retire et vide le volet', async () => {
  // Given deux tâches, une ouverte et une terminée, la première sélectionnée
  const tasks = [
    TASK,
    { ...TASK, id: 2, title: 'Seconde', description: null, priority: 'normal', due: null, done: true },
  ]

  // When Done est cliqué sur l'ouverte
  const termine = monterTaches({ loading: false, tasks, errors: [] }, {
    selectedId: 1,
    fetch: async () => ({
      ok: true,
      json: async () => ({ action: 'toggle', task: { ...TASK, done: true }, tasks: [tasks[1], { ...TASK, done: true }], errors: [] }),
    }),
  })
  await boutonDe(voletDe(termine.inner), 'Done').props.onClick()
  await nextTurn()

  // Then la route reçoit le basculement et la liste rendue place la terminée après
  assert.deepEqual(termine.appels, [{ url: 'missions/api/tasks', method: 'POST', body: { action: 'toggle', id: 1, done: true } }])
  const bascule = termine.setters.find((next) => next && Array.isArray(next.tasks))
  assert.deepEqual(bascule.tasks.map((task) => [task.id, task.done]), [[2, true], [1, true]])
  assert.ok(termine.setters.includes(0), 'la pastille ne compte plus aucune ouverte')

  // When Delete est cliqué sur la tâche sélectionnée
  const supprime = monterTaches({ loading: false, tasks: [TASK], errors: [] }, {
    selectedId: 1,
    cursor: 1,
    fetch: async () => ({ ok: true, json: async () => ({ action: 'delete', id: 1, tasks: [], errors: [] }) }),
  })
  await boutonDe(voletDe(supprime.inner), 'Delete').props.onClick()
  await nextTurn()

  // Then la route reçoit la suppression, la liste et le volet se vident
  assert.deepEqual(supprime.appels, [{ url: 'missions/api/tasks', method: 'POST', body: { action: 'delete', id: 1 } }])
  assert.ok(supprime.setters.some((next) => next && Array.isArray(next.tasks) && next.tasks.length === 0), 'la tâche quitte la liste')
  assert.ok(supprime.setters.includes(null), 'aucune sélection orpheline')
  assert.match(textOf(monterTaches(EMPTY_TASK_VIEW).inner), /Select a task to see its details and act on it\./)
})

test('New session ouvre une session nommée et préremplie, sans écrire le magasin', async () => {
  // Given une tâche sélectionnée et un workspace résolu
  const { services, appels } = servicesQuiNomment()
  const rendu = monterTaches(
    { loading: false, tasks: [TASK], errors: [] },
    { selectedId: 1, workspaceId: 'w', workspaceRoot: '/w', services },
  )
  const bouton = boutonDe(voletDe(rendu.inner), 'New session')
  assert.equal(bouton.props.disabled, false)

  // When New session est cliqué
  await bouton.props.onClick()
  await nextTurn()

  // Then la session est nommée d'après la tâche et son brouillon la décrit
  assert.deepEqual(appels.renamed, ['Relancer le comptable'])
  assert.deepEqual(appels.opened, ['s-nouvelle'])
  const prompt = appels.prompted[0]
  assert.match(prompt, /^Travaille sur la tâche personnelle « Relancer le comptable »\./)
  assert.match(prompt, /Facture #4210,/)
  assert.match(prompt, /Priorité : high\./)
  assert.match(prompt, /Échéance : 2026-12-10\./)
  assert.match(prompt, /État : ouverte\./)
  assert.match(prompt, /ni ticket ni mission/)
  assert.doesNotMatch(prompt, /Étape en cours/)

  // Then rien n'est envoyé et le store n'est ni lu ni écrit
  assert.equal('sent' in appels, false)
  assert.deepEqual(rendu.appels, [], 'le geste ne touche pas le magasin')
})

test('sans workspace résolu, New session est désarmé et le volet dit pourquoi', () => {
  // Given une tâche sélectionnée, sans workspace résolu
  const rendu = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1 })
  const volet = voletDe(rendu.inner)

  // Then le bouton reste dans le volet, désarmé, et le volet porte la raison
  const bouton = boutonDe(volet, 'New session')
  assert.ok(bouton, 'le bouton reste rendu')
  assert.equal(bouton.props.disabled, true, 'le geste est désarmé')
  assert.equal(bouton.props.title, 'The workspace is not resolved yet.')
  assert.match(textOf(volet), /New session is unavailable until the panel resolves its workspace\./)
})

test('un refus de l’hôte s’affiche dans le volet sans perdre la liste', async () => {
  const form = { id: null, title: 'Tâche', description: '', priority: 'normal', due: '2026-02-30' }
  const refuser = (status, message) => monterTaches({ loading: false, tasks: [TASK], errors: [] }, {
    creating: true,
    form,
    fetch: async () => ({ ok: false, status, json: async () => ({ error: message }) }),
  })
  const envoyer = async (rendu) => {
    await findAll(voletDe(rendu.inner), 'form')[0].props.onSubmit({ preventDefault() {} })
    await nextTurn()
  }

  // Given une saisie invalide et un refus 400 à la clé
  const rendu = refuser(400, 'due is not a real date: 2026-02-30')

  // When Add est cliqué
  await envoyer(rendu)

  // Then le message du serveur devient l'erreur de la vue, sans vider la saisie
  const erreur = rendu.setters.find((next) => next && next.kind === 'error')
  assert.deepEqual(erreur, { kind: 'error', text: 'due is not a real date: 2026-02-30' })
  assert.equal(rendu.setters.some((next) => next && next.id === null && next.title === ''), false, 'la saisie reste dans le formulaire')

  // Then l'erreur s'affiche dans le volet, la liste reste au-dessus
  const refus = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { creating: true, form, message: erreur })
  const alerte = findAll(voletDe(refus.inner), 'p').find((node) => node.props.role === 'alert')
  assert.ok(alerte, 'le refus est un alert dans le volet')
  assert.match(textOf(alerte), /due is not a real date: 2026-02-30/)
  assert.equal(lignesDeTaches(refus.inner).length, 1, 'la liste reste')

  // Given un store cassé et un refus 409 à la clé
  const casse = refuser(409, 'tasks.yml: unexpected end of the stream')

  // When Add est cliqué à son tour
  await envoyer(casse)

  // Then le 409 devient l'erreur, aucune liste n'est publiée, une seule requête
  const erreurCasse = casse.setters.find((next) => next && next.kind === 'error')
  assert.deepEqual(erreurCasse, { kind: 'error', text: 'tasks.yml: unexpected end of the stream' })
  assert.equal(casse.setters.some((next) => next && Array.isArray(next.tasks)), false, 'aucune liste n’est publiée')
  assert.deepEqual(casse.appels, [{ url: 'missions/api/tasks', method: 'POST', body: { action: 'create', id: null, title: 'Tâche', description: '', priority: 'normal', due: '2026-02-30' } }], 'une seule requête, refusée')

  // Then le volet rendu depuis cette erreur le dit
  const voletCasse = monterTaches({ loading: false, tasks: [TASK], errors: [] }, { creating: true, form, message: erreurCasse })
  assert.match(textOf(voletDe(voletCasse.inner)), /tasks\.yml: unexpected end of the stream/)
})

test('l’onglet Tasks lit son magasin au montage, jamais un tracker, et sa pastille attend un compte prouvé', async () => {
  // Given l'onglet Tasks monté, sa pastille sans compte prouvé
  const rendu = monterTaches(EMPTY_TASK_VIEW)
  const onglet = ongletDe(rendu.tree, 'tasks')
  const attente = pastilleDe(onglet)
  assert.equal(attente.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(attente.props.title, 'Loading…')

  // When le montage lit son magasin
  const lecture = rendu.effects.find((effect) => String(effect.fn).includes('TASKS_URL'))
  assert.ok(lecture, 'l’onglet lit son magasin au montage')
  await lecture.fn()
  await nextTurn()

  // Then seul le store local est appelé, jamais le tracker
  assert.deepEqual(rendu.appels.map((appel) => appel.url), ['missions/api/tasks'])

  // Then la pastille prend le compte que le panneau publie
  const compte = monterTaches(EMPTY_TASK_VIEW, { count: 2 })
  assert.equal(textOf(pastilleDe(ongletDe(compte.tree, 'tasks'))), '2')
})

test('la pastille des tâches publie le compte ouvert au montage, jamais un zéro non prouvé', async () => {
  function fetchAvec(payload) {
    return async (url) => {
      const cible = String(url)
      if (cible === 'missions/api/tasks/count') return { ok: true, json: async () => payload }
      return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
  }
  const vraiFetch = globalThis.fetch
  try {
    // Given un store sain de deux tâches ouvertes
    const appels = []
    globalThis.fetch = async (url) => {
      appels.push(String(url))
      return fetchAvec({ count: 2, errors: [] })(url)
    }
    const { api, ctx, registered, effects, setters } = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], memorySession())
    api.apply(ctx)
    registered.main({})
    const montage = effects.find((effect) => String(effect.fn).includes('loadTaskCount()'))
    assert.ok(montage, 'le compte des tâches est une dépendance de l’effet de montage')

    // When le montage lit le compteur
    await montage.fn()
    await nextTurn()

    // Then la route locale est appelée, et le nombre est publié
    assert.equal(appels.includes('missions/api/tasks/count'), true)
    assert.equal(setters.includes(2), true)

    // Given un store illisible, la même lecture porte ses erreurs
    globalThis.fetch = fetchAvec({ count: 0, errors: [{ project: 'tasks', message: 'tasks.yml: unexpected end of the stream' }] })
    const casse = charger(undefined, [EMPTY_BAR, dashboardView(DASH_MISSIONS), 'dashboard'], memorySession())
    casse.api.apply(casse.ctx)
    casse.registered.main({})
    const lecture = casse.effects.find((effect) => String(effect.fn).includes('loadTaskCount()'))

    // When le compteur lit un store cassé
    await lecture.fn()
    await nextTurn()

    // Then aucun nombre n'est publié : la pastille garde son attente
    assert.equal(casse.setters.filter((value) => typeof value === 'number').length, 0)
  } finally {
    globalThis.fetch = vraiFetch
  }
})

test('un magasin absent dit son vide, un magasin cassé ou invalide dit son erreur', () => {
  // Given un magasin absent
  const vide = monterTaches(EMPTY_TASK_VIEW)

  // Then l'onglet le dit et invite à créer
  assert.match(textOf(vide.inner), /No task yet\./)
  assert.match(textOf(vide.inner), /Create one with New task/)

  // Given un magasin illisible
  const casse = monterTaches({
    loading: false,
    tasks: [],
    errors: [{ project: 'tasks', message: 'tasks.yml: unexpected end of the stream' }],
  })

  // Then l'onglet le dit sans perdre son formulaire
  assert.match(textOf(casse.inner), /No readable task\./)
  assert.match(textOf(casse.inner), /tasks\.yml: unexpected end of the stream/)

  // Given une entrée invalide à côté d'une tâche valide
  const partiel = monterTaches({
    loading: false,
    tasks: [TASK],
    errors: [{ project: 'tasks', message: 'tasks.yml: task 2: priority must be one of urgent, high, normal, low' }],
  })

  // Then la tâche lisible reste visible, l'erreur aussi
  assert.match(textOf(partiel.inner), /Relancer le comptable/)
  assert.match(textOf(partiel.inner), /task 2: priority must be one of/)
})