import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { USAGE_ELEMENTS, actionFlowModelOf, blindReviewPrompt, modelOf, repositoryConflictPrompt, testsSessionPrompt } from '../lib/view.js'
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

/** The body of a CSS rule of the bundle: enough to judge it without copying it. */
function rule(selector) {
  // The skin rule is looked up at the start of the line: a dark variant
  // repeats it at the end of the list, and it is the skin's body we judge.
  const headLine = SOURCE.indexOf(`\n${selector} {`)
  const at = headLine >= 0 ? headLine + 1 : SOURCE.indexOf(`${selector} {`)
  assert.ok(at >= 0, `rule missing: ${selector}`)
  return SOURCE.slice(at + selector.length, SOURCE.indexOf('}', at))
}

/** The source line that carries a pattern: enough to judge a keyframes block. */
function lineOf(patternValue) {
  const at = SOURCE.indexOf(patternValue)
  assert.ok(at >= 0, `pattern missing: ${patternValue}`)
  return SOURCE.slice(SOURCE.lastIndexOf('\n', at) + 1, SOURCE.indexOf('\n', at))
}

/** A whole `@keyframes` block: the body can contain other braces. */
function keyframes(nameValue) {
  const at = SOURCE.indexOf(`@keyframes ${nameValue} {`)
  assert.ok(at >= 0, `keyframes missing: ${nameValue}`)
  let depth = 0
  for (let index = SOURCE.indexOf('{', at); index < SOURCE.length; index += 1) {
    if (SOURCE[index] === '{') depth += 1
    if (SOURCE[index] === '}') depth -= 1
    if (depth === 0) return SOURCE.slice(at, index + 1)
  }
  assert.fail(`keyframes not closed: ${nameValue}`)
}

// Minimal DOM surface: the bundle mounts one <style> and nothing else.
globalThis.document = {
  createElement: () => ({ dataset: {}, remove() {} }),
  head: { append() {} },
  addEventListener: () => {},
  removeEventListener: () => {},
}

/**
 * The state restored before the first render of `MissionsPanel`: the empty bar.
 * `useState` consumes it first, as empty `sessionStorage` would.
 */
const EMPTY_BAR = {
  query: '',
  filters: { type: null, state: null, epic: null, priority: null, project: null, missing: null },
}

function load(storage, initialStates = [], session = undefined) {
  let captured = null
  // `sessionStorage` is injected like `localStorage`: each test keeps the
  // session's bar in a fake storage, without touching Node's global.
  new Function('window', 'localStorage', 'sessionStorage', SOURCE)({ __ModuleLoader__: { load: (module) => { captured = module } } }, storage, session)

  const queue = [...initialStates]
  // What a setter receives, in order: enough to prove that a click really
  // toggles the panel, not only that the wiring looks like that.
  const setters = []
  // Components keep their name in the tree: a test can then check
  // which view is rendered, not only that a node exists. `fn` keeps the
  // function to really render it (see `renderTree`).
  const h = (type, props, ...children) => ({
    type: typeof type === 'function' ? type.name : type,
    fn: typeof type === 'function' ? type : null,
    props,
    children,
  })
  // Effects are collected, not run: a test mount must neither
  // fire the request nor arm the 60 s timer. A test that targets a session
  // write calls the effect itself.
  const effects = []
  // The values set by the setters, per hook: a second render replays them
  // instead of starting again from the mount states. This is what proves that a click
  // really changes what the panel shows.
  const updates = new Map()
  let hookIndex = 0
  const React = {
    createElement: h,
    Fragment: 'fragment',
    useState: (initial) => {
      const index = hookIndex++
      // The queue follows the hook order, whether a state was updated or not:
      // otherwise the first setter would shift all the following states.
      const queued = queue.length > 0 ? queue.shift() : (typeof initial === 'function' ? initial() : initial)
      return [
        updates.has(index) ? updates.get(index) : queued,
        (next) => { updates.set(index, next); setters.push(next) },
      ]
    },
    useCallback: (fn) => fn,
    useEffect: (fn, deps) => { effects.push({ fn, deps }) },
    // A `ref` has no DOM node to receive here: the container stays empty, which
    // is enough for rendering (only the open menu reads `.contains`).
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

/** Flattens the child lists that `Array#map` nests. */
function flat(children) {
  return children.reduce((all, child) => all.concat(Array.isArray(child) ? flat(child) : [child]), [])
}

/**
 * Renders a tree the way React would: each stateless component is called
 * with its props, each host node keeps its children. The panel itself has
 * hooks, so it is not rendered — only its views, which have none.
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

/** All the text rendered under a node, in document order. */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

/** All the nodes of a given type, depth first. */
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

test('the bundle loads and declares its slots', () => {
  const { api, ctx, registered, id } = load()
  assert.equal(id, '@daedalforge/dsh-missions')
  assert.deepEqual(api.inject, ['slots'])

  api.apply(ctx)

  assert.deepEqual(Object.keys(registered).sort(), ['main', 'sidebar.panellist'])
})

test('every component renders without throwing, even without a uiWorkspace service', () => {
  const { api, ctx, registered } = load()
  api.apply(ctx)

  for (const [name, component] of Object.entries(registered)) {
    assert.doesNotThrow(() => component({}), `renderedView de ${name}`)
  }
})

test('the drawer declares the branch and the base, and blocks without them', () => {
  // The drawer is not registered as a slot: we check the built bundle,
  // the only proof that the form and the view helper were really inlined.
  assert.match(SOURCE, /const DECLARE_URL = 'missions\/api\/branches'/)
  assert.match(SOURCE, /className: 'missions-declare-label' \}, 'Branch'/)
  assert.match(SOURCE, /className: 'missions-declare-label' \}, 'Base'/)
  assert.match(SOURCE, /key: mission\.key, folder: folderName, branch: branch\.trim\(\), base: base\.trim\(\)/)
  assert.match(SOURCE, /disabled: saving \|\| !dirty/)
  // The field is prefilled with the conventional name as long as nothing is
  // declared; a declared value still wins and nothing is written before
  // Save.
  assert.match(SOURCE, /React\.useState\(branchFieldValue\(mission\)\)/)
  assert.match(SOURCE, /function branchFieldValue\(mission = \{\}\)/)
  assert.match(SOURCE, /function suggestBranch\(mission = \{\}\)/)
  assert.match(SOURCE, /onSaved: applyDeclaration/)
  // The drawer is remounted when the mission changes: otherwise Save would write
  // the previous mission's values into the next one.
  assert.match(SOURCE, /h\(MissionDrawer, \{\s*key: selected\.key,\s*mission: selected,/)
  assert.match(SOURCE, /local only, nothing to commit/)
  // A state conflict blocks the session: the drawer must say so, and the note no
  // longer points to the folder for a state no form fixes.
  assert.match(SOURCE, /state labels conflict/)
  assert.match(SOURCE, /Session blocked: \$\{blocker\}\./)
  assert.match(SOURCE, /role: declareNote\.error \? 'alert' : 'status'/)
  assert.match(SOURCE, /onSaved\?\.\(data\)/)
  assert.match(SOURCE, /function executionBlocker\(mission = \{\}\)/)
  assert.match(SOURCE, /Session blocked: \$\{blocker\}/)
  assert.match(SOURCE, /disabled: blocker !== null/)
  assert.match(SOURCE, /'aria-describedby': blocker \? 'missions-session-blocked' : undefined/)
})

test('the session prompt carries the declared branch and base', () => {
  assert.match(SOURCE, /Branch: \$\{mission\.branch\}; base: \$\{mission\.base\}\./)
})

test('the session prompt forbids the merge and the write on main', () => {
  assert.match(SOURCE, /Guardrail: you never merge the PR/)
  assert.match(SOURCE, /you never write on main/)
  assert.match(SOURCE, /the requester's gestures/)
})

test('the session prompt names the current step, not the whole chain', () => {
  assert.match(SOURCE, /const step = missionStep\(mission\)/)
  assert.match(SOURCE, /Current step: \$\{step\} \(status \$\{mission\.state\}\)/)
  assert.match(SOURCE, /Each step plays in a new session/)
  // The whole chain invited a session to run several steps.
  assert.doesNotMatch(SOURCE, /Follow the workspace workflow/)
})

test('the session button names the current step', () => {
  assert.match(SOURCE, /const sessionLabel = mission\.state === 'ready-for-prod'/)
  // The name travels in the tooltip and the accessible label: the icon has no text.
  assert.match(SOURCE, /title: blocker \?\? \(mission\.state === 'in-review' \? validateLabel : sessionLabel\)/)
  assert.match(SOURCE, /'aria-label': mission\.state === 'in-review' \? validateLabel : sessionLabel,/)
})

/** The accessible name of a drawer gesture: its aria-label, else its text. */
function gestureName(node) {
  return (node.props['aria-label'] ?? textOf(node) ?? '').trim()
}

/** The action button whose accessible name is exactly this label. */
function gestureButton(tree, label) {
  return findAll(tree, 'button').find((node) => gestureName(node) === label) ?? null
}

/** The session button, whose label ends with the current step. */
function sessionButton(tree) {
  return findAll(tree, 'button').find((node) => /^Start a session/.test(gestureName(node))) ?? null
}

/** The drawer's feedback button, or null when the mission renders none. */
function feedbackButton(tree) {
  return gestureButton(tree, 'Check feedback')
}

function blindReviewButton(tree) {
  return gestureButton(tree, 'Blind review')
}

/** The drawer's test-check button, or null when the mission renders none. */
function testsButton(tree) {
  return gestureButton(tree, 'Check the tests')
}

/** The colleagues' validation button, or null when the mission renders none. */
function validationButton(tree) {
  return gestureButton(tree, 'PR validated')
}

/** The footer bar's gestures, in order: named buttons and links. */
function rowGestures(actions) {
  return findAll(actions, 'button').concat(findAll(actions, 'a'))
}

/** The tooltip container of a disableable gesture, or `null`. */
function containerOf(renderedTree, renderedButton) {
  if (renderedButton === null || renderedButton === undefined) return null
  return findAll(renderedTree, 'span').find(
    (node) => node.props.className === 'missions-tip-anchor' && findAll(node, 'button').includes(renderedButton),
  ) ?? null
}

/** A gesture's tooltip: its container's when it can be disabled. */
function tooltipOf(renderedTree, renderedButton) {
  if (renderedButton === null || renderedButton === undefined) return null
  if (renderedButton.props['data-tip'] !== undefined) return renderedButton.props['data-tip']
  if (renderedButton.props.title !== undefined) return renderedButton.props.title
  const containerNode = containerOf(renderedTree, renderedButton)
  return containerNode === null ? null : containerNode.props['data-tip'] ?? null
}

/** Opens the More menu of a rendered drawer, and returns the drawer after its state. */
function openMore(renderedView) {
  const more = findAll(renderedView.tree, 'button').find((node) => textOf(node) === 'More')
  assert.ok(more, 'the “More” gesture is rendered')
  more.props.onClick()
  return renderedView.rerender()
}

/** A More menu item, by the start of its label. */
function itemDeMore(tree, label) {
  return findAll(tree, 'button').concat(findAll(tree, 'a')).find((node) => (
    node.props.role === 'menuitem'
    && textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label')).startsWith(label)
  )) ?? null
}

test('should render the feedback, the blind review and the validation in review', () => {
  const { tree } = mountDrawer({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated })
  const feedbackList = feedbackButton(tree)
  assert.ok(feedbackList, 'the feedback button must be rendered in review')

  // The colleagues' validation is the review's gesture: it is the
  // primary, named, and the last of the bar.
  const validation = validationButton(tree)
  assert.ok(validation, 'the “PR validated” button must be rendered in review')
  assert.equal(validation.props.className, 'missions-action missions-action--primary')
  assert.equal(validation.props.disabled, false)
  assert.equal(tooltipOf(tree, validation), 'PR validated')
  assert.equal(validation.props.title, 'PR validated', 'the text primary names its gesture')
  assert.equal(validation.props['aria-label'], 'PR validated')
  assert.equal(textOf(validation), 'PR validated', 'the primary is a text button')
  assert.equal(findAll(validation, 'svg').length, 0, 'the primary carries no icon')
  assert.equal(validation.props['aria-describedby'], undefined)
  assert.equal(typeof validation.props.onClick, 'function')

  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.ok(actions, 'the drawer must render the action bar')
  const buttonList = findAll(actions, 'button')
  const iFeedback = buttonList.findIndex((node) => gestureName(node) === 'Check feedback')
  const blindIndex = buttonList.findIndex((node) => gestureName(node) === 'Blind review')
  const iValidation = buttonList.findIndex((node) => gestureName(node) === 'PR validated')
  assert.equal(blindIndex, iFeedback + 1, 'the blind review follows the feedback')
  const testsIndex = buttonList.findIndex((node) => gestureName(node) === 'Check the tests')
  assert.equal(testsIndex, blindIndex + 1, 'the test check follows the blind review')
  assert.equal(
    buttonList.findIndex((node) => gestureName(node) === 'Pin'),
    testsIndex + 1,
    'the test check stays before the pin',
  )
  assert.equal(iValidation, buttonList.length - 1, 'the validation is the last gesture')
  // Splitting is a rare gesture: it moved to the More menu, not the row.
  assert.equal(buttonList.some((node) => gestureName(node) === 'Split into several PRs'), false)
  // The step's session no longer makes sense: the review is done by colleagues.
  assert.equal(sessionButton(tree), null, 'no step session in review')
})

test('outside review, the drawer renders no “PR validated” and keeps the step session', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod']) {
    const { tree } = mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(validationButton(tree), null, `no validation for ${state}`)
    assert.ok(sessionButton(tree), `the step session stays rendered for ${state}`)
  }
  // In done, the primary is the archive: no session is played there.
  const done = mountDrawer({ ...MISSION, state: 'done', updatedAt: MISSION.updated }).tree
  assert.equal(validationButton(done), null, 'no validation for done')
  assert.equal(sessionButton(done), null, 'a done mission plays no session')
  assert.ok(findAll(done, 'button').find((node) => gestureName(node) === 'Archive'), 'the archive is done’s gesture')
})

test('outside review, the drawer renders no feedback button', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod', 'done', 'blocked', null]) {
    const { tree } = mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(feedbackButton(tree), null, `no feedback button for ${state}`)
  }
})

test('the feedback button is disarmed by the same lock as the session', () => {
  const cas = [
    [{ branch: null, base: 'main' }, 'branch is not declared, set it below or in the mission folder'],
    [{ branch: 'fix/mis-42', base: null }, 'base branch is not declared, set it below or in the mission folder'],
    [
      { branch: 'fix/mis-42', base: 'main', stateConflict: ['in-review', 'ready'] },
      'state labels conflict (in-review, ready), keep one',
    ],
  ]

  for (const [patch, message] of cas) {
    const { tree } = mountDrawer({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated, ...patch })
    const renderedButton = feedbackButton(tree)
    assert.ok(renderedButton, `the button stays rendered, disarmed: ${message}`)
    assert.equal(renderedButton.props.disabled, true)
    // The tooltip says why the gesture is closed; the name itself stays the gesture.
    assert.equal(tooltipOf(tree, renderedButton), message)
    assert.equal(renderedButton.props['aria-label'], 'Check feedback')
    assert.equal(renderedButton.props['aria-describedby'], 'missions-session-blocked')
    // The colleagues' validation is disarmed by the same lock.
    const validation = validationButton(tree)
    assert.ok(validation, `the validation stays rendered, disarmed: ${message}`)
    assert.equal(validation.props.disabled, true)
    assert.equal(tooltipOf(tree, validation), message)
    assert.equal(validation.props.title, message, 'the primary button states the lock in its tooltip')
    assert.equal(validation.props['aria-label'], 'PR validated')
    assert.equal(validation.props['aria-describedby'], 'missions-session-blocked')
    // The message is really rendered under the button, and the note cites it.
    assert.match(textOf(tree), new RegExp(`Session blocked: ${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  }
})

test('should not render “Blind review” outside review', () => {
  // Given the states outside review, done included
  // When the drawer renders its action row
  // Then the blind review is absent
  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod', 'done', null, 'unknown']) {
    const { tree } = mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(blindReviewButton(tree), null, `no blind review in ${state}`)
  }
})

test('should disarm the blind review with the session lock', () => {
  // Given a mission in review whose declared field is missing, or whose
  // states contradict each other
  const cases = [
    [{ project: null }, 'repository is not declared, choose it below or in the mission folder'],
    [{ branch: null }, 'branch is not declared, set it below or in the mission folder'],
    [{ base: null }, 'base branch is not declared, set it below or in the mission folder'],
    [
      { stateConflict: ['in-progress', 'in-review'] },
      'state labels conflict (in-progress, in-review), keep one',
    ],
  ]

  // When the drawer opens on each of these cases
  for (const [patch, message] of cases) {
    const { tree } = mountDrawer({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated, ...patch })
    const button = blindReviewButton(tree)
    // Then the button stays rendered, disarmed, its tooltip says the lock
    assert.ok(button, `the button stays rendered and disabled: ${message}`)
    assert.equal(button.props.disabled, true)
    assert.equal(tooltipOf(tree, button), message)
    assert.equal(button.props['aria-label'], 'Blind review')
    assert.equal(button.props['aria-describedby'], 'missions-session-blocked')
    assert.match(textOf(tree), new RegExp(`Session blocked: ${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  }
})

test('should open the named session with the blind prompt on click, without sending', async () => {
  // Given a mission in review that declares its repository, branch and base
  const mission = {
    ...MISSION,
    state: 'in-review',
    repo: '~/projects/missions',
    url: 'https://github.com/daedalforge/missions/issues/42',
    updatedAt: MISSION.updated,
  }
  const { services, recordedCalls } = namingServices()
  const spy = usageSpy()
  try {
    const { tree } = mountDrawer(mission, { services, workspaceId: 'w' })

    // When the requester clicks the blind review
    await blindReviewButton(tree).props.onClick()

    // Then the session is born in the workspace, is named, then opens
    assert.deepEqual(recordedCalls.created, [{ workspaceId: 'w' }])
    assert.deepEqual(recordedCalls.renamed, ['MIS-42 · blind review'])
    assert.deepEqual(recordedCalls.opened, ['s-new'])
    assert.deepEqual(recordedCalls.orderList, ['rename', 'open'], 'the name lands before the session opens')
    assert.deepEqual(recordedCalls.startSession, [], 'the named path is the only gesture')
    // Then the prompt goes as a draft only, nothing is sent
    assert.deepEqual(recordedCalls.prompted, [blindReviewPrompt(mission)])
    assert.doesNotMatch(recordedCalls.prompted[0], /Current step/)
    // Then the click is counted once
    spy.gestureEntry('mission.blind-review')
  } finally {
    spy.restore()
  }
})

test('should render the test check in progress and in review only', () => {
  // Given the two states of the gesture's window
  // When the drawer renders its action row
  for (const state of ['in-progress', 'in-review']) {
    const { tree } = mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated })
    const button = testsButton(tree)
    // Then the button is a text button named by its title and its accessible name
    assert.ok(button, `the test check must be rendered in ${state}`)
    assert.equal(button.props.className, 'missions-action')
    assert.equal(button.props.title, 'Check the tests')
    assert.equal(button.props['aria-label'], 'Check the tests')
    assert.equal(textOf(button), 'Check the tests')
    assert.equal(findAll(button, 'svg').length, 0, 'the gesture is a text button')
    // Then its place in the row follows the state: first secondary in progress,
    // after the blind review in review
    const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
    const gestures = rowGestures(actions).map(gestureName)
    assert.equal(
      gestures.indexOf('Check the tests'),
      state === 'in-progress' ? 0 : gestures.indexOf('Blind review') + 1,
      `the test check sits at its place in ${state}`,
    )
  }
  // Then it is absent from every other state, an unknown one included
  for (const state of ['to-refine', 'ready', 'ready-for-prod', 'done', null, 'unknown']) {
    const { tree } = mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(testsButton(tree), null, `no test check in ${state}`)
  }
})

test('should disarm the test check with the session lock', () => {
  // Given a mission in progress or in review whose declared field is missing,
  // or whose states contradict each other
  const cases = [
    [{ project: null }, 'repository is not declared, choose it below or in the mission folder'],
    [{ branch: null }, 'branch is not declared, set it below or in the mission folder'],
    [{ base: null }, 'base branch is not declared, set it below or in the mission folder'],
    [
      { stateConflict: ['in-progress', 'in-review'] },
      'state labels conflict (in-progress, in-review), keep one',
    ],
  ]

  // When the drawer opens on each of these cases
  for (const state of ['in-progress', 'in-review']) {
    for (const [patch, message] of cases) {
      const { tree } = mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated, ...patch })
      const button = testsButton(tree)
      // Then the button stays rendered, disarmed, its tooltip says the lock
      assert.ok(button, `the button stays rendered and disabled: ${message}`)
      assert.equal(button.props.disabled, true)
      assert.equal(tooltipOf(tree, button), message)
      assert.equal(button.props['aria-label'], 'Check the tests')
      assert.equal(button.props['aria-describedby'], 'missions-session-blocked')
      assert.match(textOf(tree), new RegExp(`Session blocked: ${message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    }
  }
})

test('should open the named test-check session with the prompt on click, without sending', async () => {
  // Given a mission in review that declares its repository, branch and base
  const mission = {
    ...MISSION,
    state: 'in-review',
    repo: '~/projects/missions',
    url: 'https://github.com/daedalforge/missions/issues/42',
    updatedAt: MISSION.updated,
  }
  const { services, recordedCalls } = namingServices()
  const spy = usageSpy()
  try {
    const { tree } = mountDrawer(mission, { services, workspaceId: 'w' })

    // When the requester clicks the test check
    await testsButton(tree).props.onClick()

    // Then the session is born in the workspace, is named, then opens
    assert.deepEqual(recordedCalls.created, [{ workspaceId: 'w' }])
    assert.deepEqual(recordedCalls.renamed, ['MIS-42 · test check'])
    assert.deepEqual(recordedCalls.opened, ['s-new'])
    assert.deepEqual(recordedCalls.orderList, ['rename', 'open'], 'the name lands before the session opens')
    assert.deepEqual(recordedCalls.startSession, [], 'the named path is the only gesture')
    // Then the prompt goes as a draft only, nothing is sent
    assert.deepEqual(recordedCalls.prompted, [testsSessionPrompt(mission)])
    assert.doesNotMatch(recordedCalls.prompted[0], /Current step/)
    // Then the click is counted once
    spy.gestureEntry('mission.test-session')
  } finally {
    spy.restore()
  }
})

test('clicking the feedback opens a session with the dedicated prompt', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push({ id, prompt: options?.prompt }) }
        : null,
  }
  const { tree } = mountDrawer(
    {
      ...MISSION,
      state: 'in-review',
      repo: '~/projects/missions',
      url: 'https://github.com/daedalforge/missions/issues/42',
      updatedAt: MISSION.updated,
    },
    { services, workspaceId: 'w' },
  )

  await feedbackButton(tree).props.onClick()
  assert.equal(captures.length, 1)
  const prompt = captures[0].prompt

  // The key, the title, the ticket with its comments, and the project's clone.
  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.match(prompt, /gh issue view 42 -R daedalforge\/missions --json [^\n]*comments/)
  assert.match(prompt, /Project repository: ~\/projects\/missions\./)
  assert.match(prompt, /Branch: fix\/mis-42; base: main\./)
  // The PR is found by the branch; reviews and threads are read inline.
  assert.match(prompt, /gh pr list --head fix\/mis-42 --state all/)
  assert.match(prompt, /pulls\/<n>\/comments/)
  // The sorting, the five times and the gate: nothing leaves before validation.
  assert.match(prompt, /fix \/ change the ticket \/ answer \/ out of scope/)
  assert.match(prompt, /one remark per line — file:line/)
  assert.match(prompt, /stop and wait for the requester's explicit validation/)
  assert.match(prompt, /After the validation only, and for the validated lines only/)
  assert.match(prompt, /one commit per subject \(`<KEY>: <imperative>`\)/)
  assert.doesNotMatch(prompt, /fix on the branch and push/)
  // Journal and checklist stay the proofs; the guardrail is complete.
  assert.match(prompt, /Mission journal: /)
  assert.match(prompt, /Mission checklist: /)
  assert.match(prompt, /you never merge the PR/)
  assert.match(prompt, /you do not touch the labels/)
  assert.match(prompt, /you do not close the ticket/)
  // This is not the step's brief: the two prompts are not confused.
  assert.doesNotMatch(prompt, /You only do the review/)
})

test('“PR validated” opens a session with the review prompt, without rereading the diff', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push(options?.prompt) }
        : null,
  }
  const { tree } = mountDrawer(
    { ...MISSION, state: 'in-review', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const renderedButton = validationButton(tree)
  await renderedButton.props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0], /Current step: review \(status in-review\)\./)
  assert.match(captures[0], /You only do the review/)
  assert.match(captures[0], /the review of the diff is your colleagues'/)
  assert.match(captures[0], /you record their validation on each PR/)
  assert.match(captures[0], /citing the verdict and its date/)
  assert.doesNotMatch(captures[0], /every acceptance criterion carries its proof/)
  assert.doesNotMatch(captures[0], /the scope and the tests hold/)
  assert.match(captures[0], /you set the ready-for-prod label/)
  assert.match(captures[0], /without a cited validation/)
  assert.match(captures[0], /Playbook to read: playbook\/review\.md/)
  assert.doesNotMatch(captures[0], /Project repository/)
  // Rereading the diff is no longer the gesture: yesterday's brief does not return.
  assert.doesNotMatch(captures[0], /every criterion with its proof, the diff/)
  assert.doesNotMatch(captures[0], /you approve/)
})

test('outside review, the session button keeps yesterday’s prompt', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push(options?.prompt) }
        : null,
  }
  const { tree } = mountDrawer(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const renderedButton = sessionButton(tree)
  await renderedButton.props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0], /Current step: execution \(status ready\)\./)
  assert.match(captures[0], /You only do the execution/)
})

test('a click on Start a session writes no note and creates only one session', async () => {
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
  const { tree, setters } = mountDrawer(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const renderedButton = sessionButton(tree)
  await renderedButton.props.onClick()

  // A single gesture: startSession. connectWorkspace would create a blank session
  // that startSession would take over at once, for one more round trip. This fake
  // does not mount the session controller: the reference path stays the only
  // gesture, and the session opens without a name — the case of a shell without a controller.
  assert.equal(connected.length, 0)
  assert.equal(opened.length, 1)
  assert.equal(opened[0].id, 'w')
  // No note: DSH unmounts the drawer as soon as the session opens, the note lived
  // less than 50 ms and read like an error.
  const notes = setters.filter((value) => typeof value === 'string' && /session/i.test(value))
  assert.deepEqual(notes, [])
})

test('a session the shell refuses leaves a short, readable note', async () => {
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
  const { tree, setters } = mountDrawer(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  const renderedButton = sessionButton(tree)
  await renderedButton.props.onClick()

  assert.ok(setters.includes('Session not opened: workspace/not-found'))
})

/**
 * The session controller of a drawer that names: creation returns an id, the
 * rename keeps the title, the composer keeps the draft, and the
 * navigation keeps the open session. `rename` is replaced to judge a
 * shell refusal.
 */
function namingServices({ rename = (title) => ({ ok: true, value: { title, seq: 4 } }) } = {}) {
  const recordedCalls = { startSession: [], created: [], renamed: [], prompted: [], opened: [], orderList: [] }
  return {
    recordedCalls,
    services: {
      getService: (name) => {
        if (name === 'uiWorkspace') {
          return {
            startSession: () => recordedCalls.startSession.push(true),
            openSession: (sessionId) => {
              recordedCalls.opened.push(sessionId)
              recordedCalls.orderList.push('open')
            },
          }
        }
        if (name === 'sessions') {
          return {
            create: async (options) => {
              recordedCalls.created.push(options)
              return 's-new'
            },
            using: async (sessionId, options, run) => run({
              binding: {
                session: {
                  rename: async (title) => {
                    recordedCalls.renamed.push(title)
                    recordedCalls.orderList.push('rename')
                    return rename(title)
                  },
                },
              },
            }),
          }
        }
        if (name === 'conversation') {
          return { input: { requestDraftInitialization: (binding, options) => recordedCalls.prompted.push(options.prompt) } }
        }
        return null
      },
    },
  }
}

test('the drawer creates the session, names it, then opens its draft', async () => {
  const { services, recordedCalls } = namingServices()
  const { tree } = mountDrawer(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  await sessionButton(tree).props.onClick()

  // The session is born in the mission's workspace, and its name is set before
  // it is published: the sidebar never shows it without a title.
  assert.deepEqual(recordedCalls.created, [{ workspaceId: 'w' }])
  assert.deepEqual(recordedCalls.renamed, ['MIS-42 · execution'])
  assert.deepEqual(recordedCalls.opened, ['s-new'])
  // startSession creates and opens at once, without returning an identity: it cannot
  // name, so it stays the fallback of a shell without a session controller.
  assert.deepEqual(recordedCalls.startSession, [])
  // The prompt stays a draft: it goes into the composer, nothing is sent.
  assert.equal(recordedCalls.prompted.length, 1)
  assert.match(recordedCalls.prompted[0], /Current step: execution \(status ready\)\./)
})

test('each drawer gesture names its session', async () => {
  const cas = [
    ['the step session', { state: 'ready' }, (renderedView) => sessionButton(renderedView.tree), 'MIS-42 · execution'],
    ['the validated review', { state: 'in-review' }, (renderedView) => validationButton(renderedView.tree), 'MIS-42 · review'],
    ['the feedback', { state: 'in-review' }, (renderedView) => feedbackButton(renderedView.tree), 'MIS-42 · feedback'],
    ['the mission validation', { state: 'ready' }, (renderedView) => itemDeMore(openMore(renderedView), 'Validate the mission'), 'MIS-42 · validation'],
    ['the blind review', { state: 'in-review' }, (renderedView) => blindReviewButton(renderedView.tree), 'MIS-42 · blind review'],
    ['the test check', { state: 'in-review' }, (renderedView) => testsButton(renderedView.tree), 'MIS-42 · test check'],
    ['the free session', { state: 'ready' }, (renderedView) => itemDeMore(openMore(renderedView), 'Start a free session'), 'MIS-42 · question'],
    ['the PR splitting', { state: 'in-review' }, (renderedView) => itemDeMore(openMore(renderedView), 'Split into several PRs'), 'MIS-42 · splitting'],
  ]

  for (const [gestureEntry, patch, findMatch, titleText] of cas) {
    const { services, recordedCalls } = namingServices()
    const renderedView = mountDrawer(
      { ...MISSION, ...patch, updatedAt: MISSION.updated },
      { services, workspaceId: 'w' },
    )
    const renderedButton = findMatch(renderedView)
    assert.ok(renderedButton, `${gestureEntry}: the button must be rendered`)
    await renderedButton.props.onClick()
    assert.deepEqual(recordedCalls.renamed, [titleText], `${gestureEntry}: the session carries its name`)
  }
})

test('a refused rename removes neither the draft nor the session', async () => {
  const { services, recordedCalls } = namingServices({
    rename: () => ({ ok: false, error: { message: 'session/title-invalid' } }),
  })
  const { tree } = mountDrawer(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  await sessionButton(tree).props.onClick()

  // The shell refuses the title; the gesture stays whole: draft set, session
  // open. A name is not a condition for working.
  assert.deepEqual(recordedCalls.renamed, ['MIS-42 · execution'])
  assert.equal(recordedCalls.prompted.length, 1)
  assert.deepEqual(recordedCalls.opened, ['s-new'])
})

test('the prompt is no longer built inline in the drawer template', async () => {
  const template = await readFile(new URL('../src/client.template.js', import.meta.url), 'utf8')

  // The drawer calls the helpers: the prompt string lives in lib/view.js.
  assert.match(template, /const prompt = missionSessionPrompt\(mission\)/)
  assert.match(template, /const feedbackPrompt = feedbackSessionPrompt\(mission\)/)
  assert.doesNotMatch(template, /Guardrail: you never merge the PR/)
  assert.doesNotMatch(template, /Each step plays in a new session/)
  // The bundle itself carries both helpers and the button.
  assert.match(SOURCE, /function missionSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /function feedbackSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /const FEEDBACK_BRIEF =/)
  assert.match(SOURCE, /Check feedback/)
  assert.match(SOURCE, /const validateLabel = 'PR validated'/)
  assert.match(SOURCE, /mission\.state === 'in-review'/)
  // The free session follows the same path: its prompt lives nearby, not inline.
  assert.match(template, /const freePrompt = freeSessionPrompt\(mission\)/)
  assert.match(SOURCE, /function freeSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /const FREE_BRIEF =/)
  // The validation session follows the same path: prompt in lib/view.js, button
  // in the template, and the gesture label.
  assert.match(template, /const validationPrompt = validationSessionPrompt\(mission\)/)
  assert.match(SOURCE, /function validationSessionPrompt\(mission = \{\}\)/)
  assert.match(SOURCE, /const VALIDATION_BRIEF =/)
  assert.match(SOURCE, /const validationLabel = 'Validate the mission'/)
  assert.match(SOURCE, /stateInRange\(mission\.state, 'ready', 'in-review'\) && \(mission\.tracker === 'github' \|\| mission\.tracker === 'jira'\)/)
  assert.match(template, /const blindPrompt = blindReviewPrompt\(mission, \{ workspaceRoot \}\)/)
  assert.match(SOURCE, /function blindReviewPrompt\(mission = \{\}, \{ workspaceRoot = null \} = \{\}\)/)
  assert.match(SOURCE, /const BLIND_REVIEW_BRIEF =/)
  assert.match(SOURCE, /const blindLabel = 'Blind review'/)
  // The test check follows the same path: its prompt in lib/view.js, its label
  // and its button in the template, its session name and its usage entry.
  assert.match(template, /const testsPrompt = testsSessionPrompt\(mission, \{ workspaceRoot \}\)/)
  assert.match(SOURCE, /function testsSessionPrompt\(mission = \{\}, \{ workspaceRoot = null \} = \{\}\)/)
  assert.match(SOURCE, /const TESTS_BRIEF =/)
  assert.match(SOURCE, /const testsLabel = 'Check the tests'/)
  assert.match(template, /const startTestsSession = \(\) => \{/)
  assert.match(template, /track\('mission\.test-session'\)/)
  assert.match(template, /sessionName\('test check'\)/)
})

/** The drawer's free session button, or null when the mission renders none. */
function freeButton(tree) {
  return gestureButton(tree, 'Start a free session')
}

/** The items of the More menu, in document order. */
function moreItemsOf(renderedView) {
  const more = findAll(renderedView.tree, 'button').find((node) => textOf(node) === 'More')
  if (more === undefined) return []
  const tree = openMore(renderedView)
  const menu = findAll(tree, 'div').find((node) => node.props.role === 'menu')
  return menu === undefined ? [] : flat(menu.children).filter((node) => node && node.props && node.props.role === 'menuitem')
}

test('should name the mission bar by state, with a text primary and a More menu', () => {
  // Given a mission in review.
  const { tree } = mountDrawer({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated })

  // When the bar renders.
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.ok(actions, 'the drawer renders a named bar')
  const buttons = findAll(actions, 'button')

  // Then the secondaries, the pin and More are named, the primary is a text button.
  assert.deepEqual(
    buttons.slice(0, 5).map(gestureName),
    ['Check feedback', 'Blind review', 'Check the tests', 'Pin', 'More'],
  )
  const primary = buttons.at(-1)
  assert.equal(gestureName(primary), 'PR validated')
  assert.equal(textOf(primary), 'PR validated')
  assert.match(primary.props.className, /missions-action--primary/)
  assert.equal(findAll(primary, 'svg').length, 0, 'the primary is a text button')
  assert.equal(sessionButton(tree), null, 'the review replaces the step session with its validation')
})

test('should put every rare mission gesture in More, named and described', () => {
  // Given a mission in review, translated and linked to its tracker.
  const mission = {
    ...MISSION,
    state: 'in-review',
    updatedAt: MISSION.updated,
    url: 'https://github.com/daedalforge/missions/issues/42',
    translations: { reference: 'fr', locales: ['fr', 'en'] },
  }
  const renderedView = mountDrawer(mission)
  const tree = openMore(renderedView)

  // Then every rare gesture is a named menu item with its description.
  const labels = flat(findAll(tree, 'div').find((node) => node.props.role === 'menu').children)
    .filter((node) => node && node.props && node.props.role === 'menuitem')
    .map((node) => textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label')))
  assert.deepEqual(labels, ['Validate the mission', 'Tolgee import', 'Split into several PRs', 'Open on the tracker', 'Start a free session'])
  for (const label of labels) {
    const item = itemDeMore(tree, label)
    assert.equal(textOf(findAll(item, 'span').find((span) => span.props.className === 'missions-menu-desc')).length > 0, true)
  }
  // The menu closes before its gesture runs.
  const validate = itemDeMore(tree, 'Validate the mission')
  assert.equal(validate.props.disabled, false)
})

test('should render Archive as the primary of a done mission, with no session', () => {
  // Given a done mission.
  const { tree } = mountDrawer({ ...MISSION, state: 'done', updatedAt: MISSION.updated })

  // Then the archive is the text primary, and no session survives.
  const archive = findAll(tree, 'button').find((node) => textOf(node) === 'Archive')
  assert.ok(archive, 'the archive button is rendered')
  assert.match(archive.props.className, /missions-action--primary/)
  assert.equal(sessionButton(tree), null)
  assert.equal(feedbackButton(tree), null)
})

test('should render the ship session as the primary and the checkout danger in More', () => {
  // Given a mission ready to ship.
  const renderedView = mountDrawer({ ...MISSION, state: 'ready-for-prod', repo: '~/projects/missions', updatedAt: MISSION.updated })
  const session = sessionButton(renderedView.tree)
  assert.equal(gestureName(session), 'Start a session — ship')
  assert.match(session.props.className, /missions-action--primary/)

  // When More opens, the destructive gesture is there, named and marked.
  const tree = openMore(renderedView)
  const close = itemDeMore(tree, 'Close the local checkout')
  assert.ok(close)
  assert.match(close.props.className, /missions-menu-item--danger/)
  assert.equal(findAll(renderedView.tree, 'button').some((node) => /close the local checkout/i.test(gestureName(node))), false)
})

test('should name the in-progress step session after the execution step', () => {
  const { tree } = mountDrawer({ ...MISSION, state: 'in-progress', updatedAt: MISSION.updated })
  assert.equal(gestureName(sessionButton(tree)), 'Start a session — execution')
})

test('should open the step session from the primary with the mission prompt', async () => {
  const captures = []
  const services = { getService: () => ({ startSession: (id, options) => captures.push({ id, prompt: options?.prompt }) }) }
  const { tree } = mountDrawer({ ...MISSION, state: 'in-progress', updatedAt: MISSION.updated }, { services })

  await sessionButton(tree).props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0].prompt, /Current step: execution/)
  assert.match(captures[0].prompt, /Guardrail: you never merge the PR/)
})

test('should open the review session from the secondary, without rereading the diff', async () => {
  const captures = []
  const services = { getService: () => ({ startSession: (id, options) => captures.push({ id, prompt: options?.prompt }) }) }
  const { tree } = mountDrawer({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated }, { services })

  await feedbackButton(tree).props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0].prompt, /Check the PR feedback|feedback/i)
  assert.doesNotMatch(captures[0].prompt, /gh pr diff/)
})

test('should open the rare sessions from More, never from the bar', async () => {
  const captures = []
  const services = { getService: () => ({ startSession: (id, options) => captures.push({ id, prompt: options?.prompt }) }) }
  const mission = { ...MISSION, state: 'in-review', updatedAt: MISSION.updated }
  const tree = openMore(mountDrawer(mission, { services }))

  await itemDeMore(tree, 'Validate the mission').props.onClick()
  await itemDeMore(tree, 'Split into several PRs').props.onClick()
  await itemDeMore(tree, 'Start a free session').props.onClick()

  assert.equal(captures.length, 3)
  assert.match(captures[0].prompt, /validation of the mission need/)
  assert.match(captures[0].prompt, /MIS-42/)
  assert.match(captures[1].prompt, /split|splitting/i)
  assert.match(captures[2].prompt, /free session|question/i)
})

test('should disarm the primary and the secondary with the session lock', () => {
  // Given a mission whose branch is not declared.
  const { tree } = mountDrawer({ ...MISSION, state: 'in-review', branch: null, updatedAt: MISSION.updated })

  // Then the primary and the secondary are still named, but closed.
  const primary = validationButton(tree)
  const secondary = feedbackButton(tree)
  for (const button of [primary, secondary]) {
    assert.ok(button)
    assert.equal(button.props.disabled, true)
    assert.equal(button.props['aria-describedby'], 'missions-session-blocked')
  }
  assert.match(textOf(tree), /Session blocked: branch is not declared/)
})

test('should confirm the archive through the panel modal, naming the folders', async () => {
  // Given a done mission and a fetch spy.
  const recordedCalls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    recordedCalls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null })
    return { ok: true, status: 200, json: async () => ({ archived: 'missions/archives/MIS-42', folder: 'MIS-42' }) }
  }
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'done', updatedAt: MISSION.updated })
    const archive = findAll(renderedView.tree, 'button').find((node) => textOf(node) === 'Archive')

    // When the primary is clicked, nothing is written: the modal names the move.
    archive.props.onClick()
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive').length, 0, 'the first click writes nothing')
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog, 'the panel modal is rendered')
    assert.equal(dialog.props.role, 'dialog')
    assert.match(textOf(dialog), /missions\/MIS-42\//)
    assert.match(textOf(dialog), /missions\/archives\/MIS-42\//)

    // Then the modal's confirm is the second click that posts.
    const confirm = findAll(dialog, 'button').find((node) => textOf(node) === 'Confirm archive')
    await confirm.props.onClick()
    const posts = recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive')
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body, { key: 'MIS-42', project: 'missions' })
    const actions = recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage' && recordedCall.body?.element === 'mission.action')
    assert.deepEqual(actions.map((recordedCall) => recordedCall.body), [{ element: 'mission.action', detail: 'archive' }], 'one archive, one single counted gesture')
  } finally {
    globalThis.fetch = realValue
  }
})

test('should confirm the local checkout from More, naming the real worktrees', async () => {
  const recordedCalls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    recordedCalls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null })
    if (String(url) === 'missions/api/repositories') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          repositories: [
            { kind: 'worktree', name: 'missions-MIS-42-checkout', branch: 'fix/mis-42', path: '/w/missions-MIS-42-checkout', main: { name: 'missions', path: '/w/missions' } },
            { kind: 'worktree', name: 'elsewhere', branch: 'other', path: '/w/elsewhere', main: { name: 'missions', path: '/w/missions' } },
          ],
        }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ branch: 'fix/mis-42', base: 'main', cloneSha: 'abc1234', worktreesRemoved: ['/w/missions-MIS-42-checkout'] }),
    }
  }
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'ready-for-prod', repo: '~/projects/missions', updatedAt: MISSION.updated })
    const tree = openMore(renderedView)
    const close = itemDeMore(tree, 'Close the local checkout')

    // When the rare danger opens its modal, nothing is deleted yet.
    close.props.onClick()
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/local-close').length, 0)
    await nextTurn()
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog)
    assert.match(textOf(dialog), /fix\/mis-42/)
    assert.match(textOf(dialog), /missions-MIS-42-checkout/, 'the modal names the worktree read, not a derived name')
    assert.match(textOf(dialog), /\/w\/missions-MIS-42-checkout/)
    assert.doesNotMatch(textOf(dialog), /elsewhere/, 'a worktree of another branch stays outside')

    // Then the confirm posts the key and the project, once.
    await findAll(dialog, 'button').find((node) => textOf(node) === 'Close the checkout').props.onClick()
    const posts = recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/local-close')
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body, { key: 'MIS-42', project: 'missions' })
  } finally {
    globalThis.fetch = realValue
  }
})

test('should report a refused local close and keep the drawer open', async () => {
  const realValue = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url) === 'missions/api/repositories') return { ok: true, status: 200, json: async () => ({ repositories: [] }) }
    return { ok: false, status: 409, json: async () => ({ error: 'pull request #7 is not merged' }) }
  }
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'ready-for-prod', repo: '~/projects/missions', updatedAt: MISSION.updated })
    const close = itemDeMore(openMore(renderedView), 'Close the local checkout')
    close.props.onClick()
    await nextTurn()
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue, 'div').find((node) => node.props.className === 'missions-confirm')
    await findAll(dialog, 'button').find((node) => textOf(node) === 'Close the checkout').props.onClick()

    const note = renderedView.setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
    assert.equal(note.error, true)
    assert.match(note.text, /Local close refused: pull request #7 is not merged/)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should open the archive modal with the keyboard shortcut A', () => {
  // Given a done mission whose key listener is captured.
  const renderedView = mountDrawer({ ...MISSION, state: 'done', updatedAt: MISSION.updated })
  const keydown = []
  const realValue = globalThis.document.addEventListener
  globalThis.document.addEventListener = (type, fn) => { if (type === 'keydown') keydown.push(fn) }
  try {
    const effect = renderedView.effects.find((entry) => String(entry.fn).includes('runPrimary'))
    assert.ok(effect, 'the drawer sets its keyboard listener')
    effect.fn()

    // When A is pressed, the archive modal opens with its confirm.
    assert.equal(keydown.length, 1)
    keydown[0]({ key: 'a', target: { tagName: 'BODY' }, preventDefault() {} })
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog, 'the archive modal opens from the keyboard')
    assert.ok(findAll(dialog, 'button').find((node) => textOf(node) === 'Confirm archive'))
  } finally {
    globalThis.document.addEventListener = realValue
  }
})

test('should not open a session with S while the primary is blocked', async () => {
  // Given a mission without a branch, whose session is blocked.
  const captures = []
  const services = { getService: () => ({ startSession: (id, options) => captures.push(options?.prompt) }) }
  const renderedView = mountDrawer({ ...MISSION, branch: null, updatedAt: MISSION.updated }, { services })
  const keydown = []
  const realValue = globalThis.document.addEventListener
  globalThis.document.addEventListener = (type, fn) => { if (type === 'keydown') keydown.push(fn) }
  try {
    renderedView.effects.find((entry) => String(entry.fn).includes('runPrimary')).fn()
    keydown[0]({ key: 's', target: { tagName: 'BODY' }, preventDefault() {} })
    await nextTurn()

    // Then the shortcut obeys the same lock as the button: no session opens.
    assert.equal(captures.length, 0)
  } finally {
    globalThis.document.addEventListener = realValue
  }
})

test('should create, name, prefill and open the mission session', async () => {
  // Given the session controller that names what it creates.
  const { services, recordedCalls } = namingServices()
  const { tree } = mountDrawer(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  // When the primary session opens.
  await sessionButton(tree).props.onClick()

  // Then the session is created in the mission workspace, named before it is
  // opened, and the prompt is only drafted.
  assert.deepEqual(recordedCalls.created, [{ workspaceId: 'w' }])
  assert.deepEqual(recordedCalls.renamed, ['MIS-42 · execution'])
  assert.deepEqual(recordedCalls.opened, ['s-new'])
  assert.deepEqual(recordedCalls.orderList, ['rename', 'open'])
  assert.equal(recordedCalls.prompted.length, 1)
  assert.match(recordedCalls.prompted[0], /Current step: execution \(status ready\)\./)
  assert.deepEqual(recordedCalls.startSession, [], 'the naming controller replaces startSession')
})

test('should keep the draft and the session when the rename is refused', async () => {
  // Given a shell that refuses the title.
  const { services, recordedCalls } = namingServices({
    rename: () => ({ ok: false, error: { message: 'session/title-invalid' } }),
  })
  const { tree } = mountDrawer(
    { ...MISSION, state: 'ready', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  // When the session opens, the gesture stays whole: draft set, session opened.
  await sessionButton(tree).props.onClick()

  assert.deepEqual(recordedCalls.renamed, ['MIS-42 · execution'])
  assert.equal(recordedCalls.prompted.length, 1)
  assert.deepEqual(recordedCalls.opened, ['s-new'])
})

test('should draw the repository row with its name, branch, state, commit and age', () => {
  const { inner } = showRepositories(scanReady(REPO_SCAN))

  const worktree = findAll(inner, 'button').find((node) => node.props['data-repository'] === 'missions-gh20')
  assert.ok(worktree)
  assert.match(textOf(worktree), /missions-gh20/)
  assert.match(textOf(worktree), /gh-20-hover/)
  assert.match(textOf(worktree), /1 file/)
  assert.match(textOf(worktree), /gh-20: the hover/)
  assert.match(textOf(worktree), /3 h/)
  assert.match(textOf(worktree), /worktree/, 'the kind badge stays')
  assert.match(worktree.props['aria-label'], /missions-gh20, gh-20-hover, 1 file/)

  const clone = findAll(inner, 'button').find((node) => node.props['data-repository'] === 'zeta')
  assert.ok(clone)
  assert.match(textOf(clone), /main/)
  assert.match(textOf(clone), /clean/)
  assert.doesNotMatch(textOf(clone), /worktree/)
})

test('should say a refused session in the drawer, in one short line', async () => {
  const services = {
    getService: (name) => (name === 'uiWorkspace'
      ? { startSession: () => { throw new Error('workspace/not-found') } }
      : null),
  }
  const renderedView = mountDrawer(MISSION, { services })
  await sessionButton(renderedView.tree).props.onClick()

  const afterCall = renderedView.rerender()
  const note = findAll(afterCall, 'p').find((node) => String(node.props.className ?? '').includes('missions-drawer-note'))
  assert.ok(note)
  assert.match(textOf(note), /Session not opened: workspace\/not-found/)
})

test('should leave the folder when the second yes on ignored entries is refused', async () => {
  const realValue = globalThis.fetch
  const removes = []
  globalThis.fetch = async (url) => {
    if (String(url).includes('usage')) return { ok: true, status: 200, json: async () => ({}) }
    removes.push(String(url))
    return { ok: false, status: 409, json: async () => ({ error: 'ignored entries', ignored: true, files: ['.env'] }) }
  }
  try {
    const renderedView = repositoryDrawer(REPO_SCAN.repositories[2], { moreOpen: true })
    itemMore(renderedView.inner, 'Remove worktree').props.onClick()
    const withValue = renderedView.rerender()
    findAll(withValue.inner, 'button').find((node) => textOf(node) === 'Remove worktree').props.onClick()
    await nextTurn()

    // When the second modal's Cancel is clicked, nothing is removed.
    const second = renderedView.rerender()
    const dialog = findAll(second.inner, 'div').find((node) => node.props.className === 'missions-confirm')
    findAll(dialog, 'button').find((node) => textOf(node) === 'Cancel').props.onClick()
    await nextTurn()

    const final = renderedView.rerender()
    const banner = findAll(final.inner, 'div').find((node) => String(node.props.className ?? '').includes('missions-repos-gesture'))
    assert.match(textOf(banner), /Nothing was removed: missions-gh20 still holds ignored entry/)
    assert.equal(removes.filter((url) => url === 'missions/api/repositories/remove').length, 1, 'a single removal POST, without the second access')
  } finally {
    globalThis.fetch = realValue
  }
})
test('should keep the close confirm disabled until the worktrees are read', async () => {
  const realValue = globalThis.fetch
  let releaseHandler = null
  globalThis.fetch = () => new Promise((resolve) => {
    releaseHandler = () => resolve({ ok: true, status: 200, json: async () => ({ repositories: [] }) })
  })
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'ready-for-prod', repo: '~/projects/missions', updatedAt: MISSION.updated })
    itemDeMore(openMore(renderedView), 'Close the local checkout').props.onClick()
    const whileValue = renderedView.rerender()
    const dialog = findAll(whileValue, 'div').find((node) => node.props.className === 'missions-confirm')
    const confirm = findAll(dialog, 'button').find((node) => textOf(node) === 'Close the checkout')
    assert.equal(confirm.props.disabled, true, 'we do not confirm before knowing the checkouts')

    releaseHandler()
    await nextTurn()
    const afterCall = renderedView.rerender()
    const openNode = findAll(afterCall, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.equal(findAll(openNode, 'button').find((node) => textOf(node) === 'Close the checkout').props.disabled, false)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should name a failed worktree scan in the close modal', async () => {
  const realValue = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({ error: 'permission denied' }) })
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'ready-for-prod', repo: '~/projects/missions', updatedAt: MISSION.updated })
    itemDeMore(openMore(renderedView), 'Close the local checkout').props.onClick()
    await nextTurn()
    const afterCall = renderedView.rerender()
    const dialog = findAll(afterCall, 'div').find((node) => node.props.className === 'missions-confirm')

    const alert = findAll(dialog, 'p').find((node) => node.props.role === 'alert')
    assert.ok(alert)
    assert.match(textOf(alert), /The worktree scan failed: permission denied/)
    assert.doesNotMatch(textOf(dialog), /No linked checkout is listed/)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should open the review session from PR validated, with its prompt and its name', async () => {
  const { services, recordedCalls } = namingServices()
  const { tree } = mountDrawer(
    { ...MISSION, state: 'in-review', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )

  await validationButton(tree).props.onClick()

  // Then the primary creates the review session, named for the step it plays.
  assert.deepEqual(recordedCalls.created, [{ workspaceId: 'w' }])
  assert.deepEqual(recordedCalls.renamed, ['MIS-42 · review'])
  assert.match(recordedCalls.prompted[0], /Current step: review \(status in-review\)\./)
  assert.deepEqual(recordedCalls.opened, ['s-new'])
  assert.deepEqual(recordedCalls.orderList, ['rename', 'open'])
})

test('should name each rare gesture session', async () => {
  const cas = [
    ['ready', 'Validate the mission', 'MIS-42 · validation'],
    ['ready', 'Start a free session', 'MIS-42 · question'],
    ['in-review', 'Split into several PRs', 'MIS-42 · splitting'],
  ]
  for (const [state, label, name] of cas) {
    const { services, recordedCalls } = namingServices()
    const renderedView = mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated }, { services, workspaceId: 'w' })
    await itemDeMore(openMore(renderedView), label).props.onClick()
    assert.deepEqual(recordedCalls.renamed, [name], `${label} names its session`)
    assert.deepEqual(recordedCalls.orderList, ['rename', 'open'])
  }
})

test('should keep the feedback session name in the review', async () => {
  const { services, recordedCalls } = namingServices()
  const { tree } = mountDrawer(
    { ...MISSION, state: 'in-review', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )
  await feedbackButton(tree).props.onClick()
  assert.deepEqual(recordedCalls.renamed, ['MIS-42 · feedback'])
})

test('should read the repositories once on mount, and name an unreadable one', () => {
  const recordedCalls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(String(url))
    return { ok: true, status: 200, json: async () => REPO_SCAN }
  }
  try {
    const renderedView = showRepositories({ loading: true, data: null, error: null })
    const effectValue = renderedView.effects.find((entry) => String(entry.fn).includes('REPOSITORIES_URL'))
    assert.ok(effectValue, 'the view reads the scan on mount')
    effectValue.fn()
    return Promise.resolve().then(() => {
      assert.deepEqual(recordedCalls, ['missions/api/repositories'], 'a single GET, no other call')

      // And a scan that carries errors keeps the rows and names the refusal.
      const scan = { ...REPO_SCAN, errors: [{ name: 'broken', message: 'not a git repository' }] }
      const { inner } = showRepositories(scanReady(scan))
      assert.match(textOf(inner), /One repository was left unreadable: broken\./)
      assert.match(textOf(inner), /The scan did not stop for them\./)
    })
  } finally {
    globalThis.fetch = realValue
  }
})
test('should offer the free session for every state but done, in More', () => {
  const labelsOf = (mission) => moreItemsOf(mountDrawer(mission)).map((node) => (
    textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label'))
  ))
  for (const state of ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod']) {
    assert.equal(labelsOf({ ...MISSION, state, updatedAt: MISSION.updated }).includes('Start a free session'), true, `free session in ${state}`)
  }
  assert.equal(labelsOf({ ...MISSION, state: 'done', updatedAt: MISSION.updated }).includes('Start a free session'), false)
})

test('should offer Validate in More only from ready to review, on a named board', () => {
  const labelsOf = (mission) => moreItemsOf(mountDrawer(mission)).map((node) => (
    textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label'))
  ))
  for (const tracker of ['github', 'jira']) {
    for (const state of ['ready', 'in-progress', 'in-review']) {
      assert.equal(labelsOf({ ...MISSION, tracker, state, updatedAt: MISSION.updated }).includes('Validate the mission'), true, `${tracker} ${state}`)
    }
  }
  for (const state of ['to-refine', 'ready-for-prod', 'done', null]) {
    assert.equal(labelsOf({ ...MISSION, state, updatedAt: MISSION.updated }).includes('Validate the mission'), false, `validate en ${state}`)
  }
  assert.equal(labelsOf({ ...MISSION, tracker: null, state: 'ready', updatedAt: MISSION.updated }).includes('Validate the mission'), false)
})

test('should hide Check feedback outside review', () => {
  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod', 'done', null]) {
    assert.equal(feedbackButton(mountDrawer({ ...MISSION, state, updatedAt: MISSION.updated }).tree), null, `feedback in ${state}`)
  }
  assert.ok(feedbackButton(mountDrawer({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated }).tree))
})
test('should disable Clean up while a worktree gesture runs, and close the drawer it removes', async () => {
  const realValue = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ removed: true }) })
  try {
    // Given a repository gesture running in the panel, the cleanup is closed.
    const running = load(undefined, repositoriesStates(scanReady(CLEANUP_SCAN), null, null, true), memorySession())
    running.api.apply(running.ctx)
    const inner = renderTree(findAll(running.registered.main({}), 'RepositoriesView')[0])
    const cleanup = findAll(inner, 'button').find((node) => textOf(node).startsWith('Clean up'))
    assert.equal(cleanup.props.disabled, true)

    // Given the clean worktree's drawer open, its removal closes the drawer.
    const clean = CLEANUP_SCAN.repositories[1]
    const renderedView = showRepositories(scanReady(CLEANUP_SCAN), clean)
    findAll(renderedView.inner, 'button').find((node) => textOf(node).startsWith('Clean up')).props.onClick()
    const withValue = renderedView.rerender()
    findAll(withValue, 'button').find((node) => textOf(node) === 'Clean up 1').props.onClick()
    await nextTurn()
    assert.ok(renderedView.setters.includes(null), 'the drawer of the cleaned worktree closes')
  } finally {
    globalThis.fetch = realValue
  }
})

test('should keep the pin a text button and stamp it on a successful write', async () => {
  // Given a mission whose pin is clicked.
  const realValue = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
  try {
    const renderedView = mountDrawer(MISSION)
    const pin = findAll(renderedView.tree, 'button').find((node) => textOf(node).trim() === 'Pin')
  assert.ok(pin, 'the pin is a text button')
    assert.equal(pin.props['aria-pressed'], 'false')

    // When the write succeeds.
    await pin.props.onClick()

    // Then the panel applies the new flag to the list, and the stamp grows.
    const pinned = renderedView.setters
      .filter((next) => typeof next === 'function')
      .map((update) => update({ missions: [MISSION] }))
      .find((next) => next && Array.isArray(next.missions) && next.missions[0]?.pinned === true)
    assert.ok(pinned, 'the list receives the pin')
    assert.ok(renderedView.setters.includes(1), 'the pin stamp moves one notch')
  } finally {
    globalThis.fetch = realValue
  }
})

test('the drawer reads the mission journal, without a render dependency', () => {
  assert.match(SOURCE, /const JOURNAL_URL = 'missions\/api\/journal'/)
  // The tab is called Journal: the section does not repeat the title, it keeps
  // the path and the date.
  assert.match(SOURCE, /className: 'missions-journal-meta' \}/)
  assert.match(SOURCE, /className: 'missions-journal-text', tabIndex: 0 \}, journal\.source/)
  assert.match(SOURCE, /No journal yet — it is written at framing\./)
  assert.match(SOURCE, /mission\.folder \? `\$\{MISSIONS_REPO\}\/\$\{mission\.folder\}\/journal\.md`/)
  assert.match(SOURCE, /Mission journal: \$\{journalPath\}/)
  // The journal is not in the list: the drawer requests it on opening.
  assert.match(SOURCE, /fetch\(`\$\{JOURNAL_URL\}\?key=\$\{encodeURIComponent\(mission\.key\)\}&project=\$\{encodeURIComponent\(mission\.project \?\? ''\)\}`/)
})

test('the drawer splits the detail into three tabs', () => {
  assert.match(SOURCE, /const DRAWER_TABS = \[\n\s+\{ id: 'details', label: 'Details' \},\n\s+\{ id: 'journal', label: 'Journal' \},\n\s+\{ id: 'checklist', label: 'Checklist' \},\n\s+\]/)
  // The drawer opens on Details: it is the tab that carries the existing.
  assert.match(SOURCE, /const \[section, setSection\] = React\.useState\('details'\)/)
  assert.match(SOURCE, /className: 'missions-drawer-tabs', role: 'tablist'/)
  assert.match(SOURCE, /'aria-selected': section === entry\.id \? 'true' : 'false'/)
  assert.match(SOURCE, /'aria-controls': section === entry\.id \? 'missions-drawer-panel' : undefined/)
  // Each drawer tab counts the gesture that opens it, then opens it.
  assert.match(SOURCE, /onClick: \(\) => \{ track\(`mission\.tab\.\$\{entry\.id\}`\); setSection\(entry\.id\) \}/)
  assert.match(SOURCE, /role: 'tabpanel'/)
  assert.match(SOURCE, /'aria-labelledby': `missions-drawer-tab-\$\{section\}`/)
  // A single panel, a stable id: no aria-controls points into the void.
  assert.match(SOURCE, /id: 'missions-drawer-panel'/)
  // Journal and checklist scroll: the area itself takes keyboard focus.
  assert.match(SOURCE, /h\('pre', \{ className: 'missions-journal-text', tabIndex: 0 \}/)
  // Both themes style the bar: the default and the manga.
  assert.match(SOURCE, /\.missions-drawer-tabs \{/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer-tabs \{/)
  // The panel is already separated by the tabs' line: no block
  // adds a top border, properties included.
  assert.match(SOURCE, /\.missions-drawer-panel \.missions-props, \.missions-drawer-panel \.missions-journal, \.missions-drawer-panel \.missions-checklist \{ padding-top: 0; border-top: 0; \}/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer-panel \.missions-props \{ border-top: 0; \}/)
  // One block at a time: the panel only renders the active section.
  assert.match(SOURCE, /const panelContent = section === 'journal' \? journalPanel : section === 'checklist' \? checklistPanel : detailsPanel/)
})

test('the drawer stores the existing in Details, each file in its tab', () => {
  const details = SOURCE.indexOf('const detailsPanel')
  const journal = SOURCE.indexOf('const journalPanel')
  const checklist = SOURCE.indexOf('const checklistPanel')
  const actions = SOURCE.indexOf("className: 'missions-drawer-actions'")
  assert.ok(details > 0 && details < journal && journal < checklist, 'panel order')
  // Properties and declaration are in Details, not in the tabs.
  assert.ok(SOURCE.indexOf("className: 'missions-props'") > details)
  assert.ok(SOURCE.indexOf("className: 'missions-props'") < journal)
  assert.ok(SOURCE.indexOf("className: 'missions-declare'") > details)
  assert.ok(SOURCE.indexOf("className: 'missions-declare'") < journal)
  // The journal is rendered only by its panel.
  assert.ok(SOURCE.indexOf("className: 'missions-journal-text'") > journal)
  assert.ok(SOURCE.indexOf("className: 'missions-journal-text'") < checklist)
  // The checklist is rendered only by its own.
  assert.ok(SOURCE.indexOf('h(ChecklistBlocks, { blocks: checklistView.blocks })') > checklist)
  // The actions stay outside the panel: reachable from the three tabs.
  assert.ok(actions > checklist)
})

test('the journal and the checklist take the drawer’s remaining height', () => {
  // The modifier is only set outside Details: the drawer keeps its scrolling
  // for the properties and the fields.
  assert.match(SOURCE, /const filling = section !== 'details'/)
  assert.match(SOURCE, /className: filling \? 'missions-drawer missions-drawer--fill' : 'missions-drawer'/)
  // The height propagates from the panel to the section then to the area.
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-drawer-panel \{ flex: 1; min-height: 120px; \}/)
  // Without align-content, the grid stretches its rows over the whole height.
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-checklist-body \{ align-content: start; \}/)
  // The scrolling areas take focus: they are what the keyboard scrolls.
  assert.match(SOURCE, /h\('pre', \{ className: 'missions-journal-text', tabIndex: 0 \}/)
  assert.match(SOURCE, /h\('div', \{ className: 'missions-checklist-body', tabIndex: 0 \}/)
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-drawer-panel > section \{ display: flex; flex-direction: column; flex: 1; min-height: 0; \}/)
  // No more inherited fixed height: the area takes the available space.
  assert.match(SOURCE, /\.missions-drawer--fill \.missions-journal-text, \.missions-drawer--fill \.missions-checklist-body \{ max-height: none; flex: 1; min-height: 0; \}/)
})

test('the bundle confines done to the Done tab, never to the open list', () => {
  assert.match(SOURCE, /const STATE_ORDER = \['in-progress', 'in-review', 'ready', 'to-refine', 'ready-for-prod', 'done'\]/)
  assert.match(SOURCE, /STATE_FILTER_ORDER = \['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done'\]/)
  assert.match(SOURCE, /done: 'done'/)
  // Done is a tab declared between Missions and Repositories, not a filter, and
  // it carries the declared closed count: its badge has its own route.
  assert.match(SOURCE, /\{ id: 'done', label: 'Done', source: 'tracker', badge: 'done' \},/)
  // Tasks does not read the tracker and carries no count.
  assert.match(SOURCE, /\{ id: 'tasks', label: 'Tasks', source: 'host', badge: 'tasks' \},/)
  assert.match(SOURCE, /const DONE_COUNT_URL = 'missions\/api\/done\/count'/)
  // The open list no longer rereads done, even if a filter names it: only the
  // Done scope passes `allowDone`.
  assert.match(SOURCE, /if \(!allowDone && mission\.state === 'done'\) return false/)
  assert.match(SOURCE, /query: '', allowDone \}\)/)
  assert.match(SOURCE, /sortMissions\(filterMissions\(missions, \{ \.\.\.filters, query: '', allowDone \}\)\)/)
  // The checklist index is read for both tabs, Done included.
  assert.match(SOURCE, /if \(tab !== 'missions' && tab !== 'done'\) return undefined/)
  // Done reads the closed rows through its own call and states its own emptiness.
  assert.match(SOURCE, /\?done=1/)
  assert.match(SOURCE, /No done mission declared on this machine\./)
})

test('the Done tab renders the Missions tree, its empty state and its footer', () => {
  const doneMission = {
    key: 'MIS-6', title: 'closed mission', state: 'done', type: 'bug', priority: 'high',
    project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z',
  }
  const openMission = {
    key: 'MIS-7', title: 'open mission', state: 'in-review', type: 'story', priority: 'normal',
    project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z',
  }
  const states = (missions) => [
    EMPTY_BAR,
    openView(DASH_MISSIONS.filter((mission) => mission.state !== 'done')),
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

  // The Done tab receives the same tree as Missions, parameterized for its
  // scope: the closed pass the budget, the labels say the tab.
  const panel = mountPanel(states([openMission, doneMission]))
  const view = findAll(panel, 'MissionsView')[0]
  assert.ok(view, 'the Done tab carries the same view, fed by its read')
  assert.equal(view.props.allowDone, true)
  assert.equal(view.props.label, 'Done outline')
  assert.equal(view.props.footLabel, 'done')
  assert.equal(view.props.emptyText, 'No done mission declared on this machine.')
  assert.ok('checklists' in view.props, 'the checklist index follows the Done tab')
  assert.ok('selected' in view.props, 'the open drawer rules the Done tree')

  const renderedView = renderTree(view)
  // The Done tree's field keeps its label, its shortcut and its count.
  const fieldList = findAll(renderedView, 'input').filter((node) => node.props.type === 'search')
  assert.equal(fieldList.length, 1, 'a single search field')
  assert.equal(fieldList[0].props['aria-label'], 'Done outline')
  assert.equal(
    textOf(findAll(renderedView, 'span').find((node) => node.props.className === 'missions-wb-kbd')),
    '⌘K',
    'the field shortcut follows the Done tree',
  )
  const rowsList = findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(rowsList.length, 1, 'only the closed mission is in the tree')
  assert.match(textOf(rowsList[0]), /closed mission/)
  assert.doesNotMatch(textOf(rowsList[0]), /open mission/)
  assert.deepEqual(
    findAll(renderedView, 'div').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-card')),
    [],
    'Done mounts no card',
  )

  // The status is fixed in Done: no sort select, no “All open states”.
  assert.equal(
    findAll(renderedView, 'select').filter((node) => /^Filter by /.test(node.props['aria-label'] ?? '')).length,
    0,
    'no sort select in the Done bar',
  )
  const text = textOf(renderedView)
  assert.doesNotMatch(text, /Sort/)
  assert.doesNotMatch(text, /All open states/)
  // The footer says the tab's scope, never the open list's.
  assert.match(text, /1 done/)
  assert.doesNotMatch(text, /1 open/)

  // The open one stays absent even under a query that names it: the view
  // filters its scope before the matcher, not after.
  const namedItem = renderTree({ ...view, props: { ...view.props, query: 'open mission' } })
  assert.doesNotMatch(textOf(namedItem), /open mission/)
  assert.doesNotMatch(textOf(namedItem), /MIS-7/)
  assert.deepEqual(
    findAll(namedItem, 'div').filter((node) => node.props.className === 'missions-tree-row'),
    [],
    'no row answers the query',
  )
  // The footer counts the tab's scope, not the rows the query keeps.
  assert.match(textOf(namedItem), /1 done/)
  // The field's count, for its part, says the rows rendered out of the scope's.
  assert.match(
    textOf(findAll(namedItem, 'span').find((node) => node.props.className === 'missions-wb-count')),
    /0 of 1/,
  )

  const empty = textOf(renderTree(mountPanel(states([]))))
  assert.match(empty, /No done mission declared on this machine\./)
})

test('the Done tab searches the checklist like Missions', () => {
  // Given a single closed mission whose three checklist rows speak of
  // “session”: the query touches only the checklist, not the fields.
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
  const { viewNode } = mountDone({ checklists, missions: [BATCH_DONE[0]] })

  // When the query covers the checklist
  const renderedView = renderTree({ ...viewNode, props: { ...viewNode.props, query: 'session' } })

  // Then the checklist row carries the mission, with two anchors and the rest
  const rowNode = findAll(renderedView, 'div').find((node) => node.props.className === 'missions-tree-row')
  assert.ok(rowNode, 'the mission of the found row is in the Done tree')
  assert.match(textOf(rowNode), /MIS-1/)
  const ancres = findAll(rowNode, 'div').filter((node) => node.props.className === 'missions-tree-anchor')
  assert.equal(ancres.length, 2, 'two anchors at most')
  assert.match(textOf(ancres[0]), /The session key still restores the tab/)
  assert.match(textOf(rowNode), /checklist 2 \/ 5/)
  assert.match(
    textOf(findAll(rowNode, 'div').find((node) => node.props.className === 'missions-tree-overflow')),
    /\+1/,
  )
  // The batch counts the tree's rows: one mission answers, one single key.
  assert.equal(batchButton(renderedView).props['aria-label'], 'Archive 1 mission')
})

test('the Done tab keeps the tree filters, without status or band', () => {
  // Given the closed bar active through a priority filter
  const { viewNode, setters } = mountDone({ filters: { priority: ['high'] } })

  // Then the tree's bar is there, its chips too, without select or band
  const renderedView = renderTree(viewNode)
  const text = textOf(renderedView)
  for (const chip of ['Type', 'Epic', 'Repository', 'Priority', 'Missing']) {
    assert.match(text, new RegExp(chip), `the ${chip} chip is rendered`)
  }
  assert.deepEqual(findAll(renderedView, 'select'), [])
  assert.doesNotMatch(text, /All open states/)
  assert.deepEqual(
    findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-band'),
    [],
    'no state band in a closed view',
  )

  // Then Clear resets the closed bar to its Done state, not to zero state
  const clear = findAll(renderedView, 'button').find((node) => node.props.className === 'missions-clear')
  assert.ok(clear, 'the active bar carries Clear')
  clear.props.onClick()
  assert.ok(
    setters.some((value) => value && typeof value === 'object' && Array.isArray(value.state) && value.state.join() === 'done'),
    'Clear keeps Done’s fixed status',
  )
})

test('the Done tab keeps the keyboard and the tree drawer', () => {
  // Given a drawer open on a closed mission, and a query in progress
  const { viewNode, setters } = mountDone({ selected: { key: 'MIS-1' }, query: 'mis' })
  const rawValue = findAll(viewNode.fn({ ...viewNode.props }), 'Workbench')[0]
  assert.equal(rawValue.props.drawerOpen, true, 'the open drawer rules the Done tree')

  // When Escape falls, the drawer closes and the query stays in place
  const drawerView = renderTree(rawValue)
  const beforeCall = setters.length
  drawerView.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.equal(setters.length, beforeCall, 'Escape does not empty the query while the drawer is open')

  // Then without a drawer, the same Escape empties the query
  const freeValue = renderTree(findAll(viewNode.fn({ ...viewNode.props, selected: null }), 'Workbench')[0])
  freeValue.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.ok(setters.slice(beforeCall).includes(''), 'without a drawer, Escape empties the query')
})

test('the Done tab opens the closed mission from the keyboard', () => {
  // Given the cursor on the first closed one, an arrow moves it one row
  const { viewNode } = mountDone({ query: 'mis' })
  const placedItems = []
  const noteFlag = (entry) => placedItems.push(entry)
  const openedRows = []
  const rawValue = findAll(viewNode.fn({ ...viewNode.props, onSelect: (mission, from) => openedRows.push([mission.key, from]) }), 'Workbench')[0]
  const nextItem = renderTree({ ...rawValue, props: { ...rawValue.props, cursor: 'mission:MIS-1', onCursor: noteFlag } })
  nextItem.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.deepEqual(placedItems.map((entry) => entry.id), ['mission:MIS-2'], 'the arrow moves down one row')

  // When Enter falls on the highlighted row
  const entryItem = renderTree({ ...rawValue, props: { ...rawValue.props, cursor: 'mission:MIS-1' } })
  entryItem.props.onKeyDown({ key: 'Enter', preventDefault() {} })

  // Then the closed mission opens, as in Missions
  assert.deepEqual(openedRows, [['MIS-1', 'row']], 'Enter opens the closed mission')
})

test('the batch signature sorts the keys of the rendered rows', () => {
  // Given three closed ones, one of them pinned: the display order changes, the
  // signature does not — it is what arms the gesture, not the row order.
  const missions = [{ ...BATCH_DONE[2], pinned: true }, BATCH_DONE[0], BATCH_DONE[1]]
  const { viewNode } = mountDone({ missions })
  const renderedButton = findAll(viewNode.fn({ ...viewNode.props }), 'ArchiveBatchButton')[0]
  assert.ok(renderedButton, 'the batch is mounted in the bar')
  assert.deepEqual(renderedButton.props.keys.slice().sort(), ['MIS-1', 'MIS-2', 'MIS-3'])
  assert.equal(renderedButton.props.signature, 'MIS-1\nMIS-2\nMIS-3', 'the signature is sorted')

  // Then a query narrows the keys, and the signature follows the rendered rows.
  const tightValue = findAll(viewNode.fn({ ...viewNode.props, query: 'alpha' }), 'ArchiveBatchButton')[0]
  assert.deepEqual(tightValue.props.keys.slice().sort(), ['MIS-1', 'MIS-2'])
  assert.equal(tightValue.props.signature, 'MIS-1\nMIS-2')
})

test('the banner errors have a unique key per row', () => {
  assert.ok(SOURCE.includes('key: `${error.project}-${index}`'))
})

test('the Naruto theme renders the banner and the embedded images', () => {
  const { api, ctx, registered } = load({ getItem: () => 'manga', setItem: () => {} })
  api.apply(ctx)
  const tree = registered.main({})
  const flat = JSON.stringify(tree)
  assert.match(flat, /"data-theme":"manga"/)
  assert.match(flat, /missions-hero/)
  assert.match(flat, /missions-hero-frame/)
  assert.match(flat, /data:image\/webp;base64,/)
  assert.match(SOURCE, /Naruto theme/)
  assert.match(flat, /MissionsView/)
  assert.doesNotMatch(SOURCE, /missions-drawer--empty \{ display: none; \}/)
  assert.match(SOURCE, /\[data-skin="paper"\] \.missions-card\[data-interactive="true"\]:hover \{[^}]*background: color-mix/)
  assert.doesNotMatch(SOURCE, /\[data-skin="paper"\] \.missions-card\[data-interactive="true"\]:hover \{[^}]*translateY/)
})

test('the tab counter carries the paper skin’s ring, not a pale badge', () => {
  const ring = rule('.missions-panel[data-skin="paper"] .missions-tab-count')
  // The line, the size and the digit are those of the skin's ringed ring.
  assert.match(ring, /display: grid/)
  assert.match(ring, /width: 24px/)
  assert.match(ring, /height: 24px/)
  assert.match(ring, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(ring, /border-radius: 50%/)
  assert.match(ring, /font: 700 11px\/1 var\(--skin-mono\)/)
  // A tab counter has no state: the panel's accent replaces the
  // hue that the groups once carried.
  assert.match(ring, /background: var\(--skin-accent\)/)
  // The default theme's badge does not move.
  assert.match(rule('.missions-tab-count'), /border-radius: 9px/)
  // In dark theme, the digit stays in dark ink on the orange, like the
  // title's mark: it is the block, not only the list entry, that
  // must carry the color.
  for (const prefix of [':root[data-ds-dark-theme]', 'body[data-ds-dark-theme]']) {
    const at = SOURCE.indexOf(`${prefix} .missions-panel[data-skin="paper"] .missions-tab-count,`)
    assert.ok(at >= 0, `dark selector missing: ${prefix}`)
    assert.match(SOURCE.slice(at, SOURCE.indexOf('}', at)), /color: var\(--skin-accent-ink\)/)
  }
})

test('the Naruto theme finishes the branch form and the filter menu', () => {
  const manga = (name) => rule(`.missions-panel[data-skin="paper"] ${name}`)

  // The drawer's form followed the default theme: white fields, border
  // gray. It takes the ink frame, the page-2 background and the paper shadow.
  for (const field of ['.missions-declare-input', '.missions-declare-save']) {
    assert.match(manga(field), /border: 1\.5px solid var\(--skin-ink\)/)
    assert.match(manga(field), /background: var\(--skin-page-2\)/)
    assert.match(manga(field), /box-shadow: [12]px [12]px 0 var\(--skin-shadow\)/)
  }
  assert.match(manga('.missions-declare'), /border-top: 1\.5px solid var\(--skin-ink\)/)
  // The filter menu keeps the theme's hue; the state accents, for their part,
  // left the bundle with `StatusFilter`.
  assert.match(manga('.missions-status-option:hover'), /background: color-mix\(in srgb, var\(--skin-ink\) 8%, transparent\)/)
  // The queue's empty card left the bundle.
  assert.doesNotMatch(SOURCE, /missions-card-empty/)
  // The error help passes to light coral in dark theme: the deep coral
  // of the light theme would fall to 2.6:1 on the dark background.
  const darkError = SOURCE.slice(SOURCE.indexOf(':root[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-declare-note--error,'))
  assert.match(darkError.slice(0, darkError.indexOf('}')), /color: var\(--skin-danger\)/)
})

/** A complete row, as `missions/api/list` returns it. */
const MISSION = {
  key: 'MIS-42', project: 'missions', projectName: 'Missions', title: 'Reload the mission tab',
  type: 'feat', state: 'in-progress', priority: 'high', epic: null, points: null,
  updated: '2026-11-11T10:00:00Z', folder: '/w/missions/MIS-42', branch: 'fix/mis-42', base: 'main',
  tracker: 'github',
}

test('each card carries a priority marker readable without color', () => {
  // Five cards, one level each, plus the absence: the marker must exist
  // everywhere, and the level must read in the shape (lit bars), not
  // only in the color.
  const priorities = ['urgent', 'high', 'normal', 'low', null]
  const missions = priorities.map((priority, index) => ({
    ...MISSION, key: `MIS-6${index}`, priority, updatedAt: MISSION.updated,
  }))
  const view = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)

  const list = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(list, 'the panel must render MissionsView')
  const tree = renderTree({ ...list, props: list.props })
  const marks = findAll(tree, 'span').filter((node) => node.props.className === 'missions-prio')

  assert.equal(marks.length, 5)
  assert.deepEqual(marks.map((mark) => mark.props['data-priority']), ['urgent', 'high', 'normal', 'low', 'none'])
  assert.deepEqual(marks.map((mark) => mark.props['aria-label']), [
    'Priority: Urgent', 'Priority: High', 'Priority: Normal', 'Priority: Low', 'No priority',
  ])

  // The number of lit bars carries the level: 3 for high, 2 for normal,
  // 1 for low; urgent and the absence have no bars.
  const lit = (mark) => findAll(mark, 'rect').filter((rect) => rect.props.className === 'prio-bar').length
  assert.deepEqual(marks.map(lit), [0, 3, 2, 1, 0])
  // Urgent: a square and an exclamation mark.
  assert.equal(findAll(marks[0], 'rect').filter((rect) => rect.props.className === 'prio-chip').length, 1)
  assert.equal(findAll(marks[0], 'rect').filter((rect) => rect.props.className === 'prio-mark').length, 2)
  // Without priority: a dotted square, never a void.
  assert.equal(findAll(marks[4], 'rect').filter((rect) => rect.props.className === 'prio-none').length, 1)

  // Each marker is announced: role, accessible name and tooltip.
  assert.deepEqual(marks.map((mark) => mark.props.role), ['img', 'img', 'img', 'img', 'img'])
  assert.deepEqual(marks.map((mark) => mark.props.title), marks.map((mark) => mark.props['aria-label']))

  // The off bars stay bars (they keep their class) and the
  // height grows from left to right: the level reads even without color.
  const bars = (mark) => findAll(mark, 'rect').filter((rect) => String(rect.props.className).startsWith('prio-bar'))
  assert.deepEqual(bars(marks[3]).map((rect) => rect.props.className), [
    'prio-bar', 'prio-bar prio-bar--off', 'prio-bar prio-bar--off',
  ])
  assert.deepEqual(bars(marks[1]).map((rect) => rect.props.height), [4.5, 7.5, 10.5])

  // The CSS carries the rendering: discreet off bars, readable dots, manga
  // orange contrasted in dark theme, and no veil on the absence.
  assert.match(SOURCE, /\.missions-prio \.prio-bar--off \{ opacity: \.22; \}/)
  assert.ok(SOURCE.includes('.prio-none { fill: none; stroke: currentColor; stroke-width: 1.25; stroke-dasharray: 2.4 2; }'))
  assert.ok(SOURCE.includes('body[data-ds-dark-theme] .missions-panel[data-skin="paper"] .missions-prio[data-priority="high"] { color: var(--skin-accent); }'))
  assert.ok(!SOURCE.includes('.missions-prio[data-priority="none"] { opacity: .55; }'))
  // Fill is the only thing that makes the bars visible: without it
  // they take the default black and vanish in dark theme.
  assert.ok(SOURCE.includes('.missions-prio .prio-bar, .missions-prio .prio-mark { fill: currentColor; }'))
})
test('a workflow card is a native button, active and pressed', () => {
  const { rendered, setters } = showWorkflows([workflowEntry(), statusesEntry()])
  const cardNodes = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(cardNodes.length, 2)
  assert.equal(cardNodes[0].type, 'button')
  assert.equal(cardNodes[0].props['data-interactive'], 'true')
  assert.equal(cardNodes[0].props.role, undefined, 'the native button already carries the role')
  assert.equal(cardNodes[0].props.tabIndex, undefined, 'the native button is already in the order')
  assert.equal(cardNodes[0].props['aria-pressed'], true, 'the chosen card is pressed')
  assert.equal(cardNodes[1].props['aria-pressed'], false)
  // The active card contract survives on the pick: the click chooses the step.
  cardNodes[1].props.onClick()
  assert.ok(setters.includes('statuses'), 'the click of the pick changes the chosen step')
})

test('the two lists that keep a card go through the same shell', () => {
  // A single shell is built: the frame class only appears at
  // mounting of `Card`, and two sites call it — the mission list is
  // no longer an article, it is a tree.
  assert.equal((SOURCE.match(/className: \['missions-card', `missions-card--\$\{variant\}`/g) ?? []).length, 1)
  assert.equal((SOURCE.match(/h\(Card, \{/g) ?? []).length, 2, 'the two list types of Workflows go through Card')

  // Workflows: the two choice cards, native buttons.
  const { rendered } = showWorkflows([workflowEntry(), statusesEntry()])
  const picks = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(picks.length, 2, 'the workflow cards go through Card')

  // The remaining variant shares the frame and paints only its geometry.
  for (const cardNode of picks) {
    assert.match(cardNode.props.className, /^missions-card missions-card--pick( |$)/)
  }
})

test('static panels are not cards', () => {
  // Workflows: the dock and its panels are reading surfaces, not
  // cards — they keep their own frame and carry no card class.
  const { rendered } = showWorkflows([workflowEntry(), statusesEntry()])
  const panels = findAll(rendered, 'div').filter((node) => /^(wf-panel|wf-card|wf-panel-head)( |$)/.test(node.props.className ?? ''))
  assert.ok(panels.length > 0, 'the Workflows panels are rendered')
  for (const panel of panels) assert.doesNotMatch(panel.props.className, /missions-card/)

  // Repositories: a row stays a row, never a card.
  const scan = showRepositories(scanReady(REPO_SCAN))
  const rows = findAll(scan.inner, 'li').filter((li) => /missions-repo-rowitem/.test(li.props.className ?? ''))
  assert.ok(rows.length > 0, 'the Repositories rows are rendered')
  for (const row of rows) assert.doesNotMatch(row.props.className, /missions-card/)

  // Usage: the report reads as lists, no card enters it.
  const { inner } = mountUsage()
  const carrierList = (node, found = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return found
    if (Array.isArray(node)) {
      for (const child of node) carrierList(child, found)
      return found
    }
    if (/missions-card/.test(node.props?.className ?? '')) found.push(node)
    carrierList(node.children, found)
    return found
  }
  assert.deepEqual(carrierList(inner), [], 'Usage carries no card')
})

test('the card frame is common, the pick keeps its geometry and affordance', () => {
  // A single shell: the widget class no longer paints its own frame.
  assert.match(SOURCE, /^\.missions-card \{ display: flex/m)
  assert.match(rule('.missions-card--pick'), /width: 100%/)
  // Hover, focus and the pressed state only exist on an active card.
  assert.match(SOURCE, /\.missions-card\[data-interactive="true"\]:hover/)
  assert.match(SOURCE, /\.missions-card\[data-interactive="true"\]:focus-visible/)
  assert.match(SOURCE, /\.missions-card\[data-interactive="true"\]\[aria-pressed="true"\]/)
  assert.doesNotMatch(SOURCE, /\.wf-pick[ ,{]/, 'the pick card left its local shell')
})

test('the paper skin frames the two remaining variants, without a folded corner', () => {
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-card \{/)
  // No more mission variant: the folded corner left the paper skin.
  assert.doesNotMatch(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-card--mission/)
  assert.doesNotMatch(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-card::after/)
})

test('the selection of a pick card is also painted in paper skin', () => {
  // The paper frame sets its border and its shadow on every card, and it is
  // written after the generic pressed-state rule (at equal specificity):
  // without its own paper rule, the pick selection disappears (AC4).
  const frameValue = SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-card {')
  const pressedValue = SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-card[data-interactive="true"][aria-pressed="true"] {')
  assert.ok(frameValue >= 0, 'the paper skin paints its cards')
  assert.ok(pressedValue > frameValue, 'the pressed rule comes after the paper frame')
  const pressedRule = rule('.missions-panel[data-skin="paper"] .missions-card[data-interactive="true"][aria-pressed="true"]')
  assert.match(pressedRule, /border-color: var\(--skin-accent-strong\)/)
  assert.match(pressedRule, /background: color-mix\(in srgb, var\(--skin-accent\) 22%, var\(--skin-page-2\)\)/)
  assert.match(pressedRule, /box-shadow: 3px 3px 0 var\(--skin-accent-strong\)/)
  // The generic rule (0,3,0) loses against the paper frame (0,3,0) that follows it:
  // the paper rule must therefore carry a stronger specificity — a class
  // and three attributes (0,5,0) — and not copy the shell as is.
  const genericValue = SOURCE.indexOf('.missions-card[data-interactive="true"][aria-pressed="true"] {')
  assert.ok(genericValue >= 0 && genericValue < pressedValue, 'the generic rule stays upstream')
})

test('the mount reads the open list and the three counts; Done pays its read, the button and the tick force', () => {
  // The panel is remounted on every view change: forcing on mount
  // would pay the whole tracker trip on every return to Missions. The cache
  // 60 s server timer is read; the Refresh button and the 60 s tick force.
  assert.match(SOURCE, /const load = React\.useCallback\(\(\{ silent = false, refresh = false \} = \{\}\) => \{/)
  assert.match(SOURCE, /const loadDone = React\.useCallback\(\(\{ silent = false, refresh = false \} = \{\}\) => \{/)
  assert.match(SOURCE, /const loadDoneCount = React\.useCallback\(\(\) => \{/)
  assert.match(SOURCE, /const url = refresh \? `\$\{LIST_URL\}\?refresh=1` : LIST_URL/)
  assert.match(SOURCE, /const url = `\$\{LIST_URL\}\?done=1\$\{refresh \? '&refresh=1' : ''\}`/)
  // The mount calls load(), the Done count, the repositories' and the
  // tasks' count, with no option; the closed rows wait for their tab to open,
  // and the repository count is reread on the tick whatever the tab.
  assert.match(SOURCE, /React\.useEffect\(\(\) => \{\n\s+load\(\)\n\s+loadDoneCount\(\)\n\s+loadRepositoryCount\(\)\n\s+loadTaskCount\(\)\n\s+\}, \[load, loadDoneCount, loadRepositoryCount, loadTaskCount\]\)/)
  assert.match(SOURCE, /if \(tab !== 'done'\) return undefined\n\s+loadDone\(\)/)
  // The tick follows the open view's scope: Done rereads the closed, the other views
  // tracker read the open list, and Settings rereads none.
  assert.match(SOURCE, /if \(tab === 'done'\) loadDone\(\{ silent: true, refresh: true \}\)\n\s+else if \(trackerTab\) load\(\{ silent: true, refresh: true \}\)/)
  assert.match(SOURCE, /loadRepositoryCount\(\)\n\s+\}, REFRESH_MS\)/)
  assert.match(SOURCE, /doneTab \? loadDone\(\{ refresh: true \}\) : load\(\{ refresh: true \}\)/)
  // A single read knows how to force — the open list; it does not leave without
  // that the function received `refresh`.
  assert.equal((SOURCE.match(/\?refresh=1/g) ?? []).length, 1)
})

test('a refresh keeps the view mounted: the frame and the loader, never a blank screen', () => {
  // The starting state reproduces a click on Refresh: missions already there and a
  // a load in progress. The list survives — the tools bar with it — and the
  // body carries the loader.
  const view = { loading: true, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)

  const panel = registered.main({})
  const list = findAll(panel, 'MissionsView')[0]
  assert.ok(list, 'MissionsView stays rendered during the read')
  assert.equal(list.props.loading, true)
  assert.equal(findAll(panel, 'PanelLoader').length, 0, 'the panel no longer replaces the view with a loader')

  const tree = renderTree({ ...list, props: { ...list.props } })
  // The body carries the loader, the tools bar stays above: the search
  // and the command do not disappear under the hand.
  const loader = findAll(tree, 'div').filter((node) => node.props.className === 'missions-loader')
  assert.equal(loader.length, 1)
  assert.equal(loader[0].props.role, 'status')
  const toolbar = findAll(tree, 'div').filter((node) => node.props.className === 'missions-toolbar')
  assert.equal(toolbar.length, 1)
  // The field is no longer in the bar: it is the first row of the tree,
  // which keeps its place during the read.
  assert.equal(findAll(toolbar[0], 'input').length, 0)
  const fieldInput = findAll(tree, 'input').find((node) => node.props.className === 'missions-wb-input')
  assert.ok(fieldInput, 'the tree field stays rendered during the read')
  assert.equal(
    findAll(tree, 'div').filter((node) => node.props.className === 'missions-loader').length,
    1,
    'the body carries the loader, the field stays',
  )

  // The icon button is there, disabled and announced busy, but with no text: the
  // accessible name carries the whole label.
  const button = findAll(toolbar[0], 'button').find((node) => node.props.className === 'missions-icon-btn')
  assert.ok(button, 'the icon button lives in the tools bar')
  assert.equal(button.props['aria-label'], 'Refresh')
  assert.equal(button.props['data-tip'], 'Refresh')
  assert.equal(button.props.title, undefined, 'no more native title')
  assert.equal(button.props.disabled, true)
  assert.equal(button.props['aria-busy'], 'true')
  assert.equal(textOf(button), '', 'the icon is its only content')
  assert.equal(findAll(button, 'svg')[0].props['aria-hidden'], 'true')
})

test('the initial mount opens on Missions, loading, and polling stays silent', () => {
  const { api, ctx, registered } = load()
  api.apply(ctx)
  const flat = JSON.stringify(registered.main({}))
  // Without a session, the panel lands on the Missions list, loading.
  assert.match(flat, /"type":"MissionsView"/)
  assert.match(flat, /"loading":true/)
  assert.doesNotMatch(flat, /"type":"PanelLoader"/)
  // Only a non-silent load raises the loading state: the 60 s timer
  // 60 s reloads without emptying the list or showing the loader.
  assert.match(SOURCE, /if \(!silent\) setView/)
  assert.match(SOURCE, /load\(\{ silent: true, refresh: true \}\)/)
  assert.doesNotMatch(SOURCE, /missions-btn-spinner/)
})
test('no command stays in the header: the theme selector is alone', () => {
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'missions'])
  api.apply(ctx)
  const panel = registered.main({})

  const actions = findAll(panel, 'div').filter((node) => node.props.className === 'missions-actions')
  assert.equal(actions.length, 1)
  assert.equal(findAll(actions[0], 'button').length, 0, 'no more buttons in .missions-actions')
  assert.equal(findAll(actions[0], 'ThemeSelect').length, 1, 'the theme selector stays, alone')
  assert.doesNotMatch(JSON.stringify(actions[0]), /"aria-label":"Refresh"/)
})

test('the list commands its refresh, as an accessible icon', () => {
  const view = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, view, 'missions'])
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
  // The click is wired to the forced read, not to a simple re-render.
  assert.match(String(button.props.onClick), /refresh: true/)
})

test('the refresh icon follows the theme, like the loader', () => {
  const view = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const icon = (theme) => {
    const { api, ctx, registered } = load(undefined, [EMPTY_BAR, view, 'missions'])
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

/** The vertices of an SVG path, in document order. */
function vertices(d) {
  const numbers = String(d).match(/-?\d+(?:\.\d+)?/g).map(Number)
  const points = []
  for (let i = 0; i < numbers.length; i += 2) points.push({ x: numbers[i], y: numbers[i + 1] })
  return points
}

/** The box of a path: its width, its height and the center of its two extremes. */
function box(d) {
  const points = vertices(d)
  const xs = points.map((point) => point.x)
  const ys = points.map((point) => point.y)
  const [x1, x2] = [Math.min(...xs), Math.max(...xs)]
  const [y1, y2] = [Math.min(...ys), Math.max(...ys)]
  return { boxWidth: x2 - x1, heightValue: y2 - y1, centreX: (x1 + x2) / 2, centreY: (y1 + y2) / 2 }
}

test('the creation button stamps a seal at most in manga and stays bare in default', () => {
  // Given: the Missions view mounted, the creation gesture wired.
  const view = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)
  const viewNode = findAll(registered.main({}), 'MissionsView')[0]
  const renderedButton = (theme) => {
    const tree = renderTree({ ...viewNode, props: { ...viewNode.props, onNew: () => {}, theme } })
    const node = findAll(tree, 'button').find((entry) => entry.props['aria-label'] === 'Create a mission')
    assert.ok(node, 'the creation button is mounted')
    return node
  }

  // When: each theme renders its button.
  const manga = renderedButton('manga')
  const defaultSkin = renderedButton('default')

  // Then: manga carries a paper seal, an accent blot and two strokes.
  const sealValue = findAll(manga, 'svg')
  assert.equal(sealValue.length, 1, 'a single svg per button')
  assert.equal(sealValue[0].props.className, 'missions-icon-seal')
  assert.equal(sealValue[0].props.viewBox, '0 0 24 24')
  assert.equal(sealValue[0].props.width, 15)
  assert.equal(sealValue[0].props.height, 15)
  assert.equal(sealValue[0].props['aria-hidden'], 'true')
  assert.equal(findAll(sealValue[0], 'rect').length, 0, 'no rect: the seal is not a scroll')

  const drawingList = findAll(sealValue[0], 'path')
  assert.equal(drawingList.length, 4, 'the paper, the blot and the two strokes of the plus')
  const [paperSkin, taskNode] = drawingList
  assert.ok(vertices(paperSkin.props.d).length >= 20, 'the paper is a path of at least 20 vertices')
  assert.equal(paperSkin.props.fill, 'var(--skin-page-3)', 'the skin paper')
  assert.equal(paperSkin.props.stroke, 'currentColor', 'the outline takes the button ink')
  assert.equal(paperSkin.props.strokeWidth, 1.4)
  assert.equal(taskNode.props.fill, 'var(--skin-accent-strong)', 'the blot takes the skin accent')
  const tintList = drawingList.flatMap((node) => [node.props.fill, node.props.stroke]).filter(Boolean)
  assert.ok(
    tintList.every((teinte) => teinte === 'currentColor' || /^var\(--skin-[a-z0-9-]+\)$/.test(teinte)),
    'no hard-coded color',
  )

  // Then: the two strokes of the plus are painted last, long, thick and centered.
  const strokeList = drawingList.slice(2)
  assert.deepEqual(strokeList.map((node) => node.props.fill), ['currentColor', 'currentColor'], 'no other node covers the strokes')
  const boxList = strokeList.map((node) => box(node.props.d))
  assert.equal(boxList.filter((box) => box.heightValue > box.boxWidth).length, 1, 'a vertical stroke')
  assert.equal(boxList.filter((box) => box.boxWidth > box.heightValue).length, 1, 'a horizontal stroke')
  for (const box of boxList) {
    assert.ok(Math.max(box.boxWidth, box.heightValue) >= 11, 'the stroke measures at least 11 units long')
    assert.ok(Math.min(box.boxWidth, box.heightValue) >= 2.4, 'the stroke measures at least 2.4 units thick')
    assert.ok(Math.abs(box.centreX - 12) <= 0.5, 'the stroke is centered on the middle x')
    assert.ok(Math.abs(box.centreY - 12) <= 0.5, 'the stroke is centered on the middle y')
  }
  assert.doesNotMatch(SOURCE, /missions-icon-scroll|missions-scroll-body/, 'no scroll remnant')

  const plusSimple = findAll(defaultSkin, 'svg')
  assert.equal(plusSimple.length, 1, 'a single svg per button')
  assert.equal(String(plusSimple[0].props.className ?? '').startsWith('missions-icon-'), false, 'no animated icon class')
  assert.equal(plusSimple[0].props.viewBox, '0 0 24 24')
  assert.equal(plusSimple[0].props.strokeWidth, 2)
  assert.deepEqual(findAll(plusSimple[0], 'path').map((node) => node.props.d), ['M12 5v14', 'M5 12h14'])
})

test('the seal stamps on both sides, except in reduced motion', () => {
  // Given: the bundle the panel serves and the tests read.
  // When: the seal rule, its animation and its motion variant are read.
  const css = rule('.missions-icon-seal')
  const animation = /animation: ([\w-]+) (\d+(?:\.\d+)?)s [\w-]+ infinite;/.exec(css)
  const frames = SOURCE.slice(
    SOURCE.indexOf('@keyframes missions-seal-stamp'),
    SOURCE.indexOf('@media (prefers-reduced-motion: reduce) { .missions-icon-seal'),
  )

  // Then: the loop is named, declared, 6 s, and stamps on both sides without turning.
  assert.ok(animation, 'the seal declares its animation')
  assert.equal(animation[1], 'missions-seal-stamp')
  assert.equal(Number(animation[2]), 6, 'the loop lasts 6 s')
  assert.match(SOURCE, /@keyframes missions-seal-stamp \{/, 'the named keyframes is declared')
  assert.match(frames, /scale\(1\.32\) rotate\(-10deg\)/, 'the first stamp starts left')
  assert.match(frames, /scale\(1\.32\) rotate\(10deg\)/, 'the second stamp starts right')
  assert.match(frames, /scale\(\.95\) rotate\(0deg\)/, 'each stamp squashes by 5%')
  const scaleList = [...frames.matchAll(/scale\(([\d.]+)\)/g)].map((match) => Number(match[1]))
  assert.equal(Math.round((Math.max(...scaleList) - 1) * 100), 32, 'the amplitude is 32%')
  assert.doesNotMatch(frames, /rotate\(360deg\)/, 'the seal does not turn continuously')
  // No step: the two stamps chain without downtime (return of the
  // requester on 2026-11-14), and the loop closes without a jump.
  const images = [...frames.matchAll(/([\d.]+)%(?:\s*,\s*([\d.]+)%)?\s*\{([^}]*)\}/g)]
    .map((match) => ({ percentages: [match[1], match[2]].filter(Boolean), transform: match[3].trim() }))
  assert.ok(images.length >= 7, 'the loop is described by its keyframes')
  assert.ok(images.every((image) => image.percentages.length === 1), 'no step: one keyframe per instant')
  for (let i = 1; i < images.length; i += 1) {
    assert.notEqual(images[i].transform, images[i - 1].transform, 'the seal does not stop between two keyframes')
  }
  assert.equal(images.at(-1).transform, images[0].transform, 'the loop closes without a jump')
  assert.match(css, /overflow: visible/, 'the raised seal is not clipped')
  assert.match(css, /transform-box: view-box/)
  assert.match(css, /transform-origin: center/)
  assert.match(
    SOURCE,
    /@media \(prefers-reduced-motion: reduce\) \{ \.missions-icon-seal \{ animation: none; \} \}/,
    'reduced motion cuts the animation',
  )
})

const PANEL_ERROR = { project: 'panel', message: 'tracker unreachable' }

test('the error banner follows the read, not the tab', () => {
  // Missions reads the tracker: the banner covers it. Workflows reads its own
  // files: it carries none.
  const view = { loading: false, missions: [], errors: [PANEL_ERROR], workspaceId: 'w', workspaceRoot: '/w' }
  const mount = (tab) => {
    const { api, ctx, registered } = load(undefined, [EMPTY_BAR, view, tab])
    api.apply(ctx)
    return registered.main({})
  }

  for (const tab of ['missions']) {
    const panel = mount(tab)
    const banner = findAll(panel, 'div').filter((node) => node.props.className === 'missions-errors')
    assert.equal(banner.length, 1, `banner expected on ${tab}`)
    assert.equal(banner[0].props.role, 'alert')
    assert.match(textOf(banner[0]), /tracker unreachable/)
    // Recovery lives in the banner, which carries the only Retry.
    const retry = findAll(banner[0], 'button')
    assert.equal(retry.length, 1)
    assert.equal(textOf(retry[0]), 'Retry')
    assert.match(String(retry[0].props.onClick), /refresh: true/)
  }

  // Settings reads what its section reads: Workflows has no tracker banner,
  // and neither does the Usage section.
  const workflows = mountPanel([EMPTY_BAR, view], memorySession({ 'missions.tab': 'workflows' }))
  assert.equal(findAll(workflows, 'div').filter((node) => node.props.className === 'missions-errors').length, 0)
  assert.doesNotMatch(JSON.stringify(workflows), /missions-errors/)
  assert.doesNotMatch(JSON.stringify(workflows), /"title":"Refresh"/)
})

test('a failed read does not disguise itself as an empty queue', () => {
  const view = { loading: false, missions: [], errors: [PANEL_ERROR], workspaceId: 'w', workspaceRoot: '/w' }

  // Missions: the bar stays, the body stays silent (the banner speaks) and the icon
  // is removed — it would be a second command for the same gesture.
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, view, 'missions'])
  api.apply(ctx)
  const node = findAll(registered.main({}), 'MissionsView')[0]
  const tree = renderTree({ ...node, props: { ...node.props } })
  assert.doesNotMatch(textOf(tree), /No open missions assigned to you\./)
  // Refresh disappears: it has nothing to reread. Creation, for its part,
  // stays offered — a failed listing does not close the form.
  assert.equal(findAll(tree, 'button').some((button) => button.props['aria-label'] === 'Refresh'), false)
  assert.equal(findAll(tree, 'button').some((button) => button.props['aria-label'] === 'Create a mission'), true)
})

test('the refresh icon is served by both themes', () => {
  const base = rule('.missions-icon-btn')
  assert.match(base, /width: 32px/)
  assert.match(base, /height: 32px/)
  assert.match(rule('.missions-icon-btn:focus-visible'), /outline:/)

  // Naruto: the same command, in ink stroke and with a drop shadow.
  const manga = rule('.missions-panel[data-skin="paper"] .missions-icon-btn')
  assert.match(manga, /1\.5px solid var\(--skin-ink\)/)
  assert.match(manga, /var\(--skin-shadow\)/)
  // Both dark-theme anchors are covered.
  assert.match(SOURCE, /:root\[data-ds-dark-theme\] \.missions-panel\[data-skin="paper"\] \.missions-icon-btn/)
  assert.match(SOURCE, /body\[data-ds-dark-theme\] \.missions-panel\[data-skin="paper"\] \.missions-icon-btn/)
  // Like the spinner, the shuriken animation turns off if less motion is requested.
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{ \.missions-icon-shuriken \{ animation: none; \} \}/)
})

test('the source of a tab is declared in TABS, not copied', () => {
  // Adding a tab (MIS-116) must not force rewriting the conditions.
  assert.match(SOURCE, /\{ id: 'missions', label: 'Missions', source: 'tracker', badge: 'missions' \},/)
  // Done carries the declared closed count: its badge is named too.
  assert.match(SOURCE, /\{ id: 'done', label: 'Done', source: 'tracker', badge: 'done' \},/)
  // Tasks does not read the tracker and carries no count.
  assert.match(SOURCE, /\{ id: 'tasks', label: 'Tasks', source: 'host', badge: 'tasks' \},/)
  // Repositories reads the host and carries the root count: its badge is
  // named, not a boolean, so each tab says which count it carries.
  assert.match(SOURCE, /\{ id: 'repositories', label: 'Repositories', source: 'host', badge: 'repositories' \},/)
  // Settings declares no scope: its sections carry their own.
  assert.match(SOURCE, /\{ id: 'settings', label: 'Settings' \},/)
  assert.match(SOURCE, /\{ id: 'usage', label: 'Usage', source: 'host' \},/)
  assert.match(SOURCE, /\{ id: 'workflows', label: 'Workflows', source: 'files' \},/)
  // The bar no longer renders Usage or Workflows: TABS keeps no trace of them.
  const start = SOURCE.indexOf('const TABS = [')
  const tabs = SOURCE.slice(start, SOURCE.indexOf(']', start))
  assert.equal(tabs.includes("'usage'"), false)
  assert.equal(tabs.includes("'workflows'"), false)
  // Settings' scope is read in its section, not in the tab.
  assert.match(SOURCE, /const tabSource = tab === 'settings' \? settingsSection\.source : TABS\.find/)
  assert.match(SOURCE, /const activeErrors = doneTab \? doneView\.errors : errors/)
  assert.match(SOURCE, /const failed = activeErrors\.length > 0/)
  // The banner and the button no longer decide on a tab id.
  assert.doesNotMatch(SOURCE, /tab === 'missions' && errors/)
})

/**
 * The list's dataset, at fixed dates: without them, an age would depend
 * on the day the suite runs.
 */
const DASH_NOW = Date.parse('2026-11-11T12:00:00Z')
const DASH_MISSIONS = [
  { key: 'MIS-1', title: 'reload the mission tab', state: 'in-review', type: 'bug', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-02T12:00:00Z' },
  { key: 'MIS-2', title: 'manga theme', state: 'ready', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-10T12:00:00Z' },
  { key: 'MIS-3', title: 'planning CSV export', state: 'in-progress', type: 'story', priority: 'urgent', project: 'core', projectName: 'Core', updatedAt: '2026-10-31T12:00:00Z', points: 5 },
  { key: 'MIS-4', title: 'compact density', state: 'in-progress', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-07T12:00:00Z', points: 3 },
  { key: 'MIS-5', title: 'unmapped status', state: null, type: 'story', priority: 'high', project: 'core', projectName: 'Core', updatedAt: '2026-11-05T12:00:00Z' },
  // A closed mission must neither show nor count: the tracker should
  // not send it, but the section does not depend on that promise. It stays
  // a high-priority bug, so the widgets have to exclude it.
  { key: 'MIS-6', title: 'closed mission', state: 'done', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z' },
  // A bug and a story ready for prod, older than the in-progress
  // missions: the four cards leave them out, the scope counts them
  // yet.
  { key: 'MIS-7', title: 'ready to ship', state: 'ready-for-prod', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-10-01T12:00:00Z' },
  { key: 'MIS-8', title: 'urgent delivery', state: 'ready-for-prod', type: 'story', priority: 'urgent', project: 'core', projectName: 'Core', updatedAt: '2026-09-01T12:00:00Z' },
  // Two blocked missions, the oldest candidates of their card:
  // the four lenses leave them out — a bug by its label, a story
  // by its dependency — whereas nothing closed them.
  { key: 'MIS-9', title: 'blocked bug', state: 'in-review', type: 'bug', priority: 'urgent', project: 'missions', projectName: 'Missions', updatedAt: '2026-09-15T12:00:00Z', blocked: true, blockedByLabel: true, blockers: [] },
  { key: 'MIS-10', title: 'blocked story', state: 'ready', type: 'story', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-09-20T12:00:00Z', blocked: true, blockedByLabel: false, blockers: [{ key: 'MIS-77', title: 'Contract', state: 'ready', url: null }] },
]

function openView(missions, loading = false) {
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
 * The open list before its first answer: nothing is proven yet, so
 * the Missions badge waits for its count like the other two.
 */
function viewWithoutAnswer() {
  return { loading: true, count: null, missions: [], errors: [], workspaceId: null, workspaceRoot: null }
}

/**
 * The open list's states published by a read: its setters are
 * functional, they are replayed on the starting state as React would.
 */
function publishedViews(setters, base) {
  return setters
    .filter((next) => typeof next === 'function')
    .map((update) => update(base))
    .filter((next) => next !== null && typeof next === 'object')
}

/**
 * An in-memory `sessionStorage`: the tab and the bar write there, as in
 * the window, without touching Node's global.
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

/** The panel mounted as is, with its session and its initial states. */
function mountPanel(initialStates, session) {
  const { api, ctx, registered } = load(undefined, initialStates, session)
  api.apply(ctx)
  return registered.main({})
}

/**
 * The sixteen hooks of `WorkflowsView`, in declaration order: the
 * harness counts the `useState` by index, so a test state is built
 * by name — never by position, otherwise an added hook shifts all the rest.
 */
const WORKFLOW_HOOKS = [
  'view', 'step', 'draft', 'chosen', 'status', 'saving', 'arc', 'version',
  'baseline', 'selectedArc', 'tab', 'creating', 'form', 'formErrors', 'creatingBusy', 'exitText',
]

/** The initial state of `WorkflowsView`, defaulting to the Information tab. */
function workflowStateValues(draft, patch = {}) {
  const base = {
    view: {
      loading: false,
      error: null,
      workflows: [draft],
      writers: ['requester', 'session', 'tool'],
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
    form: { title: '', description: '', kind: 'step', local: false },
    formErrors: {},
    creatingBusy: false,
    exitText: (draft.exit ?? []).join(', '),
  }
  return WORKFLOW_HOOKS.map((name) => (name in patch ? patch[name] : base[name]))
}

/** The panel state open on the graph, for tests that click a node. */
function workflowStates(draft, chosen = null) {
  return workflowStateValues(draft, {
    view: { loading: false, error: null, workflows: [draft], writers: ['requester', 'session', 'tool'], states: [] },
    step: 'review',
    chosen,
    tab: 'graph',
  })
}

/** The panel state open on Information, for the creation tests. */
function workflowPanelStates(draft, patch = {}) {
  return workflowStateValues(draft, patch)
}

test('without a stored tab, the panel opens on Missions', () => {
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())

  assert.equal(findAll(tree, 'MissionsView').length, 1, 'the panel must land on Missions')
  // The bar now offers only the five kept views, Missions selected.
  const tabs = findAll(tree, 'button').filter((node) => node.props.role === 'tab')
  assert.equal(tabs.length, 5)
  assert.match(textOf(tabs[0]), /^Missions/)
  assert.equal(tabs[0].props['aria-selected'], 'true')
})

test('a session stored on the removed view falls back to the Missions list', () => {
  // Given a session whose storage still carries the old tab.
  const session = memorySession({ 'missions.tab': 'dash' + 'board' })

  // When the panel reads the view on mount.
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], session)

  // Then it mounts the Missions list, never an absent view.
  assert.equal(findAll(tree, 'MissionsView').length, 1)
})

test('the tab stored by the session is reopened on mount', () => {
  // “missions.tab” comes from `TAB_KEY`: the key is the contract, not a detail.
  const session = memorySession({ 'missions.tab': 'missions' })
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], session)

  assert.equal(findAll(tree, 'MissionsView').length, 1, 'the panel must reopen on the list')
})

/** The effect that stores the view in the session, found by what it calls. */
function tabEffect(effects) {
  const found = effects.find(({ fn }) => String(fn).includes('writeStoredView('))
  assert.ok(found, 'the panel must persist the tab, not only read it')
  return found
}

test("the panel stores the open tab in the session", () => {
  const session = memorySession()
  const { api, ctx, registered, effects } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'done'], session)
  api.apply(ctx)
  registered.main({})

  // The tab is “done”: the effect must write it, not let it slip.
  tabEffect(effects).fn()
  assert.equal(session.entries.get('missions.tab'), 'done')
  // The tab effect writes only its key: the bar keeps its own.
  assert.equal(session.entries.has('missions.filters'), false)
})

test('returning to Missions removes the tab key', () => {
  const session = memorySession({ 'missions.tab': 'done' })
  const { api, ctx, registered, effects } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'missions'], session)
  api.apply(ctx)
  registered.main({})

  tabEffect(effects).fn()
  assert.equal(session.entries.has('missions.tab'), false, 'the resting state leaves no key behind')
})

test('a stored tab that no longer exists falls back to Missions', () => {
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'epics' }))

  assert.equal(findAll(tree, 'MissionsView').length, 1)
})

test('priority takes several values and the bar shows them', () => {
  const session = memorySession({ 'missions.tab': 'missions' })
  const { api, ctx, registered, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const view = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(view, 'the panel must render the list')

  const rerender = (filters) => renderTree({ type: 'MissionsView', fn: view.fn, props: { ...view.props, filters }, children: [] })
  const chip = (node) => findAll(node, 'button').find((button) => button.props.className === 'missions-select' && textOf(button).startsWith('Priority'))

  // The widget link carries two levels: the bar counts them and stays
  // active, instead of melting the two into a composite value.
  const both = chip(rerender({ ...view.props.filters, priority: ['urgent', 'high'] }))
  assert.ok(both, 'the bar must render the Priority filter')
  assert.equal(both.props['data-active'], 'true')
  assert.equal(both.props['aria-label'], 'Filter by priority (2 selected)')
  assert.match(textOf(both), /Priority2 selected/)

  // A single level keeps its label; none falls back to “All”.
  assert.match(textOf(chip(rerender({ ...view.props.filters, priority: ['high'] }))), /PriorityHigh/)
  const none = chip(rerender({ ...view.props.filters, priority: null }))
  assert.equal(none.props['data-active'], 'false')
  assert.match(textOf(none), /PriorityAll/)

  // The click toggles the menu open, which carries real checkboxes.
  both.props.onClick()
  assert.ok(setters.length > 0)
  assert.match(SOURCE, /allLabel: 'All priorities'/)
  assert.match(SOURCE, /type: 'checkbox'/)
})
test('the Type, Epic and Repository chips take several values and the bar shows them', () => {
  const session = memorySession({ 'missions.tab': 'missions' })
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const view = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(view, 'the panel must render the list')

  // The session does not carry the new dimensions on mount: the view
  // renders alone with the bar we want to show.
  const rerender = (filters) => renderTree({ type: 'MissionsView', fn: view.fn, props: { ...view.props, filters }, children: [] })
  const chip = (node, label) => findAll(node, 'button')
    .find((button) => button.props.className === 'missions-select' && textOf(button).startsWith(label))
  const showFilter = (label, filters) => {
    const node = chip(rerender({ ...view.props.filters, ...filters }), label)
    assert.ok(node, `the ${label} chip is rendered`)
    return node
  }

  // Each dimension reads in three states: no value, one, two.
  assert.match(textOf(showFilter('Type', { type: null })), /TypeAll/)
  const oneType = showFilter('Type', { type: ['bug'] })
  assert.equal(oneType.props['data-active'], 'true')
  assert.match(textOf(oneType), /TypeBug/)
  const twoTypes = showFilter('Type', { type: ['bug', 'story'] })
  assert.equal(twoTypes.props['aria-label'], 'Filter by type (2 selected)')
  assert.match(textOf(twoTypes), /Type2 selected/)

  assert.match(textOf(showFilter('Epic', { epic: null })), /EpicAll/)
  assert.match(textOf(showFilter('Epic', { epic: ['Socle'] })), /EpicSocle/)
  assert.equal(showFilter('Epic', { epic: ['Socle', 'Workspace'] }).props['aria-label'], 'Filter by epic (2 selected)')

  assert.match(textOf(showFilter('Repository', { project: null })), /RepositoryAll/)
  // The chip names the repository by its name, as the bar did.
  assert.match(textOf(showFilter('Repository', { project: ['missions'] })), /RepositoryMissions/)
  assert.equal(showFilter('Repository', { project: ['missions', 'socle'] }).props['aria-label'], 'Filter by repository (2 selected)')

  const inactiveValue = showFilter('Type', { type: null })
  assert.equal(inactiveValue.props['data-active'], 'false')
  assert.equal(inactiveValue.props['aria-expanded'], 'false', 'the menu stays closed until it is opened')
})

test('a long epic label keeps its full text in a tooltip in the menu', () => {
  // Given a Jira epic whose name exceeds the menu width
  const longEpic = 'Jira epic whose name widely exceeds the width of the filter bar menu'
  const missions = [{ ...DASH_MISSIONS[1], epic: longEpic }]
  const { api, ctx, registered, queue } = load(
    undefined,
    [EMPTY_BAR, openView(missions), 'missions', '', EMPTY_BAR.filters],
    memorySession(),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const panelViewNode = findAll(tree, 'MissionsView')[0]

  // When the Epic menu is open
  const panelViewOut = panelViewNode.fn({ ...panelViewNode.props, children: panelViewNode.children })
  const rawValue = findAll(panelViewOut, 'Workbench')[0].props.filters
  const { openNode } = clickFilterBox(rawValue, queue, 'Epic', 0)

  // Then the name truncated on screen keeps its full text in a tooltip
  const nameValue = findAll(openNode, 'span').find((node) => node.props.className === 'missions-status-name')
  assert.ok(nameValue, 'the option carries its name')
  assert.equal(nameValue.props.title, longEpic)
  assert.match(textOf(nameValue), /Jira epic whose name widely exceeds/)
})

test('the Type menu checks both values, unchecking one leaves the other', () => {
  const spy = usageSpy()
  try {
    const { api, ctx, registered, queue } = load(
      undefined,
      [
        EMPTY_BAR,
        openView(DASH_MISSIONS),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: ['bug', 'story'] },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const panelViewNode = findAll(tree, 'MissionsView')[0]
    const panelViewOut = panelViewNode.fn({ ...panelViewNode.props, children: panelViewNode.children })
    const rawValue = findAll(panelViewOut, 'Workbench')[0].props.filters

    // The open menu checks exactly the bar values: two boxes.
    const { openNode, caisse } = clickFilterBox(rawValue, queue, 'Type', 0)
    const cases = findAll(openNode, 'input').filter((node) => node.props.type === 'checkbox')
    assert.deepEqual(cases.map((node) => node.props.checked), [true, true])

    // Unchecking the first value publishes the second, alone.
    caisse.props.onChange()
    spy.gestureEntry('filter.type', 'story')
  } finally {
    spy.restore()
  }
})

test('checking a value before another sorts the list in the panel order', () => {
  const spy = usageSpy()
  try {
    const { api, ctx, registered, queue } = load(
      undefined,
      [
        EMPTY_BAR,
        openView(DASH_MISSIONS),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: ['story'] },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const panelViewNode = findAll(tree, 'MissionsView')[0]
    const panelViewOut = panelViewNode.fn({ ...panelViewNode.props, children: panelViewNode.children })
    const rawValue = findAll(panelViewOut, 'Workbench')[0].props.filters

    // “story” was checked; checking “bug” publishes the list in the order of
    // panel, not that of the click.
    const { caisse } = clickFilterBox(rawValue, queue, 'Type', 0)
    caisse.props.onChange()
    spy.gestureEntry('filter.type', 'bug,story')
  } finally {
    spy.restore()
  }
})

test('unchecking the last box empties the dimension, with no published detail', () => {
  const spy = usageSpy()
  try {
    const { api, ctx, registered, queue } = load(
      undefined,
      [
        EMPTY_BAR,
        openView(DASH_MISSIONS),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: ['bug'] },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const panelViewNode = findAll(tree, 'MissionsView')[0]
    const panelViewOut = panelViewNode.fn({ ...panelViewNode.props, children: panelViewNode.children })
    const rawValue = findAll(panelViewOut, 'Workbench')[0].props.filters

    const { caisse } = clickFilterBox(rawValue, queue, 'Type', 0)
    // The bar receives null; the record names the gesture with no detail, as for
    // any dimension reset.
    caisse.props.onChange()
    spy.gestureEntry('filter.type', undefined)
  } finally {
    spy.restore()
  }
})

test('each drawer keeps the missions-drawer family and its title', () => {
  // Given a mission sheet, which the panel mounts in its right drawer,
  // and that of a repository, which keeps its own panel.
  const { tree: sheetValue } = mountDrawer()
  const drawerView = findAll(sheetValue, 'aside')[0]
  const repositoryNode = findAll(repositoryDrawer(REPO_SCAN.repositories[0]).inner, 'aside')[0]
  const cas = [
    [drawerView, MISSION.title],
    [repositoryNode, REPO_SCAN.repositories[0].name],
  ]

  // Then each drawer keeps the common class and its title, one after the other.
  for (const [aside, titleText] of cas) {
    assert.ok(aside, 'the drawer is mounted')
    assert.match(aside.props.className, /(^|\s)missions-drawer(\s|$)/)
    assert.equal(textOf(findAll(aside, 'h2')[0]), titleText)
  }

  // Then the sheet is no longer rendered in the tree: the panel holds it alone.
  const renderedTree = mountDrawer().workbench
  assert.equal(findAll(renderedTree, 'aside').length, 0)
  assert.equal(findAll(renderedTree, 'MissionDrawer').length, 0)
})

test('the drawer is mounted in the three other tabs, and not under Settings', () => {
  // Given each tab of the panel, mounted at rest, with no mission chosen.
  const tabNodes = ['missions', 'done', 'repositories']
  const emptyValue = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
  const stateList = (tabNode) => [
    EMPTY_BAR, emptyValue, tabNode, '', { ...EMPTY_BAR.filters }, null, 'default', null,
    EMPTY_BAR, emptyValue, '', { ...EMPTY_BAR.filters, state: ['done'] }, 0, 'usage', 0, null,
  ]

  for (const tabNode of tabNodes) {
    // Then the tab mounts one drawer and only one, in the drawer family.
    const tree = mountPanel(stateList(tabNode))
    const asides = findAll(tree, 'aside')
    assert.equal(asides.length, 1, `${tabNode}: one drawer and only one`)
    assert.match(asides[0].props.className, /(^|\s)missions-drawer(\s|$)/, `${tabNode}: the drawer family`)

    // Then each drawer says what it waits for: a repository sheet, otherwise that
    // of a mission.
    if (tabNode === 'repositories') {
      assert.equal(asides[0].props['aria-label'], 'Repository details')
      assert.equal(textOf(asides[0]), 'Select a repository to see its remote, its upstream and its last commits.')
    } else {
      assert.equal(asides[0].props['aria-label'], 'Mission details')
      assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')
      assert.equal(textOf(asides[0]), 'Select a mission to see its details and act on it.')
    }

    // Then the body comes first and the drawer takes the second place.
    const contentText = findAll(tree, 'div').find((node) => node.props.className === 'missions-content')
    assert.ok(contentText, `${tabNode}: missions-content is mounted`)
    const childNodes = contentText.children.filter((childNode) => childNode !== null && childNode !== undefined)
    assert.equal(childNodes.length, 2, `${tabNode}: the body and its drawer`)
    assert.equal(childNodes[0].props.className, 'missions-body')
    assert.equal(childNodes[1].props['aria-label'], asides[0].props['aria-label'])
  }

  // Then under Settings, no drawer: the body stays alone and gains the 380 px.
  const settings = mountPanel(stateList('settings'))
  assert.equal(findAll(settings, 'aside').length, 0, 'Settings mounts no drawer')
  assert.doesNotMatch(textOf(settings), /Select a mission to see its details/)
  const contentText = findAll(settings, 'div').find((node) => node.props.className === 'missions-content')
  const childNodes = contentText.children.filter((childNode) => childNode !== null && childNode !== undefined)
  assert.equal(childNodes.length, 1, 'the body alone')
  assert.equal(childNodes[0].props.className, 'missions-body')
})

test('the empty drawer keeps the class and the Done invitation', () => {
  // Given the panel mounted on Missions without a selection.
  const tree = mountPanel([EMPTY_BAR, openView([]), 'missions'])

  // Then the drawer is Done's, down to the class and the text.
  const drawerView = findAll(tree, 'aside')[0]
  assert.equal(drawerView.props.className, 'missions-drawer missions-drawer--empty')
  assert.equal(drawerView.props['aria-label'], 'Mission details')
  assert.equal(textOf(drawerView), 'Select a mission to see its details and act on it.')

  // Then its centering and its rule come from the empty drawer rule, and the
  // paper skin keeps its thicker rule and its ink 3.
  assert.match(rule('.missions-drawer--empty'), /justify-content: center/)
  assert.match(rule('.missions-drawer--empty'), /align-items: center/)
  assert.match(rule('.missions-drawer--empty'), /border-left: 1px dashed/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer--empty \{ border-left: 1\.5px dashed var\(--skin-line-strong\); \}/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-drawer-hint \{ color: var\(--skin-ink-3\); \}/)
})
test('under Missions, missions-content carries the body then its empty drawer', () => {
  // Given the panel mounted on Missions.
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS), 'missions'])

  // Then missions-content carries two children, the body then the empty drawer, and
  // the body keeps the remaining width.
  const contentText = findAll(tree, 'div').find((node) => node.props.className === 'missions-content')
  assert.ok(contentText, 'missions-content is mounted')
  const childNodes = contentText.children.filter((childNode) => childNode !== null && childNode !== undefined)
  assert.equal(childNodes.length, 2)
  assert.equal(childNodes[0].props.className, 'missions-body')
  assert.equal(childNodes[1].props['aria-label'], 'Mission details')
  assert.match(rule('.missions-body'), /flex: 1/)
  assert.match(rule('.missions-body'), /min-width: 0/)

  // Then the two columns hold: the drawer has its fixed width and no
  // rule does not hide it.
  assert.match(rule('.missions-content'), /display: flex/)
  assert.match(rule('.missions-drawer'), /flex: none/)
  assert.match(rule('.missions-drawer'), /width: 380px/)
  assert.match(rule('.missions-drawer'), /max-width: 46%/)
  assert.doesNotMatch(SOURCE, /\.missions-drawer[^{}]*\{[^}]*display: none/)
})

test('the chosen sheet is mounted once in the Missions drawer', () => {
  // Given a mission chosen under Missions.
  const onMissions = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS), 'missions', '', EMPTY_BAR.filters, MISSION])

  // Then the sheet is rendered once, without an extra gate, and the body
  // keeps its drawer beside it.
  const sheetValue = findAll(onMissions, 'MissionDrawer')
  assert.equal(sheetValue.length, 1, 'the chosen mission sheet is rendered once')
  assert.equal(sheetValue[0].props.mission.key, MISSION.key)
  assert.equal(sheetValue[0].props.onOpenFullMission, undefined)
  const contentText = findAll(onMissions, 'div').find((node) => node.props.className === 'missions-content')
  const childNodes = contentText.children.filter((childNode) => childNode !== null && childNode !== undefined)
  assert.equal(childNodes.length, 2, 'the body and its drawer')
  assert.equal(childNodes[1].type, 'MissionDrawer')
  assert.equal(childNodes[1].props.mission.key, MISSION.key)

  // Then at rest, the empty drawer stays: the width does not return to the body.
  const repos = findAll(mountPanel([EMPTY_BAR, openView(DASH_MISSIONS), 'missions']), 'div')
    .find((node) => node.props.className === 'missions-content')
  const own = repos.children.filter((childNode) => childNode !== null && childNode !== undefined)
  assert.equal(own.length, 2)
  assert.equal(own[0].props.className, 'missions-body')
  assert.equal(own[1].props.className, 'missions-drawer missions-drawer--empty')
})

test('closing the sheet leaves the drawer empty and the width to the drawer', () => {
  // Given the panel mounted on a chosen mission, whose drawer carries the
  // close that the panel passed to it.
  const panelView = [EMPTY_BAR, openView(DASH_MISSIONS), 'missions', '', EMPTY_BAR.filters, MISSION]
  const { api, ctx, registered, queue, resetHooks } = load(undefined, [...panelView])
  api.apply(ctx)
  const openNode = registered.main({})
  assert.equal(findAll(openNode, 'MissionDrawer').length, 1)

  // When the sheet asks for its close through its `onClose`.
  findAll(openNode, 'MissionDrawer')[0].props.onClose()
  resetHooks()
  queue.length = 0
  queue.push(...panelView)
  const closedNode = registered.main({})

  // Then the drawer stays mounted, empty, at its width: the list does not take back the
  // right half that MIS-220 returned to it on closing.
  assert.equal(findAll(closedNode, 'MissionDrawer').length, 0)
  const asides = findAll(closedNode, 'aside')
  assert.equal(asides.length, 1, 'the drawer stays mounted after closing')
  assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')
  const contentText = findAll(closedNode, 'div').find((node) => node.props.className === 'missions-content')
  const childNodes = contentText.children.filter((childNode) => childNode !== null && childNode !== undefined)
  assert.equal(childNodes.length, 2, 'the body and its empty drawer')
  assert.equal(childNodes[1].props['aria-label'], 'Mission details')
})

test('Settings mounts its three sections without a drawer', () => {
  // Given Settings open on Usage, which the panel mounts in its body.
  const { tree } = mountUsage()
  const settings = renderTree(findAll(tree, 'SettingsView')[0])
  const nav = findAll(settings, 'div').find((node) => node.props.className === 'missions-settings-nav')
  assert.ok(nav, 'the Settings navigation is mounted')

  // Then the three views are offered, in order, and only one is mounted.
  const tabNodes = findAll(nav, 'button').map((node) => node.props['aria-controls'])
  assert.deepEqual(tabNodes, [
    'missions-settings-panel-usage',
    'missions-settings-panel-workflows',
    'missions-settings-panel-playbook',
  ])
  const panelView = findAll(settings, 'section').find((node) => node.props.className === 'missions-settings-panel')
  assert.equal(panelView.props['data-section'], 'usage')

  // Then no right drawer under Settings, whatever the mounted section:
  // the width returns to the body, and the mission keeps its sheet elsewhere.
  for (const section of ['usage', 'workflows', 'playbook']) {
    const renderedTree = mountSection(section)
    assert.equal(findAll(renderedTree, 'aside').length, 0, `${section}: no drawer`)
    assert.doesNotMatch(textOf(renderedTree), /Select a mission to see its details and act on it\./)
  }

  // Then a chosen sheet does not open under Settings.
  const { tree: chosenItem } = mountUsage(USAGE_LOADED, MISSION)
  assert.equal(findAll(chosenItem, 'MissionDrawer').length, 0)
  assert.equal(findAll(chosenItem, 'aside').length, 0)
})

test('Settings folds the Playbook path under 820 px of panel', () => {
  // Given the container query set on the Settings panel, and not on
  // the window: a narrow panel in a wide window must fold.
  assert.match(rule('.missions-settings-panel'), /container-type: inline-size/)

  // Then Workflows keeps its 560 px threshold, without a Playbook rule.
  const smallValue = SOURCE.match(/@container \(max-width: 560px\) \{\n([\s\S]*?)\n\}/)
  assert.ok(smallValue, 'the Workflows container query is declared')
  assert.match(smallValue[1], /\.wf-layout \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  assert.match(smallValue[1], /\.wf-list \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  assert.match(smallValue[1], /\.wf-prop code, \.wf-pick-title \{ overflow-wrap: anywhere; \}/)
  assert.doesNotMatch(smallValue[1], /\.pb-/, 'the Playbook has its own threshold')

  // Then under 820 px, the rail folds into chips without states or counts and
  // the header stacks.
  const large = SOURCE.match(/@container \(max-width: 820px\) \{\n([\s\S]*?)\n\}/)
  assert.ok(large, 'the Playbook container query is declared')
  assert.match(large[1], /\.pb-path-layout \{ grid-template-columns: minmax\(0, 1fr\); gap: 12px; \}/)
  assert.match(large[1], /\.pb-steps \{ flex-direction: row; flex-wrap: wrap; gap: 6px; flex: 1; min-width: 0; \}/)
  assert.match(large[1], /\.pb-step \{ display: flex; align-items: center; gap: 7px; width: auto; padding: 5px 9px 5px 6px; border: 1px solid var\(--dsw-alias-border-l2, rgba\(0,0,0,\.10\)\); border-radius: 999px;/)
  assert.match(large[1], /\.pb-step-states, \.pb-step-lines \{ display: none; \}/)
  assert.match(large[1], /\.pb-page-head \{ flex-direction: column; gap: 10px; \}/)
  assert.match(large[1], /\.pb-page-actions \{ align-self: flex-start; justify-content: flex-start; padding-top: 0; \}/)

  // Then the 820 px query comes after the base rules and after the
  // 560 px one, otherwise the base rule would win at equal specificity.
  const at = SOURCE.lastIndexOf('@container (max-width: 820px)')
  assert.ok(at > SOURCE.indexOf('.pb-path-layout {'), 'the query follows the Playbook base rule')
  assert.ok(at > SOURCE.indexOf('@container (max-width: 560px)'), 'the query follows the Workflows one')

  // Then the editor counts its margins in its width: at 100% plus 26 px of
  // padding and rule, it would push the narrow panel beyond its
  // clientWidth.
  assert.match(rule('.pb-text'), /box-sizing: border-box/)

  // Then the 860 px viewport step remains: it handles the window, the query
  // handles the panel.
  assert.match(SOURCE, /@media \(max-width: 860px\) \{/)
  assert.match(SOURCE, /@media \(max-width: 900px\) \{[\s\S]*?\.wf-layout/)
})

test('an inherited bar keeps its search and its filters, without its sort', () => {
  const reads = []
  // Given a session from before MIS-18: the bar still carries `sort`.
  const barNode = {
    query: 'panel', type: 'bug', state: 'ready', epic: 'Workspace',
    priority: 'urgent', project: 'missions', missing: 'any', sort: 'points',
  }
  const session = {
    getItem: (key) => {
      reads.push(key)
      // `missions.tab` keeps the tab name as is; the bar, its JSON.
      if (key === 'missions.tab') return 'missions'
      if (key === 'missions.filters') return JSON.stringify(barNode)
      return null
    },
    setItem: () => {},
    removeItem: () => {},
  }

  // When the panel mounts on that session.
  const { api, ctx, registered } = load(undefined, [], session)
  api.apply(ctx)
  let tree = null
  assert.doesNotThrow(() => { tree = registered.main({}) })

  // Then it takes back the search and the filters, and the sort it ignores does
  // break nothing: the bar no longer renders a sort select.
  const viewNode = findAll(tree, 'MissionsView')[0]
  assert.ok(viewNode, 'the Missions tab is mounted')
  assert.equal(viewNode.props.query, 'panel')
  assert.deepEqual(viewNode.props.filters, {
    type: ['bug'], state: ['ready'], epic: ['Workspace'],
    priority: ['urgent'], project: ['missions'], missing: 'any',
  })
  const select = findAll(viewNode, 'select').find((node) => /^Filter by /.test(node.props['aria-label'] ?? ''))
  assert.equal(select, undefined, 'no sort select is rendered')
  assert.doesNotMatch(textOf(viewNode), /Filter by sort/)

  // Three reads on mount, in this order: the open bar, the tab,
  // then Done's bar. The mount resumes the session as it was
  // left, without ever mixing the two scopes.
  assert.deepEqual(reads, ['missions.filters', 'missions.tab', 'missions.filters.done'])
})

test('a corrupt bar or a broken storage does not break the mount', () => {
  const sessions = [
    { getItem: () => 'not json', setItem: () => {}, removeItem: () => {} },
    { getItem: () => { throw new Error('blocked') }, setItem: () => {}, removeItem: () => {} },
    {},
    undefined,
  ]
  for (const session of sessions) {
    const { api, ctx, registered } = load(undefined, [], session)
    api.apply(ctx)
    assert.doesNotThrow(() => registered.main({}), 'mount with a degraded storage')
  }
})

test('the bar is restored on mount and rewritten on every change', () => {
  // The bar lives in the session: one single key, read on mount, rewritten by
  // the effect as soon as the search, a filter or the sort changes.
  assert.match(SOURCE, /FILTERS_KEY = 'missions\.filters'/)
  assert.match(SOURCE, /DONE_FILTERS_KEY = 'missions\.filters\.done'/)
  assert.match(SOURCE, /function filterStorage\(\) \{\s+try \{\s+return typeof sessionStorage === 'undefined' \? null : sessionStorage/)
  assert.match(SOURCE, /const \[restored\] = React\.useState\(\(\) => filterBarState\(readFilterSnapshot\(filterStorage\(\)\)\)\)/)
  assert.match(SOURCE, /const \[query, setQuery\] = React\.useState\(restored\.query\)/)
  assert.match(SOURCE, /const \[filters, setFilters\] = React\.useState\(restored\.filters\)/)
  // Sort left the bar: no more sort state, and no more sort in the session.
  assert.doesNotMatch(SOURCE, /const \[sort, setSort\]/)
  assert.doesNotMatch(SOURCE, /sort: restored\.sort/)
  // Done has its own key, reread with its scope.
  assert.match(SOURCE, /const \[doneRestored\] = React\.useState\(\(\) => filterBarState\(readFilterSnapshot\(filterStorage\(\), DONE_FILTERS_KEY, \{ allowDone: true \}\), \{ allowDone: true \}\)\)/)
  assert.match(SOURCE, /const \[doneFilters, setDoneFilters\] = React\.useState\(\{ \.\.\.doneRestored\.filters, state: \['done'\] \}\)/)
  assert.match(SOURCE, /writeFilterSnapshot\(filterStorage\(\), \{ query, filters \}\)/)
  assert.doesNotMatch(SOURCE, /writeFilterSnapshot\(filterStorage\(\), \{ query, filters, sort \}\)/)
  assert.match(SOURCE, /writeFilterSnapshot\(filterStorage\(\), \{ query: doneQuery, filters: doneFilters \}, DONE_FILTERS_KEY, \{ allowDone: true \}\)/)
  assert.match(SOURCE, /\}, \[query, filters\]\)/)
  assert.doesNotMatch(SOURCE, /\}, \[query, filters, sort\]\)/)
  // `Clear` returns a fresh object: it empties the filters without sharing the empty state,
  // and keeps Done’s fixed status in its own scope.
  assert.match(SOURCE, /if \(doneTab\) setDoneFilters\(\{ \.\.\.EMPTY_FILTERS, state: \['done'\] \}\)/)
  assert.match(SOURCE, /else setFilters\(\{ \.\.\.EMPTY_FILTERS \}\)/)
  // No bar key in localStorage: it does not survive the app.
  assert.doesNotMatch(SOURCE, /localStorage\.(?:get|set)Item\(FILTERS_KEY/)
})

test('the bar opens Settings on the stored section, and Workflows mounts the editor there', () => {
  const session = memorySession({ 'missions.tab': 'workflows' })
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], session)

  // The bar no longer carries Workflows: a Settings tab opens on its section.
  assert.equal(findAll(tree, 'SettingsView').length, 1, 'the Settings tab carries the two-pane view')
  assert.equal(findAll(tree, 'WorkflowsView').length, 1, 'the Workflows section carries the path editor')
  assert.equal(findAll(tree, 'MissionsView').length, 0)
  assert.equal(findAll(tree, 'MissionDrawer').length, 0, 'no mission has a drawer under Settings')
  assert.match(textOf(tree), /Settings/)

  // The navigation names the two sections, each before its icon, and the
  // restored section is the selected one.
  const settings = renderTree(findAll(tree, 'SettingsView')[0])
  const nav = findAll(settings, 'button').filter((node) => node.props.className === 'missions-settings-tab')
  assert.deepEqual(nav.map((node) => textOf(node)), ['Usage', 'Workflows', 'Playbook'])
  assert.equal(nav[1].props['aria-selected'], 'true', 'the stored section is the selected one')
  assert.equal(nav[0].props['aria-selected'], 'false')
  assert.equal(findAll(settings, 'svg').filter((node) => /missions-tab-icon-/.test(node.props.className ?? '')).length >= 2, true)

  // Rendered for real, the section says what it waits for before the first
  // server answer.
  const inner = renderTree(findAll(tree, 'WorkflowsView')[0])
  assert.match(textOf(inner), /Loading the path…/)
  assert.equal(findAll(inner, 'svg').length, 0, 'no graph until the model is there')
})

test('the editor asks the server for the path and keeps the open step', async () => {
  // The load effect is collected, not run: the test calls it itself
  // with a makeshift `fetch`, and reads the request that really leaves.
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url, options })
    return { json: async () => ({ workflows: [], writers: ['requester', 'session', 'tool'], states: ['to-refine'] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows', 'missions.workflow-step': 'review' })
    const { api, ctx, registered, effects } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    // The panel effects (including its 60 s refresh) are not
    // run: only those the tab view arms on mounting are.
    const beforeCall = effects.length
    renderTree(findAll(tree, 'WorkflowsView')[0])
    for (const effect of effects.slice(beforeCall)) effect.fn()

    assert.equal(recordedCalls[0]?.url, 'missions/api/workflows')
    assert.equal(recordedCalls[0]?.options?.headers?.accept, 'application/json')
    // The step left open is rewritten as is: the session finds it again.
    assert.equal(session.entries.get('missions.workflow-step'), 'review')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the graph has its rules: nodes, selection, dotted return', () => {
  assert.match(rule('.wf-node'), /stroke-width: 1/)
  assert.match(rule('.wf-node--step'), /cursor: pointer/)
  assert.match(rule('.wf-node--selected'), /stroke-width: 2/)
  assert.match(rule('.wf-link--back'), /stroke-dasharray/)
  assert.match(rule('.wf-canvas-wrap'), /overflow: auto/)
  assert.match(rule('.wf-layout'), /grid-template-columns: minmax\(0, 1fr\) 300px/)
  // The graph takes back the panel visual vocabulary: the variables of the
  // theme, not fixed colors — the manga theme follows without one more rule.
  assert.match(rule('.wf-card'), /border-radius: 12px/)
})

test('the Information and Graph tabs have their rules', () => {
  assert.match(rule('.wf-tabs'), /display: flex/)
  assert.match(rule('.wf-tab--active'), /font-weight: 600/)
  assert.match(rule('.wf-panel'), /border-radius: 12px/)
  assert.match(rule('.wf-panel-head'), /justify-content: space-between/)
  // The rule must start a line: a concatenation prefix made it
  // invalid for the browser, which silently dropped it.
  assert.match(SOURCE, /\n\.wf-detail-head \{ display: flex/, 'the detail head rule is intact')
})

test('the two tabs read and are chosen', () => {
  const { rendered, setters } = showWorkflows([workflowEntry()], { tab: 'infos' })
  const itemList = findAll(rendered, 'div').find((node) => node.props.role === 'tablist')
  assert.ok(itemList, 'the tabs bar has its role')
  const tabNodes = findAll(rendered, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(tabNodes.map((node) => textOf(node)), ['Information', 'Graph'])
  assert.equal(tabNodes[0].props['aria-selected'], 'true')
  assert.equal(tabNodes[1].props['aria-selected'], 'false')

  tabNodes[1].props.onClick()
  assert.equal(setters.at(-1), 'graph', 'the click switches the tab')
})

test('the card says the description, or the summary by default', () => {
  const describedFlag = workflowEntry({ description: 'The incidents that remain to be handled.' })
  const { rendered } = showWorkflows([describedFlag])
  const cardNode = findAll(rendered, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.match(textOf(cardNode), /The incidents that remain to be handled\./)
  assert.doesNotMatch(textOf(cardNode), /Understand the ticket/, 'the description takes the summary’s place')

  const withoutDescription = showWorkflows([workflowEntry()]).rendered
  const repliee = findAll(withoutDescription, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.match(textOf(repliee), /Understand the ticket/, 'without a description, the card keeps its summary')
})

test('Information shows the key and the document, never in an input', () => {
  const { rendered } = showWorkflows([workflowEntry()], { tab: 'infos' })
  const codes = findAll(rendered, 'code').map(textOf)
  assert.ok(codes.includes('framing'), 'the key reads')
  assert.ok(codes.includes('workflows/framing.md'), 'the document reads')
  const valueList = findAll(rendered, 'input').map((node) => node.props.value)
  assert.equal(valueList.includes('framing'), false, 'the key is not edited')
  assert.equal(valueList.includes('workflows/framing.md'), false, 'the document is not edited')
  assert.match(textOf(rendered), /follow from it/, 'the panel says where they come from')
})

test('a dirty draft refuses to open the creation', () => {
  const { rendered, setters } = showWorkflows([workflowEntry()], {
    tab: 'infos',
    draft: { ...modelOf(workflowEntry()), title: 'Framing edited' },
  })
  findAll(rendered, 'button').find((node) => textOf(node) === 'New workflow').props.onClick()
  assert.equal(setters.some((value) => value?.kind === 'error' && /first/.test(value.message)), true, 'the panel asks to save or cancel')
})

test('the forms stack their fields on one column', () => {
  assert.match(rule('.wf-form'), /grid-template-columns: minmax\(0, 1fr\)/)
  assert.match(rule('.wf-form-actions'), /grid-column: 1 \/ -1/)
  assert.doesNotMatch(SOURCE, /@media \(max-width: 640px\) \{[\s\S]*?\.wf-form \{/, 'the media query no longer repeats the grid')
})

test('the list, the drawer and the canvas keep their fallback rules', () => {
  assert.match(rule('.wf-list'), /grid-template-columns: repeat\(auto-fill, minmax\(240px, 1fr\)\)/)
  assert.match(SOURCE, /@media \(max-width: 900px\) \{\s*\.wf-layout \{ grid-template-columns: minmax\(0, 1fr\); \}/)
  assert.match(rule('.wf-canvas-wrap'), /overflow: auto/)
  assert.match(rule('.missions-body'), /overflow: auto/)
})

test('the choice diamond is drawn, shows the full conditions and opens the gesture', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const session = memorySession({ 'missions.tab': 'workflows' })
  const { api, ctx, registered, queue, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const tree = registered.main({})
  const viewNode = findAll(tree, 'WorkflowsView')[0]
  assert.ok(viewNode, 'the Workflows tab is mounted')

  // First render: the real review graph, with no selection.
  queue.push(...workflowStates(review))
  const graph = renderTree(viewNode)
  const diamonds = findAll(graph, 'polygon').filter((node) => /wf-node--decision/.test(node.props.className ?? ''))
  assert.equal(diamonds.length, 1, 'the decide node carries a diamond')

  const labels = findAll(graph, 'text').filter((node) => /wf-link-label--forward/.test(node.props.className ?? ''))
  const texts = labels.map((node) => textOf(node))
  assert.ok(texts.includes('the validation is cited on each PR'))
  assert.ok(texts.includes('the requester redoes the framing'), 'the long condition is shown in full')
  assert.ok(texts.includes('the colleagues requested changes'))
  assert.equal(texts.some((text) => text.includes('…')), false, 'no label is truncated')

  // A click on the diamond chooses the gesture it represents.
  const group = findAll(graph, 'g').find((node) => node.props.key === 'decision-decide')
  assert.ok(group, 'the diamond of “decide” is clickable')
  group.props.onClick()
  assert.deepEqual(setters.slice(-3), ['decide', 'graph', null], 'the click opens the gesture and switches to Graph')

  // With this choice, the “Step” card opens and the diamond marks itself.
  queue.push(...workflowStates(review, 'decide'))
  const chosen = renderTree(viewNode)
  const titles = findAll(chosen, 'div').filter((node) => node.props.className === 'wf-card-title')
  assert.equal(textOf(titles[0]), 'Step')
  const marked = findAll(chosen, 'polygon').filter((node) => /wf-node--decision/.test(node.props.className ?? '') && /wf-node--selected/.test(node.props.className ?? ''))
  assert.equal(marked.length, 1, 'the diamond of the chosen gesture marks itself')
})

test('Save sends the model, and the server answer replaces the draft', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url, options })
    return {
      ok: true,
      json: async () => ({ workflow: 'review', file: 'workflows/model/review.yml', entry: review, errors: [], orphanSections: [], headings: review.headings }),
    }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    queue.push(...workflowPanelStates(review))
    const inner = renderTree(findAll(tree, 'WorkflowsView')[0])
    recordedCalls.length = 0

    const saveButton = findAll(inner, 'button').find((node) => textOf(node) === 'Save')
    saveButton.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // The file is written by the host route: the panel sends the whole
    // model and judges nothing itself.
    const sendingState = recordedCalls.find((recordedCall) => recordedCall.url === 'missions/api/workflows/model')
    assert.equal(sendingState?.options?.method, 'POST')
    const bodyValue = JSON.parse(sendingState.options.body)
    assert.equal(bodyValue.workflow, 'review')
    assert.equal(bodyValue.model.nodes.length, review.nodes.length)
    assert.equal(setters.some((value) => value?.kind === 'ok' && value.message === 'Saved — workflows/model/review.yml'), true)
    assert.equal(setters.some((value) => value?.workflow === 'review' && value?.title === review.title), true, 'the server answer becomes the list again')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Cancel returns the draft to the last read state, sending nothing', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const realFetch = globalThis.fetch
  const recordedCalls = []
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url, options })
    return { ok: true, json: async () => ({ workflows: [review], writers: ['session'], states: [] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    queue.push(...workflowPanelStates(review))
    const inner = renderTree(findAll(tree, 'WorkflowsView')[0])

    const cancelAction = findAll(inner, 'button').find((node) => textOf(node) === 'Cancel')
    cancelAction.props.onClick()

    const renderedView = setters.filter((value) => value && value.workflow === 'review').at(-1)
    assert.equal(renderedView?.nodes.length, review.nodes.length, 'the draft returns to the server read')
    assert.equal(setters.some((value) => value?.kind === 'ok' && value.message === 'Changes cancelled.'), true)
    assert.equal(recordedCalls.length, 0, 'Cancel writes nothing')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Reload asks the server for the list again', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const realFetch = globalThis.fetch
  const recordedCalls = []
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url, options })
    return { ok: true, json: async () => ({ workflows: [review], writers: ['session'], states: [] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const tree = registered.main({})
    queue.push(...workflowPanelStates(review))
    const inner = renderTree(findAll(tree, 'WorkflowsView')[0])
    recordedCalls.length = 0

    findAll(inner, 'button').find((node) => textOf(node) === 'Reload').props.onClick()
    await Promise.resolve()

    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/workflows').length, 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the creation only asks for the title, the description and the type', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const session = memorySession({ 'missions.tab': 'workflows' })
  const { api, ctx, registered, queue, reset } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const viewNode = findAll(registered.main({}), 'WorkflowsView')[0]
  queue.push(...workflowPanelStates(review))
  let inner = renderTree(viewNode)

  findAll(inner, 'button').find((node) => textOf(node) === 'New workflow').props.onClick()
  reset()
  queue.push(...workflowPanelStates(review, { creating: true }))
  inner = renderTree(viewNode)
  const form = findAll(inner, 'form')[0]
  assert.ok(form, 'the creation form is open')
  const labelItems = findAll(form, 'label').map((label) => textOf(findAll(label, 'span')[0]))
  assert.deepEqual(labelItems, ['Title', 'Description', 'Type'], 'three fields, not one more')
  assert.equal(findAll(form, 'input').length, 1, 'the title only: the key and the document are not typed')
  const description = findAll(form, 'textarea')[0]
  assert.ok(description, 'the description is a textarea')
  assert.ok(Number(description.props.rows) >= 3, 'at least three lines')
  assert.equal(description.props.maxLength, 280)
  assert.equal(findAll(form, 'select').length, 1, 'only the type is chosen')
  const versionedFlag = findAll(form, 'button').find((node) => node.props.role === 'switch')
  assert.ok(versionedFlag, 'the versioning switch is there')
  assert.equal(versionedFlag.props['aria-checked'], 'true', 'checked by default: versioned')
  assert.match(textOf(versionedFlag), /Versioned/)
})

test('the creation sends the title, the description and the type, never the key', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const realFetch = globalThis.fetch
  const recordedCalls = []
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url, options })
    return {
      ok: true,
      json: async () => ({ workflow: 'incidents', file: 'workflows/model/incidents.yml', document: 'workflows/incidents.md', entry: { ...review, workflow: 'incidents' } }),
    }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, reset, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const viewNode = findAll(registered.main({}), 'WorkflowsView')[0]
    queue.push(...workflowPanelStates(review))
    let inner = renderTree(viewNode)
    recordedCalls.length = 0

    findAll(inner, 'button').find((node) => textOf(node) === 'New workflow').props.onClick()
    reset()
    queue.push(...workflowPanelStates(review, { creating: true }))
    inner = renderTree(viewNode)

    const formNode = findAll(inner, 'form')[0]
    assert.ok(formNode, 'the dialog is rendered')
    const fieldList = findAll(formNode, 'input')
    const description = findAll(formNode, 'textarea')[0]

    // Each keystroke goes through the form setter: the field is controlled,
    // not merely decorated.
    const beforeCall = setters.length
    fieldList[0].props.onChange({ target: { value: 'Incidents' } })
    description.props.onChange({ target: { value: 'The workspace incidents' } })
    findAll(formNode, 'select')[0].props.onChange({ target: { value: 'statuses' } })
    // Each keystroke sets the form then its errors: the form first.
    const emptyValue = { title: '', description: '', kind: 'step' }
    const updateList = setters.slice(beforeCall).filter((value) => typeof value === 'function')
    const formList = [0, 2, 4].map((index) => updateList[index](emptyValue))
    assert.equal(formList.length, 3, 'each field writes the form')
    assert.equal(formList[0].title, 'Incidents', 'the title enters the form')

    reset()
    queue.push(...workflowPanelStates(review, {
      creating: true,
      form: { title: 'Incidents', description: 'The workspace incidents', kind: 'statuses' },
    }))
    inner = renderTree(viewNode)
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const sendingState = recordedCalls.find((recordedCall) => recordedCall.options?.method === 'POST')
    assert.ok(sendingState, 'the creation leaves toward the route')
    assert.equal(sendingState.url, 'missions/api/workflows')
    assert.deepEqual(JSON.parse(sendingState.options.body), {
      title: 'Incidents',
      description: 'The workspace incidents',
      kind: 'statuses',
      local: false,
    }, 'the key and the document are derived from the title: they do not leave')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the creation refuses an empty title before any send', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const realFetch = globalThis.fetch
  const recordedCalls = []
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url, options })
    return { ok: true, json: async () => ({ workflows: [review], writers: ['session'], states: [] }) }
  }
  try {
    const session = memorySession({ 'missions.tab': 'workflows' })
    const { api, ctx, registered, queue, setters, reset } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
    api.apply(ctx)
    const viewNode = findAll(registered.main({}), 'WorkflowsView')[0]
    queue.push(...workflowPanelStates(review))
    let inner = renderTree(viewNode)
    recordedCalls.length = 0

    findAll(inner, 'button').find((node) => textOf(node) === 'New workflow').props.onClick()
    reset()
    queue.push(...workflowPanelStates(review, { creating: true }))
    inner = renderTree(viewNode)
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })

    assert.equal(setters.some((value) => value && typeof value === 'object' && value.title === 'The title is required.'), true, 'the error is set under the title')
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.options?.method === 'POST').length, 0, 'nothing leaves to the server')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the Information and Graph tabs share the panel', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const session = memorySession({ 'missions.tab': 'workflows' })
  const { api, ctx, registered, queue, reset } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const viewNode = findAll(registered.main({}), 'WorkflowsView')[0]

  queue.push(...workflowPanelStates(review))
  let inner = renderTree(viewNode)
  const tabNodes = findAll(inner, 'button').filter((node) => /wf-tab/.test(node.props.className ?? ''))
  assert.deepEqual(tabNodes.map((node) => textOf(node)), ['Information', 'Graph'])
  assert.equal(tabNodes[0].props['aria-selected'], 'true')
  assert.ok(findAll(inner, 'svg').some((node) => /wf-canvas/.test(node.props.className ?? '')), 'the canvas stays drawn: the panel is docked beside it')
  assert.equal(findAll(inner, 'input').some((node) => node.props.value === review.title), true, 'the title is edited in Information')
  assert.equal(findAll(inner, 'button').some((node) => textOf(node) === 'Add a step'), false, 'the gestures go in Graph, not in Information')

  reset()
  queue.push(...workflowPanelStates(review, { tab: 'graph' }))
  inner = renderTree(viewNode)
  assert.ok(findAll(inner, 'svg').some((node) => /wf-canvas/.test(node.props.className ?? '')), 'Graph keeps the canvas')
  assert.ok(findAll(inner, 'button').some((node) => textOf(node) === 'Add a step'), 'the gestures go in Graph')
})

test('the editor waits for the model instead of reading an absent draft', () => {
  // The MIS-102 regression: between the server answer (the entry is found)
  // and the effect that sets the draft, the render read `draft.entry` and threw —
  // React then unmounted the whole panel, tabs included.
  assert.match(SOURCE, /if \(!selected \|\| !draft\) \{/, 'the render keeps both waits')
  assert.match(SOURCE, /'Loading the path model…'/, 'the wait for the model is said')
  assert.ok(SOURCE.indexOf('if (!selected || !draft) {') < SOURCE.indexOf('draft.entry'), 'the draft is read only after the guard')
  assert.match(SOURCE, /const ends = endPoints\(draft\)/, 'the ends go through the helper that tolerates absence')
})

test('the block written by the host route, never toward the tracker', () => {
  // The panel has no token: the only write goes through the host route.
  assert.match(SOURCE, /missions\/api\/blocked/)
  assert.match(SOURCE, /blocked: next/)
  assert.match(SOURCE, /if \(next && !message\) return/)
})

test('the drawer blocks with a reason field and a button disarmed without a reason', () => {
  assert.match(SOURCE, /className: 'missions-blocked-input'/)
  // The button stays disarmed while the reason is empty: the route requires the
  // text, the panel does not let a mute block be sent.
  assert.match(SOURCE, /disabled: writingBlock \|\| !reason\.trim\(\)/)
  assert.match(rule('.missions-blocked'), /display: grid/)
  assert.match(rule('.missions-blocked-input'), /resize: vertical/)
  assert.match(rule('.missions-panel[data-skin="paper"] .missions-blocked'), /border: 1\.5px solid var\(--skin-ink\)/)
})

test('the drawer shows the reason for the block: author, age, text and link', () => {
  const createdAt = new Date(Date.now() - 30 * 60000).toISOString()
  const { tree } = mountDrawer({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: {
      state: 'found',
      author: 'slucienvauthier-so',
      body: 'Waiting for the data ticket.',
      createdAt,
      url: 'https://github.com/daedalforge/missions/issues/144#issuecomment-9',
    },
  })

  // The comment text keeps its line breaks.
  assert.match(SOURCE, /className: 'missions-blocked-reason-text'/)
  assert.match(rule('.missions-blocked-reason-text'), /white-space: pre-wrap/)

  const meta = findAll(tree, 'div').find((node) => node.props.className === 'missions-blocked-reason-meta')
  assert.ok(meta, 'the reason names its author and its age')
  assert.equal(textOf(meta), 'slucienvauthier-so · 30 min')

  const text = findAll(tree, 'p').find((node) => node.props.className === 'missions-blocked-reason-text')
  assert.equal(textOf(text), 'Waiting for the data ticket.')

  const link = findAll(tree, 'a').find((node) => node.props.className === 'missions-blocked-reason-link')
  assert.ok(link, 'the reason points to the ticket comment')
  assert.equal(link.props.href, 'https://github.com/daedalforge/missions/issues/144#issuecomment-9')
  assert.equal(link.props.target, '_blank')
  assert.equal(link.props.rel, 'noreferrer')
  assert.equal(textOf(link), 'View the comment')

  // The reason replaces the label hint alone.
  assert.ok(!textOf(tree).includes('its reason is in a comment'))
})

test('a reason without an author shows “Ticket comment”', () => {
  const { tree } = mountDrawer({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'found', author: null, body: 'Waiting.', createdAt: null, url: null },
  })

  const meta = findAll(tree, 'div').find((node) => node.props.className === 'missions-blocked-reason-meta')
  assert.equal(textOf(meta), 'Ticket comment')
  assert.equal(findAll(tree, 'a').filter((node) => node.props.className === 'missions-blocked-reason-link').length, 0)
})

test('an absent or unreadable reason is said, with no invented text', () => {
  const empty = mountDrawer({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'empty', author: null, body: '', createdAt: null, url: null },
  }).tree
  const note = findAll(empty, 'p').find((node) => node.props.className === 'missions-blocked-reason-note')
  assert.equal(textOf(note), 'No comment on the ticket: the reason is not written there.')
  assert.equal(textOf(empty).includes('View the comment'), false)

  const unavailable = mountDrawer({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'unavailable', author: null, body: '', createdAt: null, url: null },
  }).tree
  const note2 = findAll(unavailable, 'p').find((node) => node.props.className === 'missions-blocked-reason-note')
  assert.equal(textOf(note2), "Reason unreadable for now; a new attempt on the next refresh.")
})

test('a non-blocked mission keeps the form and the hint, without a reason', () => {
  const { tree } = mountDrawer()
  assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-blocked-reason').length, 0)
  assert.match(textOf(tree), /The `blocked` label and its reason go to the tracker/)

  // A blocked mission without a reason (old host answer) keeps the label
  // hint alone rather than an empty card.
  const legacy = mountDrawer({ ...MISSION, updatedAt: MISSION.updated, blocked: true }).tree
  assert.match(textOf(legacy), /The `blocked` label is set on the ticket; its reason is in a comment\./)
})

test('a mission held by a dependency names its blockers, without reading a comment', () => {
  // Given a mission held by a single dependency, without the label.
  const { tree } = mountDrawer({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: false,
    blockers: [{
      key: 'MIS-44',
      title: 'Data contract',
      state: 'in-progress',
      url: 'https://example.atlassian.net/browse/MIS-44',
    }],
  })

  // Then the drawer names the blocker, its readable state and its link.
  assert.match(textOf(tree), /Blocked by this mission/)
  const linkValue = findAll(tree, 'a').find((node) => node.props.className === 'missions-blocked-by-link')
  assert.ok(linkValue, 'the blocker is a link to its ticket')
  assert.equal(linkValue.props.href, 'https://example.atlassian.net/browse/MIS-44')
  assert.equal(linkValue.props.target, '_blank')
  assert.equal(linkValue.props.rel, 'noreferrer')
  assert.equal(textOf(linkValue), 'MIS-44')
  assert.match(textOf(tree), /in progress/)

  // Then no reason is read or promised: the copy does not speak of
  // comment for a block by dependency.
  assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-blocked-reason').length, 0)
  assert.equal(textOf(tree).includes('commentaire'), false)

  // Then the switch shows only the label: off.
  const switchValue = findAll(tree, 'button').find((node) => node.props.role === 'switch')
  assert.equal(switchValue.props['aria-checked'], 'false')
})

test('the label and the dependency of the drawer are read together', () => {
  // Given a mission that carries the label and is also held by a dependency.
  const { tree } = mountDrawer({
    ...MISSION,
    updatedAt: MISSION.updated,
    blocked: true,
    blockedByLabel: true,
    blockedReason: { state: 'found', author: null, body: 'Waiting.', createdAt: null, url: null },
    blockers: [{ key: 'MIS-44', title: 'Contract', state: 'ready', url: null }],
  })

  // Then both causes show, and the switch follows the label.
  assert.match(textOf(tree), /Blocked by this mission/)
  assert.ok(findAll(tree, 'p').some((node) => node.props.className === 'missions-blocked-reason-text'))
  const switchValue = findAll(tree, 'button').find((node) => node.props.role === 'switch')
  assert.equal(switchValue.props['aria-checked'], 'true')
})

test('the list places a blocked mission after its blocker, even pinned', () => {
  // Given a pinned and urgent mission held by a free mission, plus
  // a context mission.
  const itemList = [
    {
      ...MISSION,
      key: 'MIS-471',
      title: 'Pinned',
      pinned: true,
      priority: 'urgent',
      blocked: true,
      blockedByLabel: false,
      blockers: [{ key: 'MIS-472', title: 'Bloqueuse', state: 'ready', url: null }],
    },
    { ...MISSION, key: 'MIS-472', title: 'Bloqueuse', priority: 'low' },
  ]
  const { renderedTree } = mountTree({ missions: itemList })

  // When the flat list is rendered.
  const rowsList = findAll(renderedTree(), 'div')
    .filter((node) => node.props.className === 'missions-tree-row')
    .map((node) => textOf(node))
    .filter((text) => text.includes('MIS-47'))
    .map((text) => (text.includes('MIS-471') ? 'MIS-471' : 'MIS-472'))

  // Then the pin does not pass before the blocker: the rule wins.
  assert.deepEqual(rowsList, ['MIS-472', 'MIS-471'])
})

test('the blocked mission stays in the list, at its blocked place', () => {
  // Given a mission in review blocked by the label alone, the oldest
  // of the list, and a newer healthy mission in review.
  const itemList = [
    { ...MISSION, key: 'MIS-81', title: 'Blocked', state: 'in-review', priority: 'urgent', blocked: true, blockedByLabel: true, blockers: [], updatedAt: '2026-09-01T00:00:00Z' },
    { ...MISSION, key: 'MIS-82', title: 'Saine', state: 'in-review', priority: 'low', blocked: false, blockers: [], updatedAt: '2026-10-01T00:00:00Z' },
  ]
  const { renderedTree } = mountTree({ missions: itemList })
  const openedRows = []

  // When the flat list is rendered.
  const renderedView = renderedTree({}, { onSelect: (mission, from) => openedRows.push([mission.key, from]) })
  const rowsList = findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-tree-row')

  // Then the blocked one is rendered, in the blocked tier, after the healthy one:
  // the Missions tab keeps it, while the digest sets it aside and proves it on its
  // own side.
  const orderList = rowsList
    .map((node) => textOf(node))
    .filter((text) => text.includes('MIS-8'))
    .map((text) => (text.includes('MIS-81') ? 'MIS-81' : 'MIS-82'))
  assert.deepEqual(orderList, ['MIS-82', 'MIS-81'])

  // Then its row carries the block badge, and the healthy one none.
  const badges = (key) => {
    const rowNode = rowsList.find((node) => textOf(node).includes(key))
    return findAll(rowNode, 'span').filter((span) => span.props.className === 'missions-tree-blocked').map(textOf)
  }
  assert.deepEqual(badges('MIS-81'), ['blocked'])
  assert.deepEqual(badges('MIS-82'), [])

  // Then its row opens as before: the click raises the selection of the
  // blocked one to the parent, which opens the sheet — the gesture the list keeps.
  rowsList.find((node) => textOf(node).includes('MIS-81')).props.onClick()
  assert.deepEqual(openedRows, [['MIS-81', 'row']], "the list must raise the opening of the blocked one to the parent")
})

test('a written reason is set without waiting for the next read', () => {
  assert.match(SOURCE, /setBlockedReason\(blockedReasonAfterWrite\(/)
  assert.match(SOURCE, /setBlockedReason\(mission\.blockedReason \?\? null\)/)
})

test('a Jira block opens the card on the ticket, never on the API', async () => {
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

  // The real chain: the block returns its link, the helper sets it, the card shows it.
  const written = await setBlocked(project, 'EX-1', { blocked: true, message: 'Waiting for the contract.', fetchImpl })
  const blockedReason = blockedReasonAfterWrite({ next: true, message: 'Waiting for the contract.', comment: written.comment })
  const { tree } = mountDrawer({ ...MISSION, updatedAt: MISSION.updated, blocked: true, blockedReason })

  const link = findAll(tree, 'a').find((node) => node.props.className === 'missions-blocked-reason-link')
  assert.ok(link, 'the card must offer the link to the comment')
  assert.equal(link.props.href, 'https://example.atlassian.net/browse/EX-1?focusedCommentId=10101')
})

/** The drawer mounted on a chosen mission: the panel creates it, we render it alone. */
function mountDrawer(mission = { ...MISSION, updatedAt: MISSION.updated }, overrides = {}) {
  const view = { loading: false, missions: [mission], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const panelView = [EMPTY_BAR, view, 'missions', '', EMPTY_BAR.filters, mission]
  const { api, ctx, registered, setters, effects, queue, resetHooks } = load(undefined, [...panelView])
  api.apply(ctx)

  const childNodes = (node) => (node.children.length === 1 ? node.children[0] : node.children)

  const mountPanel = () => {
    const renderedView = registered.main({})
    const drawer = findAll(renderedView, 'MissionDrawer')[0]
    assert.ok(drawer, 'the panel mounts the drawer when a mission is chosen')
    const viewNode = findAll(renderedView, 'MissionsView')[0]
    assert.ok(viewNode, 'the panel mounts the Missions view when a mission is chosen')
    const panelViewOut = viewNode.fn({ ...viewNode.props, children: childNodes(viewNode) })
    const workbench = findAll(panelViewOut, 'Workbench')[0]
    assert.ok(workbench, 'the Missions view mounts its workbench')
    const wbOut = workbench.fn({ ...workbench.props, children: childNodes(workbench) })
    return { wbOut, drawer }
  }

  const firstPanel = mountPanel()
  // `firstPanel.drawer` keeps the panel wiring; `tree` replays the gestures on
  // the drawer with the test replacements (services, spied callbacks).
  const tree = renderTree({ ...firstPanel.drawer, props: { ...firstPanel.drawer.props, ...overrides } })
  const workbench = renderTree(firstPanel.wbOut)

  // The same drawer, one turn later: the click setters feed the states.
  // One turn later, and possibly another panel answer: the
  // refreshed list can return the mission with `pinned` inverted.
  const rerender = (nextMission = mission) => {
    resetHooks()
    queue.length = 0
    queue.push(EMPTY_BAR, { ...view, missions: [nextMission] }, 'missions', '', EMPTY_BAR.filters, nextMission)
    const nextItem = mountPanel()
    return renderTree({ ...nextItem.drawer, props: { ...nextItem.drawer.props, ...overrides } })
  }
  return { tree, drawer: firstPanel.drawer, workbench, setters, effects, rerender }
}

test('the sheet reads the board and chooses the repository, two distinct fields', async () => {
  // Given a mission declared on backend, carried by the SOC board, with all
  // the machine's repositories to offer.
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
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null })
    return { ok: true, status: 200, json: async () => ({ key: MISSION.key, folder: 'MIS-42', project: 'connect' }) }
  }
  try {
    const saved = []
    const { tree } = mountDrawer(mission, { onProjectSaved: (data) => saved.push(data) })

    // Then the board is read, never offered for choice.
    assert.match(textOf(tree), /SOC board/)
    assert.equal(
      findAll(tree, 'select').some((node) => node.props['aria-label'] === 'Project'),
      false,
      'the board is not chosen in the sheet',
    )

    // Then the repository is chosen among all, absence included.
    const select = findAll(tree, 'select').find((node) => node.props['aria-label'] === 'Repository')
    assert.ok(select, 'the drawer must render a repository select')
    assert.equal(select.props.value, 'backend')
    assert.deepEqual(
      select.children.filter((child) => child.type === 'option').map((child) => child.props.value),
      ['', 'clienthub', 'backend', 'connect'],
    )

    // When we save connect.
    await select.props.onChange({ target: { value: 'connect' } })

    // Then a single POST carries the repository, and nothing of the branch declaration.
    assert.deepEqual(writes(calls), [
      { url: 'missions/api/branches', method: 'POST', body: { key: MISSION.key, folder: 'MIS-42', project: 'connect' } },
    ])
    assert.deepEqual(saved, [{ key: MISSION.key, project: 'connect' }])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the drawer renders priority as a native select, no longer as a dead row', () => {
  const { tree } = mountDrawer()

  const select = findAll(tree, 'select')[0]
  assert.ok(select, 'the drawer must render a priority select')
  assert.equal(select.props.className, 'missions-priority-select')
  assert.equal(select.props['aria-label'], 'Priority')
  assert.equal(select.props.disabled, false)
  assert.equal(select.props.value, 'high')

  // The four workflow words, in their order, with the current value
  // selected once only.
  const options = select.children.filter((child) => child.type === 'option')
  assert.deepEqual(options.map((option) => option.props.value), ['urgent', 'high', 'normal', 'low'])
  assert.deepEqual(options.map((option) => option.props.selected), [false, true, false, false])
  assert.deepEqual(options.map((option) => textOf(option)), ['Urgent', 'High', 'Normal', 'Low'])

  // The old read-only row must not survive beside the select.
  assert.doesNotMatch(SOURCE, /h\(DrawerRow, \{ label: 'Priority'/)
  assert.match(SOURCE, /const PRIORITY_URL = 'missions\/api\/priority'/)
  assert.match(SOURCE, /onPrioritySaved: applyPriority/)

  // The select CSS is present, focus and disabled state included.
  assert.match(rule('.missions-priority-select'), /max-width: 100%/)
  assert.match(SOURCE, /\.missions-priority-select:focus \{/)
  assert.match(SOURCE, /\.missions-priority-select:disabled \{/)
  assert.match(SOURCE, /\.missions-priority-note--error \{/)
  // Both themes: the manga ink border, like the block block.
  assert.match(rule('.missions-panel[data-skin="paper"] .missions-priority-select'), /border: 1\.5px solid var\(--skin-ink\)/)
  // The message is rendered in the drawer, as an alert when the tracker refuses.
  assert.match(SOURCE, /role: priorityNote\.error \? 'alert' : 'status'/)
})

test('without priority, the select offers an empty non-selectable option', () => {
  const { tree } = mountDrawer({ ...MISSION, priority: null, updatedAt: MISSION.updated })

  const select = findAll(tree, 'select')[0]
  assert.equal(select.props.value, '')
  const options = select.children.filter((child) => child.type === 'option')
  assert.equal(options.length, 5)
  assert.deepEqual(options[0].props, { value: '', disabled: true, selected: true })
  assert.equal(textOf(options[0]), 'No priority')
  assert.deepEqual(options.slice(1).map((option) => option.props.value), ['urgent', 'high', 'normal', 'low'])

  // The gap is recognized without the tracker: we do not pretend it is “low”.
  assert.match(SOURCE, /No priority/)
})

test('choosing a priority writes the canonical word and patches only this field', async () => {
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', priority: 'urgent', value: 'priority:urgent', project: 'missions' }) }
  }

  const { tree, drawer, setters } = mountDrawer(undefined, { onPrioritySaved: (data) => saved.push(data) })
  const select = findAll(tree, 'select')[0]

  await select.props.onChange({ target: { value: 'urgent' } })

  assert.deepEqual(writes(calls), [
    { url: 'missions/api/priority', method: 'POST', body: { key: 'MIS-42', priority: 'urgent' } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', priority: 'urgent' }])
  // The local value only moves after the tracker's accord.
  assert.ok(setters.includes('urgent'))
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /Priority saved/)

  // Choosing the value already shown writes nothing.
  await select.props.onChange({ target: { value: 'high' } })
  assert.equal(writes(calls).length, 1)

  // The panel update touches only `priority`: the declaration
  // (folder, branch, base) stays intact — the latent bug of `onSaved`.
  const previous = { ...MISSION, updatedAt: MISSION.updated, folder: '/w/missions/MIS-42', branch: 'fix/mis-42', base: 'main', blocked: false }
  const previousView = { loading: false, missions: [previous], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  drawer.props.onPrioritySaved({ key: 'MIS-42', priority: 'urgent' })
  const setView = setters.at(-2)
  const setSelected = setters.at(-1)
  const nextView = setView(previousView)
  assert.deepEqual(nextView.missions[0], { ...previous, priority: 'urgent' })
  // The declaration and the block do not move: only `priority` is patched.
  assert.deepEqual(
    [nextView.missions[0].folder, nextView.missions[0].branch, nextView.missions[0].base, nextView.missions[0].blocked],
    ['/w/missions/MIS-42', 'fix/mis-42', 'main', false],
  )
  const nextSelected = setSelected(previous)
  assert.deepEqual(nextSelected, { ...previous, priority: 'urgent' })
})

test('a tracker refusal keeps the old priority and says so', async () => {
  const saved = []
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    json: async () => ({ error: 'tracker refused' }),
  })

  const { tree, setters } = mountDrawer(undefined, { onPrioritySaved: (data) => saved.push(data) })
  const select = findAll(tree, 'select')[0]

  await select.props.onChange({ target: { value: 'urgent' } })

  // No setter received the new priority: the display stays the old one.
  assert.ok(!setters.includes('urgent'))
  assert.deepEqual(saved, [])
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /Priority failed: tracker refused/)
})

test('the drawer renders points as a native select on the panel scale', () => {
  const { tree } = mountDrawer({ ...MISSION, points: 3, updatedAt: MISSION.updated })

  // Priority stays the first select: the estimate comes right after it.
  const select = findAll(tree, 'select')[1]
  assert.ok(select, 'the drawer must render a points select')
  assert.equal(select.props.className, 'missions-points-select')
  assert.equal(select.props['aria-label'], 'Points')
  assert.equal(select.props.disabled, false)
  assert.equal(select.props.value, '3')

  // The seven sizes of the scale, in order, the current value once only.
  const options = select.children.filter((child) => child.type === 'option')
  assert.deepEqual(options.map((option) => option.props.value), ['0.5', '1', '2', '3', '5', '8', '13'])
  assert.deepEqual(options.map((option) => option.props.selected), [false, false, false, true, false, false, false])
  assert.deepEqual(options.map((option) => textOf(option)), ['0.5 pt', '1 pt', '2 pts', '3 pts', '5 pts', '8 pts', '13 pts'])

  // The old read-only row must not survive beside the select.
  assert.doesNotMatch(SOURCE, /label: 'Points', value: mission\.points/)
  assert.match(SOURCE, /const POINTS_URL = 'missions\/api\/points'/)
  assert.match(SOURCE, /onPointsSaved: applyPoints/)

  // The select CSS is present, focus, disabled state and message included.
  assert.match(rule('.missions-points-select'), /max-width: 100%/)
  assert.match(SOURCE, /\.missions-points-select:focus \{/)
  assert.match(SOURCE, /\.missions-points-select:disabled \{/)
  assert.match(SOURCE, /\.missions-points-note--error \{/)
  // Both themes: the manga ink border, like priority.
  assert.match(rule('.missions-panel[data-skin="paper"] .missions-points-select'), /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(SOURCE, /role: pointsNote\.error \? 'alert' : 'status'/)
})

test('without an estimate, the select offers an empty non-selectable option', () => {
  // Given the witness mission, whose tracker carries no size.
  const { tree } = mountDrawer()

  // When the drawer renders its points.
  const select = findAll(tree, 'select')[1]

  // Then the absence is written, without passing for a size.
  assert.equal(select.props.value, '')
  const options = select.children.filter((child) => child.type === 'option')
  assert.equal(options.length, 8)
  assert.deepEqual(options[0].props, { value: '', disabled: true, selected: true })
  assert.equal(textOf(options[0]), 'No points')
  assert.deepEqual(options.slice(1).map((option) => option.props.value), ['0.5', '1', '2', '3', '5', '8', '13'])
})

test('an estimate outside the scale stays offered at the end of the list, selected', () => {
  // Given a tracker that still carries `sp:4`, a size the scale has left.
  const { tree } = mountDrawer({ ...MISSION, points: 4, updatedAt: MISSION.updated })

  // When the drawer renders its points.
  const select = findAll(tree, 'select')[1]

  // Then the current value is kept at the end of the scale, not erased.
  assert.equal(select.props.value, '4')
  const options = select.children.filter((child) => child.type === 'option')
  assert.deepEqual(options.map((option) => option.props.value), ['0.5', '1', '2', '3', '5', '8', '13', '4'])
  assert.deepEqual(options.map((option) => option.props.selected), [false, false, false, false, false, false, false, true])
  assert.equal(textOf(options.at(-1)), '4 pts')
})

test('choosing a size writes the number and patches only this field', async () => {
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', value: 'sp:5', points: 5, project: 'missions' }) }
  }

  const { tree, drawer, setters } = mountDrawer(
    { ...MISSION, points: 3, updatedAt: MISSION.updated },
    { onPointsSaved: (data) => saved.push(data) },
  )
  const select = findAll(tree, 'select')[1]

  // When the drawer chooses another size.
  await select.props.onChange({ target: { value: '5' } })

  // Then a single POST, as a number, and the row moves after the tracker's accord.
  assert.deepEqual(writes(calls), [
    { url: 'missions/api/points', method: 'POST', body: { key: 'MIS-42', points: 5 } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', points: 5 }])
  assert.ok(setters.includes(5))
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /Points saved/)

  // Choosing the size already shown writes nothing.
  await select.props.onChange({ target: { value: '3' } })
  assert.equal(writes(calls).length, 1)

  // The panel update touches only `points`: the declaration
  // (folder, branch, base) and the block stay intact.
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

test('a tracker refusal keeps the old size and says so', async () => {
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    json: async () => ({ error: 'tracker refused' }),
  })

  const { tree, setters } = mountDrawer({ ...MISSION, points: 3, updatedAt: MISSION.updated })
  const select = findAll(tree, 'select')[1]

  await select.props.onChange({ target: { value: '5' } })

  // No setter received the new size: the display stays the old one.
  assert.ok(!setters.includes(5))
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /Points failed: tracker refused/)
})

test('the drawer pin writes pins.yml and patches only this flag', async () => {
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', pinned: true }) }
  }

  const { tree, drawer, setters } = mountDrawer(undefined, { onPinSaved: (data) => saved.push(data) })
  const renderedButton = findAll(tree, 'button').find((node) => node.props['aria-label'] === 'Pin')
  assert.ok(renderedButton, 'the drawer offers the pin in every mission')
  assert.equal(renderedButton.props['aria-pressed'], 'false')
  assert.match(renderedButton.props.className, /\bmissions-action--pin\b/)
  assert.doesNotMatch(renderedButton.props.className, /missions-action--pinned/, 'at rest, the button does not carry the state class')

  // The test check opens the row in progress; the pin follows it and keeps its
  // place before More and the primary, which stays the last.
  const actions = findAll(tree, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.deepEqual(
    rowGestures(actions).map(gestureName).slice(0, 2),
    ['Check the tests', 'Pin'],
  )

  await renderedButton.props.onClick()

  assert.deepEqual(writes(calls), [
    { url: 'missions/api/pin', method: 'POST', body: { key: 'MIS-42', pinned: true } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', pinned: true }])
  assert.ok(setters.includes(true), 'the button switches to pinned')
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /pinned at the top/)

  // The panel touches only `pinned`: the declaration and the block stay.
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

  // The gesture is counted, and its id is declared to the registry.
  assert.match(SOURCE, /track\('mission\.pin', next \? 'pin' : 'unpin'\)/)
  assert.ok(USAGE_ELEMENTS.some((element) => element.id === 'mission.pin'))
})

test('a pin refusal leaves the pin in place and says so', async () => {
  const saved = []
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    json: async () => ({ error: 'pins.yml is broken' }),
  })

  const { tree, setters } = mountDrawer({ ...MISSION, pinned: true, updatedAt: MISSION.updated }, { onPinSaved: (data) => saved.push(data) })
  const renderedButton = findAll(tree, 'button').find((node) => node.props['aria-label'] === 'Unpin')
  assert.ok(renderedButton, 'a pinned mission shows the inverse gesture')
  assert.equal(renderedButton.props['aria-pressed'], 'true')
  assert.match(renderedButton.props.className, /\bmissions-action--pinned\b/, 'the pinned frame is carried by the button')

  await renderedButton.props.onClick()

  assert.deepEqual(saved, [], 'the panel receives nothing: the pin stays set')
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, true)
  assert.match(note.text, /Pin failed: pins\.yml is broken/)
})

test('a second click on the pin removes the key and returns the row to its rank', async () => {
  // Given an already pinned mission, the drawer mounted on it.
  const saved = []
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ key: 'MIS-42', pinned: false }) }
  }

  const { tree, drawer, setters } = mountDrawer(
    { ...MISSION, pinned: true, updatedAt: MISSION.updated },
    { onPinSaved: (data) => saved.push(data) },
  )
  const renderedButton = findAll(tree, 'button').find((node) => node.props['aria-label'] === 'Unpin')
  assert.ok(renderedButton, 'a pinned mission shows the inverse gesture')
  assert.equal(renderedButton.props['aria-pressed'], 'true')
  assert.match(renderedButton.props.className, /\bmissions-action--pinned\b/, 'the pinned frame is carried by the button')

  // When the already set pin is clicked.
  await renderedButton.props.onClick()

  // Then the route receives the lowered flag, never set again.
  assert.deepEqual(writes(calls), [
    { url: 'missions/api/pin', method: 'POST', body: { key: 'MIS-42', pinned: false } },
  ])
  assert.deepEqual(saved, [{ key: 'MIS-42', pinned: false }])
  const note = setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
  assert.equal(note.error, false)
  assert.match(note.text, /Mission unpinned\./)

  // Then the panel lowers `pinned` in the list, the Done view and the drawer.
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
  // The rest of the row does not move: only the pin falls.
  assert.deepEqual(
    [nextView.missions[0].folder, nextView.missions[0].branch, nextView.missions[0].base, nextView.missions[0].blocked],
    ['/w/missions/MIS-42', 'fix/mis-42', 'main', false],
  )
  assert.deepEqual(setSelected(previous), { ...previous, pinned: false })
})

test('the pin leans at rest and plants itself once pinned', () => {
  const drawingNode = (mission) => {
    const { tree } = mountDrawer(mission)
    const renderedButton = findAll(tree, 'button').find((node) => /^(Pin|Unpin)$/.test(node.props['aria-label']))
    assert.ok(renderedButton, 'the pin button is mounted')
    const svg = findAll(renderedButton, 'svg').find((node) => node.props.className === 'missions-icon missions-icon-pin')
    assert.ok(svg, 'the button carries the pin’s named drawing')
    return svg
  }

  // Given a mission at rest, then the same one pinned.
  const repos = drawingNode({ ...MISSION, updatedAt: MISSION.updated })
  const pinnedRow = drawingNode({ ...MISSION, pinned: true, updatedAt: MISSION.updated })

  // Then at rest, the pin waits lying on its stroke, with no filled head.
  const incline = findAll(repos, 'g').find((node) => node.props.transform === 'rotate(-32 8 8)')
  assert.ok(incline, 'the resting drawing is rotated -32° around (8, 8)')
  const strokeList = findAll(incline, 'path')
  assert.equal(strokeList.length, 4, 'four strokes: bar, stem, head, tip')
  assert.ok(strokeList.every((path) => path.props.fill === undefined), 'no filled head at rest')
  assert.ok(!strokeList.some((path) => path.props.d === 'M5.2 13.6h5.6'), 'no ground stroke at rest')

  // Then pinned, the pin stands up, head filled, tip planted.
  assert.deepEqual(findAll(pinnedRow, 'g'), [], 'the pinned drawing is not rotated')
  const headLine = findAll(pinnedRow, 'path').find((path) => path.props.d === 'M4.9 5.6h6.2l-1 3.2H5.9L4.9 5.6Z')
  assert.equal(headLine.props.fill, 'currentColor', 'the head takes the button’s ink')
  assert.ok(findAll(pinnedRow, 'path').some((path) => path.props.d === 'M5.2 13.6h5.6'), 'the ground stroke says the tip is planted')
  assert.equal(pinnedRow.props.width, 15)
  assert.equal(pinnedRow.props.height, 15)
  assert.equal(pinnedRow.props.strokeWidth, 1.6)
})

test('the pin frame doubles in ink in the Default theme', () => {
  // Given the rules of the pinned button, its hover, the resting button and
  // the inner rule.
  const frameValue = rule('.missions-action--pinned')
  const hoverState = rule('.missions-action--pinned:hover')
  const repos = rule('.missions-action')
  const filet = rule('.missions-action--pinned::before')

  // Then the outer frame takes the text ink, on the panel background:
  // no flat fill, it is the drawing that carries the state. V1 draws a frame of
  // 1.5 px (the resting pin reserves the same width, transparent; the other
  // buttons stay at 1 px), set explicitly and not by recoloring.
  assert.match(frameValue, /border: 1\.5px solid var\(--dsw-alias-label-primary, #1f1f1f\)/)
  assert.doesNotMatch(frameValue, /border-color:/)
  assert.match(frameValue, /background: transparent/)
  assert.match(frameValue, /color: var\(--dsw-alias-label-primary, #1f1f1f\)/)
  assert.match(frameValue, /box-shadow: none/)

  // Then an inner rule at 4 px doubles the frame in the same ink.
  assert.match(filet, /inset: 4px/)
  assert.match(filet, /border: 1\.5px solid currentColor/)
  assert.match(filet, /border-radius: 4px/)

  // Then the hover neither washes out the background nor the ink: the frame stays open.
  assert.match(hoverState, /background: transparent/)
  assert.match(hoverState, /color: var\(--dsw-alias-label-primary, #1f1f1f\)/)
  assert.doesNotMatch(hoverState, /interactive-bg-hover/)

  // Then at rest, the button stays transparent: nothing announces a state, and
  // the pin has no frame — the border stays in place, transparent, for
  // so the row keeps its metrics.
  assert.match(repos, /background: transparent/)
  assert.match(repos, /border: 1px solid var\(--dsw-alias-border-l2/)
  // Then the resting pin reserves exactly the width of the planted frame:
  // 1.5 px transparent, so the inner box does not move on click.
  assert.match(rule('.missions-action--pin:not(.missions-action--pinned)'), /border: 1\.5px solid transparent/)
})

test('the Naruto skin doubles the pin in ink, on the paper', () => {
  // Given the button rule in the skin, then the pin rule.
  const renderedButton = SOURCE.indexOf('\n.missions-panel[data-skin="paper"] .missions-action {')
  const pin = SOURCE.indexOf('\n.missions-panel[data-skin="paper"] .missions-action--pinned {')
  assert.ok(renderedButton >= 0 && pin > renderedButton, 'the pin rule is set after the button rule')

  const specificityValue = (selector) => (selector.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length
  const bodyValue = '.missions-panel[data-skin="paper"] .missions-action--pinned'

  // Then the pin frame takes the ink, the skin paper and its shadow;
  // the inner rule follows the `currentColor` ink.
  const skinRuleValue = skinRule(bodyValue)
  assert.match(skinRuleValue, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(skinRuleValue, /background: var\(--skin-page-2\)/)
  assert.match(skinRuleValue, /color: var\(--skin-ink\)/)
  assert.match(skinRuleValue, /box-shadow: 2px 2px 0 var\(--skin-shadow\)/)

  // Then its hover stays on the paper, in ink, and its specificity passes
  // before the button.
  assert.match(skinRule(`${bodyValue}:hover`), /background: var\(--skin-page-2\)/)
  assert.match(skinRule(`${bodyValue}:hover`), /color: var\(--skin-ink\)/)
  assert.ok(specificityValue(bodyValue) >= 3, 'the pin weighs at least (0, 3, 0)')
  assert.ok(specificityValue(`${bodyValue}:hover`) >= 4, 'the hover weighs at least (0, 4, 0)')
})

test('the pinned pin keeps its contrast in both skins', () => {
  // Given the ink of the pinned button in the Default theme: the frame is
  // transparent, the icon takes the theme ink on the panel background. The
  // dark theme is provided by the host: the semantic pair follows its tokens.
  const frameValue = rule('.missions-action--pinned')
  const inkValue = /color: var\([^,]+, (#[0-9a-f]{6})\)/.exec(frameValue)[1]

  // Then the rule relies on the host ink, not on a fixed color nor
  // on the solid background color it replaces.
  assert.match(frameValue, /color: var\(--dsw-alias-label-primary,/)
  assert.match(frameValue, /background: transparent/)
  assert.doesNotMatch(frameValue, /label-primary-foreground/)

  // Then the light fallback of the Default theme stays readable on the light panel.
  const defaultSkin = contrastValue(inkValue, '#ffffff')
  assert.ok(defaultSkin >= 4.5, `Default : ${defaultSkin.toFixed(2)}:1`)

  // Then the host's dark mode holds the same threshold: the rule follows the token
  // `--dsw-alias-label-primary`, which is #f9fafb on the dark background #151517.
  const defaultSombre = contrastValue('#f9fafb', '#151517')
  assert.ok(defaultSombre >= 4.5, `Default darkValue : ${defaultSombre.toFixed(2)}:1`)

  // Then the skin holds the ink on its paper, light as dark.
  const claire = paletteOf(MANGA_LIGHT)
  const darkValue = new Map([...claire, ...paletteOf(MANGA_DARK)])
  for (const [nameValue, tokens] of [['Naruto light', claire], ['Naruto dark', darkValue]]) {
    const ratio = contrastValue(tokens.get('ink'), tokens.get('page-2'))
    assert.ok(ratio >= 4.5, `${nameValue} : ${ratio.toFixed(2)}:1`)
  }
})

test('the pin stamp plays once and the sway stays in the drawing', () => {
  // Given the animations and their rules.
  const stampValue = rule('.missions-pin-icon--stamped')
  const fallValue = rule('.missions-pin-icon--stamped .missions-icon-pin')
  const va = rule('.missions-action--pinned .missions-icon-pin')
  const ringValue = rule('.missions-pin-icon--stamped::before')
  const pulsation = rule('.missions-action--pinned .missions-pin-icon::after')

  // Then the stamp lasts 340 ms and does not loop.
  assert.match(stampValue, /animation: missions-pin-stamp 340ms/)
  assert.doesNotMatch(stampValue, /infinite/)

  // Then the envelope drops to .88 then rises to 1.07 before stabilizing.
  const stamp = keyframes('missions-pin-stamp')
  assert.match(stamp, /0% \{ transform: scale\(1\); \}/)
  assert.match(stamp, /28% \{ transform: scale\(\.88\); \}/)
  assert.match(stamp, /62% \{ transform: scale\(1\.07\); \}/)
  assert.match(stamp, /100% \{ transform: scale\(1\); \}/)

  // Then the pin falls 3 px while turning from -9° to 0.
  assert.match(fallValue, /animation: missions-pin-drop 340ms/)
  const drop = keyframes('missions-pin-drop')
  assert.match(drop, /0% \{ transform: translateY\(-3px\) rotate\(-9deg\); \}/)
  assert.match(drop, /100% \{ transform: translateY\(0\) rotate\(0deg\); \}/)

  // Then the click ring opens from .94 to 1.32 while fading out.
  assert.match(ringValue, /animation: missions-pin-ring 340ms/)
  assert.match(ringValue, /inset: -9\.5px/)
  const ring = keyframes('missions-pin-ring')
  assert.match(ring, /0% \{ opacity: \.4; transform: scale\(\.94\); \}/)
  assert.match(ring, /100% \{ opacity: 0; transform: scale\(1\.32\); \}/)

  // Then the pinned drawing sways ±4° every 3.6 s, endlessly.
  assert.match(va, /animation: missions-pin-sway 3\.6s ease-in-out infinite/)
  const sway = keyframes('missions-pin-sway')
  assert.match(sway, /0%, 100% \{ transform: rotate\(-4deg\); \}/)
  assert.match(sway, /50% \{ transform: rotate\(4deg\); \}/)

  // Then a discreet pulse passes at the end of the cycle, at 32% opacity; its
  // base opacity is zero, otherwise cutting it leaves a static ring.
  assert.match(pulsation, /animation: missions-pin-ping 3\.6s ease-out infinite/)
  assert.match(pulsation, /border-radius: 9px; opacity: 0; pointer-events: none;/)
  const ping = keyframes('missions-pin-ping')
  assert.match(ping, /0%, 66% \{ opacity: 0; transform: scale\(\.96\); \}/)
  assert.match(ping, /70% \{ opacity: \.32; \}/)
  assert.match(ping, /100% \{ opacity: 0; transform: scale\(1\.34\); \}/)

  // Then the fall and the sway compose on the pinned+stamped svg:
  // the fall goes first, the sway takes over at 340 ms. Without
  // that rule, the sway (declared further on) would cancel the fall.
  const composition = rule('.missions-action--pinned .missions-pin-icon--stamped .missions-icon-pin')
  assert.match(composition, /missions-pin-drop 340ms/)
  assert.match(composition, /missions-pin-sway 3\.6s ease-in-out 340ms infinite/)
  const specificityValue = (selector) => (selector.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length
  assert.ok(specificityValue('.missions-action--pinned .missions-pin-icon--stamped .missions-icon-pin') > specificityValue('.missions-action--pinned .missions-icon-pin'))

  // Then reduced motion cuts the five animations, without removing the drawing
  // or leaving a static ring (the pulse base opacity is zero).
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{\n  \.missions-pin-icon--stamped \{ animation: none; \}\n  \.missions-pin-icon--stamped \.missions-icon-pin \{ animation: none; \}\n  \.missions-pin-icon--stamped::before \{ animation: none; \}\n\}/)
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{\n  \.missions-action--pinned \.missions-icon-pin \{ animation: none; \}\n  \.missions-action--pinned \.missions-pin-icon--stamped \.missions-icon-pin \{ animation: none; \}\n  \.missions-action--pinned \.missions-pin-icon::after \{ animation: none; \}\n\}/)
})

test('the pin drawing replays its stamp on every toggle, never on opening', async () => {
  const wrapper = (tree) => findAll(tree, 'span').find((node) => String(node.props.className ?? '').includes('missions-pin-icon'))
  const renderedButton = (tree, nameValue) => findAll(tree, 'button').find((node) => node.props['aria-label'] === nameValue)
  const fetchBefore = globalThis.fetch
  const replyAction = (pinned) => {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ key: 'MIS-42', pinned }) })
  }
  const pinnedMissionValue = { ...MISSION, pinned: true, updatedAt: MISSION.updated }

  // Given the drawer of a mission at rest, opened for the first time. The
  // panel does not replay the update here: it is the drawing being judged.
  const firstPanel = mountDrawer(undefined, { onPinSaved: () => {} })
  const beforeCall = wrapper(firstPanel.tree)
  assert.ok(beforeCall, 'the drawing is wrapped: it is the wrapper that carries the stamp')
  assert.equal(beforeCall.props.className, 'missions-pin-icon')
  assert.equal(beforeCall.props.key, 'pin-down-0', 'the resting drawing has its key')

  // Then an already pinned mission opens without a stamp.
  const alreadyValue = wrapper(mountDrawer({ ...MISSION, pinned: true, updatedAt: MISSION.updated }).tree)
  assert.equal(alreadyValue.props.className, 'missions-pin-icon', 'opening the drawer does not play the gesture')
  assert.equal(alreadyValue.props.key, 'pin-up-0')

  // When the first write succeeds.
  replyAction(true)
  await renderedButton(firstPanel.tree, 'Pin').props.onClick()
  const pinnedRow = wrapper(firstPanel.rerender())

  // Then the drawing is remounted under another key and stamped.
  assert.equal(pinnedRow.props.key, 'pin-up-1')
  assert.equal(pinnedRow.props.className, 'missions-pin-icon missions-pin-icon--stamped')

  // When the refreshed list returns the pinned mission, the drawer effect
  // clears the success note: the drawing must not be remounted for that,
  // otherwise the animation would be cut after one frame.
  const itemList = firstPanel.rerender(pinnedMissionValue)
  const recalage = firstPanel.effects.filter((entry) => /setPinNote\(null\)/.test(String(entry.fn))).at(-1)
  assert.ok(recalage, 'the effect that realigns the pin on the list exists')
  recalage.fn()
  const rerenderedValue = firstPanel.rerender(pinnedMissionValue)
  assert.equal(wrapper(rerenderedValue).props.key, wrapper(itemList).props.key, 'the cleared note does not remount the drawing')
  assert.equal(wrapper(rerenderedValue).props.className, 'missions-pin-icon missions-pin-icon--stamped')

  // When the second write succeeds, the stamp replays in the other direction.
  replyAction(false)
  await renderedButton(rerenderedValue, 'Unpin').props.onClick()
  const repose = wrapper(firstPanel.rerender())
  assert.equal(repose.props.key, 'pin-down-2')
  assert.equal(repose.props.className, 'missions-pin-icon missions-pin-icon--stamped')

  // Then a refusal does not remount the drawing: the pin did not move.
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({ error: 'pins.yml is broken' }) })
  const refusalState = firstPanel.rerender()
  const beforeRefusal = wrapper(refusalState)
  await renderedButton(refusalState, 'Pin').props.onClick()
  assert.equal(wrapper(firstPanel.rerender()).props.key, beforeRefusal.props.key)
  globalThis.fetch = fetchBefore
})

/* Repositories: the tab, its rows, its drawer. */

/**
 * The usage record leaves on every gesture, and is not a business write:
 * the tests that count writes leave it aside.
 */
const USAGE_ROUTE = 'missions/api/usage'
const writes = (calls) => calls.filter((call) => call.url !== USAGE_ROUTE)

const HOUR = 3600 * 1000
const REPO_NOW = Date.now()

/** A scan as the route returns it: three repositories, one worktree, one empty. */
const REPO_SCAN = {
  root: '/Users/me/projects',
  count: 3,
  durationMs: 1904,
  errors: [],
  repositories: [
    {
      name: 'zeta', path: '/Users/me/projects/zeta', kind: 'clone', branch: 'main',
      upstream: 'origin/main', ahead: 0, behind: 0, dirty: 0, lastCommit: null, error: null, main: null,
    },
    {
      name: 'missions', path: '/Users/me/projects/missions', kind: 'clone', branch: 'feat/mis-116',
      upstream: 'origin/feat/mis-116', ahead: 0, behind: 0, dirty: 2,
      lastCommit: { sha: 'a1b2c3d', date: REPO_NOW - 20 * 1000, subject: 'MIS-116: add the tab' }, error: null, main: null,
    },
    {
      name: 'missions-gh20', path: '/Users/me/projects/missions-gh20', kind: 'worktree', branch: 'gh-20-hover',
      upstream: null, ahead: 0, behind: 0, dirty: 1,
      lastCommit: { sha: 'd4e5f6a', date: REPO_NOW - 3 * HOUR, subject: 'gh-20: the hover' }, error: null,
      main: { name: 'missions', path: '/Users/me/projects/missions' },
    },
  ],
}

/**
 * The panel states, in hook order — including those specific to
 * the Done tab, the badge count, the scan revision and the gesture
 * lock — then the one the view (or the drawer mounted alone) consumes on
 * mount: `useState` takes them in this order. The badge count is unknown
 * (`null`) until a test has read it.
 */
function repositoriesStates(view, repository = null, count = null, busy = false) {
  return [
    EMPTY_BAR,
    openView(DASH_MISSIONS),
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
    // The fourteenth state is the Settings section, restored with the tab.
    'usage',
    // The tree checklist index, read on opening the Missions tab.
    null,
    // The creation drawer, closed at rest: the repositories view comes after.
    false,
    // The tooltip layer, off at rest, then the state that the drawer or the
    // view consumes on mount: the drawer is mounted before the view.
    null,
    // The Tasks badge, with no number before its first answer: the repositories
    // view comes after.
    null,
    // The scan revision and the lock of a gesture, shared by the view and the
    // drawer: two panel states, then the view consumes them.
    0, busy,
    view,
  ]
}

/** The state the view reaches when the scan answered: the payload, not the wrapper. */
function scanReady(data) {
  return { loading: false, data, error: null }
}

/** The session that opened the worktrees: the key the switch writes. */
const WORKTREES_SHOWN = { 'missions.repositories.worktrees': '1' }

/** The panel mounted on the Repositories tab, and the resolved view. */
function showRepositories(view, repository = null, session = memorySession(), storage = undefined) {
  const states = repositoriesStates(view, repository)
  const { api, ctx, registered, effects, setters, queue, resetHooks } = load(storage, [...states], session)
  api.apply(ctx)
  let tree = null
  const mountPanel = () => {
    tree = registered.main({})
    const node = findAll(tree, 'RepositoriesView')[0]
    assert.ok(node, 'the Repositories tab carries its view')
    return node
  }
  const node = mountPanel()
  const inner = renderTree(node)
  // The same tab, one turn later: the click setters feed the
  // states, and the session keeps what the view wrote there.
  const rerender = () => {
    resetHooks()
    queue.length = 0
    queue.push(...states)
    return renderTree(mountPanel())
  }
  return { tree, node, inner, effects, setters, session, rerender }
}

test('the tab bar places Done, Tasks and Repositories between Missions and Settings', () => {
  assert.match(SOURCE, /const REPOSITORIES_URL = 'missions\/api\/repositories'/)
  assert.match(SOURCE, /const REPOSITORY_URL = 'missions\/api\/repositories\/detail'/)

  // The tabs are entries of the same bar, not separate views: they
  // go through the same wiring, and the same session remembers them.
  const start = SOURCE.indexOf('const TABS = [')
  const tabs = SOURCE.slice(start, SOURCE.indexOf(']', start))
  assert.ok(tabs.indexOf("'missions'") < tabs.indexOf("'done'"))
  assert.ok(tabs.indexOf("'done'") < tabs.indexOf("'tasks'"))
  assert.ok(tabs.indexOf("'tasks'") < tabs.indexOf("'repositories'"))
  assert.ok(tabs.indexOf("'repositories'") < tabs.indexOf("'settings'"))
  assert.equal(tabs.includes("'usage'"), false, 'Usage no longer lives in the bar')
  assert.equal(tabs.includes("'workflows'"), false, 'Workflows no longer lives in the bar')

  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'repositories' }))
  assert.equal(findAll(tree, 'RepositoriesView').length, 1)
  assert.equal(findAll(tree, 'MissionsView').length, 0)
  assert.equal(findAll(tree, 'MissionDrawer').length, 0, 'no mission has a drawer in this tab')
  assert.match(textOf(tree), /Select a repository to see its remote/)
})

test('the bar carries five tabs, each before its icon and its label', () => {
  const tree = mountPanel([EMPTY_BAR, viewWithoutAnswer()], memorySession())
  const bar = findAll(tree, 'div').find((node) => node.props.className === 'missions-tabs')
  assert.ok(bar, 'the bar is rendered')

  // The work views stay in the bar, Tasks included: Settings stores
  // the old Usage, Workflows and Playbook views.
  const tabNodes = findAll(bar, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(tabNodes.map((node) => node.props.id), [
    'missions-tab-missions', 'missions-tab-done',
    'missions-tab-tasks', 'missions-tab-repositories', 'missions-tab-settings',
  ])

  const labels = ['Missions', 'Done', 'Tasks', 'Repositories', 'Settings']
  for (const [index, label] of labels.entries()) {
    const html = renderTree(tabNodes[index])
    // The icon takes nothing from the name: the label stays the accessible name.
    assert.match(textOf(html), new RegExp(`^${label}`))
    const svg = findAll(html, 'svg')[0]
    assert.ok(svg, `icon missing: ${label}`)
    assert.equal(svg.props['aria-hidden'], 'true', 'the drawing is decorative')
    assert.equal(svg.props.width, 16)
    assert.equal(svg.props.height, 16)
    assert.equal(svg.props.stroke, 'currentColor')
    assert.ok(findAll(svg, 'path').length > 0, `drawingNode emptyValue : ${label}`)
  }

  const badges = findAll(bar, 'span').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-tab-count'))
  assert.equal(badges.length, 4, 'each bar count keeps its badge')
  const attendues = badges.filter((node) => node.props.className === 'missions-tab-count missions-tab-count-loader')
  assert.equal(attendues.length, 4, 'the four tabs wait for their count')
  for (const pill of attendues) {
    assert.equal(pill.props.title, 'Loading…')
    assert.equal(textOf(pill), '', 'a pending badge carries no digit')
  }

  const missionsTab = tabNodes.find((node) => node.props.id === 'missions-tab-missions')
  const renderedView = renderTree(missionsTab)
  const drawingNode = findAll(pendingBadge(renderedView), 'svg')
  assert.equal(drawingNode.length, 1, 'the Missions badge carries the theme drawing')
  assert.equal(drawingNode[0].props['aria-hidden'], 'true', 'the drawing does not double the name')
  assert.equal(textOf(renderedView), 'Missions', 'the loader adds no word to the name')
  assert.equal(missionsTab.props.role, 'tab')
  assert.equal(missionsTab.props['aria-selected'], 'true')
})

test('a tab icon redraws itself when the theme changes', () => {
  const drawingList = (theme) => {
    const { api, ctx, registered } = load(
      undefined,
      [EMPTY_BAR, viewWithoutAnswer(), 'missions', '', { ...EMPTY_BAR.filters }, null, theme],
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
        // The pending badge draws the theme too: a tab without
        // a proven count carries one.
        badge: findAll(button, 'span')
          .filter((span) => String(span.props.className ?? '').split(' ').includes('missions-tab-count-loader'))
          .flatMap((span) => findAll(renderTree(span), 'svg').map((svg) => findAll(svg, 'path').map((path) => path.props.d))),
      }
    }
    return result
  }

  const defaults = drawingList('default')
  const manga = drawingList('manga')
  // The same tab, two drawings: the theme is not a simple recolor.
  for (const id of Object.keys(defaults)) {
    assert.notDeepEqual(manga[id].paths, defaults[id].paths, `identical drawing in both themes: ${id}`)
    assert.ok(manga[id].paths.length > 0)
    assert.ok(defaults[id].paths.length > 0)
  }
  // The pending badge follows the same theme: the default theme's arrow
  // becomes the shuriken in manga, without remounting the bar.
  for (const id of ['missions-tab-missions', 'missions-tab-done', 'missions-tab-repositories']) {
    assert.equal(defaults[id].badge.length, 1, `waiting badge missing in ${id}`)
    assert.equal(manga[id].badge.length, 1, `waiting badge missing in manga for ${id}`)
    assert.notDeepEqual(manga[id].badge, defaults[id].badge, `identical badge in both themes: ${id}`)
  }
  // The manga ink is thicker, like the rest of the bar.
  assert.equal(defaults['missions-tab-missions'].strokeWidth, 1.3)
  assert.equal(manga['missions-tab-missions'].strokeWidth, 1.7)
})

test('Settings shows its three sections in a vertical navigation, and the active section alone', () => {
  const { api, ctx, registered, setters } = load(
    undefined,
    [EMPTY_BAR, openView(DASH_MISSIONS)],
    memorySession({ 'missions.tab': 'usage' }),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const settings = findAll(tree, 'SettingsView')[0]
  assert.ok(settings, "the Settings tab carries the two-pane view")

  // The navigation is a vertical tab, named differently from the top bar.
  const view = settings.fn({ ...settings.props, children: settings.children })
  const nav = findAll(view, 'div').find((node) => node.props.className === 'missions-settings-nav')
  assert.ok(nav, 'the Settings navigation is rendered')
  assert.equal(nav.props.role, 'tablist')
  assert.equal(nav.props['aria-orientation'], 'vertical')
  assert.equal(nav.props['aria-label'], 'Settings views')

  const sections = findAll(nav, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(sections.map((node) => textOf(node)), ['Usage', 'Workflows', 'Playbook'])
  assert.equal(sections[0].props['aria-selected'], 'true', 'Usage is the default section')
  assert.equal(sections[1].props['aria-selected'], 'false')
  assert.equal(sections[2].props['aria-selected'], 'false')
  assert.equal(sections[0].props['aria-controls'], 'missions-settings-panel-usage')
  assert.equal(sections[1].props['aria-controls'], 'missions-settings-panel-workflows')
  assert.equal(sections[2].props['aria-controls'], 'missions-settings-panel-playbook')

  // The panel is described by its tab, and only one section is mounted.
  const panel = findAll(view, 'section').find((node) => node.props.role === 'tabpanel')
  assert.ok(panel, 'the section is a panel')
  assert.equal(panel.props.id, 'missions-settings-panel-usage')
  assert.equal(panel.props['aria-labelledby'], 'missions-settings-tab-usage')
  assert.equal(findAll(panel, 'UsageTab').length, 1, 'the Usage section carries its view')
  assert.equal(findAll(panel, 'WorkflowsView').length, 0, 'the Workflows section does not mount twice')
  assert.equal(findAll(panel, 'PlaybookView').length, 0, 'the Playbook section does not mount twice')

  // Choosing Workflows switches the section without leaving the tab.
  sections[1].props.onClick()
  assert.deepEqual(setters.slice(-1), ['workflows'], 'the section changes, not the tab')

  // Each section keeps its accessible name, its icon staying decorative.
  for (const section of sections) {
    const html = renderTree(section)
    assert.equal(findAll(html, 'svg')[0].props['aria-hidden'], 'true')
    assert.match(textOf(html), /Usage|Workflows|Playbook/)
  }
})

test('a Usage or Workflows session reopens the section, an unknown value falls back to Missions', () => {
  const usage = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'usage' }))
  assert.equal(findAll(usage, 'SettingsView').length, 1, 'usage rouvre Settings')
  assert.equal(findAll(usage, 'UsageTab').length, 1, '... on its Usage section')
  assert.equal(findAll(usage, 'WorkflowsView').length, 0)

  const workflows = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'workflows' }))
  assert.equal(findAll(workflows, 'SettingsView').length, 1, 'workflows rouvre Settings')
  assert.equal(findAll(workflows, 'WorkflowsView').length, 1, '... on its Workflows section')
  assert.equal(findAll(workflows, 'UsageTab').length, 0)

  // A value that names nothing anymore revives no tab: Missions.
  const unknown = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'epics' }))
  assert.equal(findAll(unknown, 'SettingsView').length, 0)
  assert.equal(findAll(unknown, 'MissionsView').length, 1)
})

const PLAYBOOK_SECTIONS = [
  "## Before acting",
  '## The gestures, in order',
  '## Observed pitfalls',
  '## Exit proof',
  '## The rules',
  '## The repository sheet',
].map((name) => ({ name, ok: true }))

/** The five pages the server lists, with their place in the path. */
// The exact route shape: `page`, `file`, `step`, `title`, `lines`,
// `exists`, `stateLine` — `name` is not part of it, the client must not
// depend on it.
const PLAYBOOK_VIEW_PAGES = [
  { page: 'framing', file: 'playbook/framing.md', step: 'framing', title: 'Framing — the repository sheet', lines: 12, exists: true, stateLine: { entry: 'to-refine', exit: 'ready' } },
  { page: 'execution', file: 'playbook/execution.md', step: 'execution', title: 'Execution — the gestures', lines: 200, exists: true, stateLine: { entry: 'ready', exit: 'in-review' } },
  { page: 'review', file: 'playbook/review.md', step: 'review', title: 'Review — the verification', lines: 30, exists: true, stateLine: { entry: 'in-review', exit: 'ready-for-prod' } },
  { page: 'closure', file: 'playbook/closure.md', step: 'closure', title: 'Closure — the exit', lines: 20, exists: true, stateLine: { entry: 'ready-for-prod', exit: 'done' } },
  { page: 'workspace', file: 'playbook/workspace.md', step: null, title: 'Workspace — the repository sheet', lines: 18, exists: true, stateLine: { entry: null, exit: null } },
]

/** The page read for execution: text, rendered HTML and host gate. */
const PLAYBOOK_DOC = {
  page: 'execution',
  file: 'playbook/execution.md',
  step: 'execution',
  title: 'Execution — the gestures',
  lines: 200,
  exists: true,
  text: '## Before acting\n',
  html: '<h2 id="before-acting"><span class="pb-doc-num">01</span>Before acting</h2>\n<p>A paragraph.</p>',
  maxLines: 200,
  sections: PLAYBOOK_SECTIONS,
  stateLine: { ok: true, entry: 'ready', exit: 'in-review' },
  document: { path: 'workflows/execution.md', ok: true },
  mtimeMs: 1234,
}

/** The page read for workspace: no state line, no document. */
const PLAYBOOK_WORKSPACE_DOC = {
  ...PLAYBOOK_DOC,
  page: 'workspace',
  file: 'playbook/workspace.md',
  step: null,
  title: 'Workspace — the repository sheet',
  lines: 18,
  text: '# Workspace\n',
  html: '<h1>Workspace</h1>',
  stateLine: { ok: true, entry: null, exit: null },
  document: { path: null, ok: true },
}

/** The eleven hooks of `PlaybookView`, in declaration order. */
const PLAYBOOK_HOOKS = ['view', 'chosen', 'doc', 'draft', 'baseline', 'mode', 'status', 'pageError', 'saving', 'pending', 'attempt']

/** The state of `PlaybookView`, defaulting to the execution page, in read mode. */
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

/** The panel mounted on the Playbook section, then the resolved view. */
function mountPlaybook(states, session = memorySession({ 'missions.tab': 'playbook' })) {
  const { api, ctx, registered, setters, queue, effects } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], session)
  api.apply(ctx)
  const panelView = registered.main({})
  const node = findAll(panelView, 'PlaybookView')[0]
  assert.ok(node, 'the Playbook section carries its view')
  const beforeCall = effects.length
  queue.push(...states)
  const tree = renderTree(node)
  return { panelView, node, tree, setters, effects, session, ownValues: effects.slice(beforeCall) }
}

/** The gate pills, in document order. */
function chipsOf(tree) {
  return findAll(tree, 'span').filter((node) => /(^|\s)pb-chip(\s|$)/.test(node.props.className ?? ''))
}

/** Lets a `fetch` promise chain run, without a timer. */
const tick = () => new Promise((resolve) => setImmediate(resolve))

test('the Playbook section shows the path, the contract and the page gate', () => {
  // Given the section open on execution, the page at its cap.
  const { tree } = mountPlaybook(playbookStates())

  // When / Then the rail carries the four steps then the cross-cutting page.
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  assert.equal(steps.length, 5, 'four steps and the workspace')
  assert.match(textOf(steps[0]), /01/)
  assert.match(textOf(steps[0]), /Framing — the repository sheet/)
  assert.match(textOf(steps[0]), /to-refine → ready/)
  assert.match(textOf(steps[0]), /12 l\./)
  assert.match(textOf(steps[1]), /02/)
  assert.match(textOf(steps[1]), /ready → in-review/)
  assert.match(textOf(steps[3]), /04/)
  assert.match(textOf(steps[3]), /ready-for-prod → done/)
  assert.match(textOf(steps[4]), /§/)
  assert.match(textOf(steps[4]), /Workspace — the repository sheet/)
  assert.match(textOf(steps[4]), /every step/)
  assert.match(textOf(tree), /Cross-cutting/)
  assert.equal(steps[1].props['aria-current'], 'true', 'the page step is current')
  assert.equal(steps[0].props['aria-current'], 'false')

  // Then the header says the step, the title, the file and the line count.
  assert.match(textOf(tree), /Step 2 of 4 · Playbook/)
  assert.match(textOf(tree), /Execution — the gestures/)
  assert.match(textOf(tree), /playbook\/execution\.md/)
  assert.match(textOf(tree), /200 lines/)

  // Then the contract carries its two pills and cites the step document.
  const pills = findAll(tree, 'span').filter((node) => node.props.className === 'pb-pill')
  assert.deepEqual(pills.map(textOf), ['Entry · ready', 'Exit · in-review'])
  assert.match(textOf(tree), /Step document workflows\/execution\.md/)

  // Then the gate shows the six sections, the state line, the document and the
  // budget, amber at 200 / 200 lines.
  const chips = chipsOf(tree)
  assert.deepEqual(chips.map(textOf), [
    '6 / 6 sections',
    'state line compliant',
    'step document cited',
    '200 / 200 lines — cap reached',
  ])
  assert.doesNotMatch(chips[0].props.className, /pb-chip--warn|pb-chip--bad/)
  assert.match(chips[3].props.className, /pb-chip--warn/)
  assert.doesNotMatch(chips[3].props.className, /pb-chip--bad/)
})

test('the budget chip turns red beyond the cap', () => {
  // Given a page the host announces at 201 lines out of 200.
  const { tree } = mountPlaybook(playbookStates({
    doc: { ...PLAYBOOK_DOC, lines: 201 },
    draft: PLAYBOOK_DOC.text,
    baseline: PLAYBOOK_DOC.text,
  }))

  // Then the badge says so, in red.
  const chip = chipsOf(tree).at(-1)
  assert.equal(textOf(chip), '201 / 200 lines — cap exceeded')
  assert.match(chip.props.className, /pb-chip--bad/)
})

test('the cross-cutting page shows neither state nor step document', () => {
  // Given the Workspace page open.
  const { tree } = mountPlaybook(playbookStates({
    chosen: 'workspace',
    doc: PLAYBOOK_WORKSPACE_DOC,
    draft: PLAYBOOK_WORKSPACE_DOC.text,
    baseline: PLAYBOOK_WORKSPACE_DOC.text,
  }))

  // Then its header says “Cross-cutting”, without an entry or exit pill.
  assert.match(textOf(tree), /Cross-cutting · Playbook/)
  const pills = findAll(tree, 'span').filter((node) => node.props.className === 'pb-pill')
  assert.equal(pills.length, 0)
  assert.doesNotMatch(textOf(tree), /Step document/)
  assert.match(textOf(tree), /Cross-cutting page/)

  // Then the gate only checks the sections and the budget.
  assert.deepEqual(chipsOf(tree).map(textOf), ['6 / 6 sections', '18 / 200 lines'])
})

test('Read mode renders the server markdown, Write mode shows its source', () => {
  // Given the page open in Read mode.
  const readingState = mountPlaybook(playbookStates())

  // Then the document comes from the host HTML, never from the raw source, and
  // no editor is mounted.
  const article = findAll(readingState.tree, 'article').find((node) => node.props.className === 'pb-doc')
  assert.equal(article.props.dangerouslySetInnerHTML.__html, PLAYBOOK_DOC.html)
  assert.equal(findAll(readingState.tree, 'textarea').length, 0)

  // When the page switches to Write.
  const writeCall = mountPlaybook(playbookStates({ mode: 'write' }))

  // Then the monospace area replaces the document, with the read text as the initial
  // initial value, and the four gestures carry their label.
  assert.equal(findAll(writeCall.tree, 'article').length, 0)
  const fieldInput = findAll(writeCall.tree, 'textarea').find((node) => node.props.className === 'pb-text')
  assert.equal(fieldInput.props.value, PLAYBOOK_DOC.text)
  const labelList = findAll(writeCall.tree, 'button').map(textOf)
  for (const labelText of ['Read', 'Write', 'Cancel', 'Save']) {
    assert.ok(labelList.includes(labelText), `the ${labelText} button is mounted`)
  }
  assert.ok(!labelList.includes('Keep editing'), 'the confirmation is not mounted without a draft')

  // Then the section carries the English labels.
  const startValue = SOURCE.indexOf('function PlaybookView')
  const endValue = SOURCE.indexOf('function RepositoriesView')
  const source = SOURCE.slice(startValue, endValue)
  assert.ok(startValue > -1 && endValue > startValue)
  for (const anglais of ['Read', 'Write', 'Save', 'Keep editing', 'Unsaved changes']) {
    assert.equal(source.includes(anglais), true, `${anglais} is used in the section`)
  }
})

test('reading loads the document, then Write opens the read source', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(String(url))
    return { ok: true, json: async () => PLAYBOOK_DOC }
  }
  try {
    // Given the section mounted before the page read.
    const { ownValues, setters } = mountPlaybook(playbookStates({ doc: null, draft: null, baseline: null }))
    const readingState = ownValues.find(({ fn }) => String(fn).includes('PLAYBOOK_PAGE_URL'))
    assert.ok(readingState, 'the page read is an effect of the view')

    // When the page route answers.
    readingState.fn()
    await tick()
    await tick()

    // Then the document, its text and its reference arrive together, in Read.
    assert.equal(recordedCalls[0], 'missions/api/playbooks/page?page=execution')
    const doc = setters.filter((value) => value && typeof value === 'object' && 'html' in value).at(-1)
    assert.equal(doc.html, PLAYBOOK_DOC.html)
    assert.ok(setters.includes(PLAYBOOK_DOC.text), 'the draft starts from the read text')
    assert.ok(setters.includes('read'), 'reading goes back to Read mode')

    // When Write is clicked.
    const { tree, setters: gestureList } = mountPlaybook(playbookStates())
    findAll(tree, 'button').find((node) => textOf(node) === 'Write').props.onClick()

    // Then the mode switches and the area shows the read text, sending nothing.
    assert.deepEqual(gestureList, ['write', null])
    const { tree: writeCall } = mountPlaybook(playbookStates({ mode: 'write' }))
    assert.equal(findAll(writeCall, 'textarea')[0].props.value, PLAYBOOK_DOC.text)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a save in flight does not let the page change', () => {
  // Given a write in progress, with a draft confirmation already open.
  const { tree, setters } = mountPlaybook(playbookStates({
    mode: 'write',
    draft: 'local edit\n',
    saving: true,
    pending: { page: 'workspace' },
  }))

  // Then the rail and both modes are disarmed.
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  assert.ok(steps.every((node) => node.props.disabled === true), 'the rail waits for the answer')
  const lire = findAll(tree, 'button').find((node) => textOf(node) === 'Read')
  assert.equal(lire.props.disabled, true)
  setters.length = 0

  // When another page, Read and Discard are insisted on.
  steps[4].props.onClick()
  lire.props.onClick()
  findAll(tree, 'button').find((node) => textOf(node) === 'Discard').props.onClick()

  // Then nothing moves until the save has answered.
  assert.deepEqual(setters, [])
})

test('Save sends the text and the read version, then updates the gate', async () => {
  const recordedCalls = []
  const savedValue = {
    ...PLAYBOOK_DOC,
    lines: 201,
    title: 'Execution — the gestures',
    html: '<h2 id="others"><span class="pb-doc-num">01</span>Before acting</h2><p>edit</p>',
    mtimeMs: 9999,
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    recordedCalls.push({ url: String(url), options })
    return { ok: true, json: async () => savedValue }
  }
  try {
    // Given execution in Write, one line added.
    const editedDraft = '## Before acting\n\nedit\n'
    const { tree, setters } = mountPlaybook(playbookStates({ mode: 'write', draft: editedDraft }))
    assert.match(textOf(tree), /Unsaved draft/)

    // When the Save button sends the draft.
    findAll(tree, 'button').find((node) => textOf(node) === 'Save').props.onClick()
    await tick()
    await tick()

    // Then the request carries the text and the read version.
    assert.equal(recordedCalls[0].url, 'missions/api/playbooks/page')
    assert.equal(recordedCalls[0].options.method, 'POST')
    assert.equal(recordedCalls[0].options.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(recordedCalls[0].options.body), { page: 'execution', text: editedDraft, mtimeMs: 1234 })

    // Then the answer updates the document and the gate without rereading the page:
    // the POST is the only call, and the new line count and the HTML
    // saved are set together.
    assert.equal(recordedCalls.length, 1, 'no reread after the save')
    const doc = setters.filter((value) => value && typeof value === 'object' && 'html' in value).at(-1)
    assert.equal(doc.lines, 201)
    assert.equal(doc.mtimeMs, 9999)
    assert.equal(doc.text, editedDraft)
    assert.equal(doc.html, savedValue.html)

    // Then the badge falls, the message names the file and the time, and Cancel
    // redevient inactiveValue.
    assert.equal(setters.includes(editedDraft), true, 'the new saved version becomes the reference')
    const statusValue = setters.filter((value) => value && typeof value === 'object' && value.kind === 'ok').at(-1)
    assert.match(statusValue.message, /Saved — playbook\/execution\.md at \d{2}:\d{2}$/)
    const { tree: renderedView } = mountPlaybook(playbookStates({
      mode: 'write',
      draft: editedDraft,
      baseline: editedDraft,
      status: statusValue,
      doc: { ...PLAYBOOK_DOC, lines: 201, html: savedValue.html, mtimeMs: 9999 },
    }))
    assert.doesNotMatch(textOf(renderedView), /Unsaved draft/)
    assert.match(textOf(renderedView), /201 lines/)
    const cancelAction = findAll(renderedView, 'button').find((node) => textOf(node) === 'Cancel')
    assert.equal(cancelAction.props.disabled, true)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('⌘S in Write mode saves like the button', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  const realAdd = globalThis.document.addEventListener
  let raccourci = null
  globalThis.document.addEventListener = (type, fn) => {
    if (type === 'keydown') raccourci = fn
  }
  globalThis.fetch = async (url, options = {}) => {
    recordedCalls.push({ url: String(url), options })
    return { ok: true, json: async () => ({ ...PLAYBOOK_DOC, lines: 201, mtimeMs: 9999 }) }
  }
  try {
    // Given the page in Write mode, one line added.
    const { ownValues } = mountPlaybook(playbookStates({ mode: 'write', draft: '## Before acting\n\nedit\n' }))
    const effectValue = ownValues.find(({ fn }) => String(fn).includes("'keydown'"))
    assert.ok(effectValue, 'Write mode arms a keyboard shortcut')
    effectValue.fn()
    assert.ok(raccourci, 'the listener is set on the document')

    // When ⌘S is pressed.
    let prevented = false
    raccourci({ metaKey: true, key: 's', preventDefault: () => { prevented = true } })
    await tick()
    await tick()

    // Then the same save leaves as through the button.
    assert.equal(prevented, true)
    assert.equal(recordedCalls[0].url, 'missions/api/playbooks/page')
    assert.equal(recordedCalls[0].options.method, 'POST')
    assert.equal(JSON.parse(recordedCalls[0].options.body).text, '## Before acting\n\nedit\n')
  } finally {
    globalThis.fetch = realFetch
    globalThis.document.addEventListener = realAdd
  }
})

test('an unsaved draft blocks the page change and the return to reading', () => {
  // Given execution in Write, one line added.
  const draftText = '## Before acting\n\nlocal draft\n'
  const { tree, setters } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText }))
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  setters.length = 0

  // When a click on the workspace requests another page.
  steps[4].props.onClick()

  // Then nothing opens: the question is asked in the section, never in
  // a system box, and the draft stays displayed.
  assert.deepEqual(setters, [{ page: 'workspace' }], 'the requested page waits for the answer')
  assert.equal(findAll(tree, 'textarea').length, 1, 'the panel stays mounted')

  // Then both outcomes are buttons.
  const { tree: question } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText, pending: { page: 'workspace' } }))
  const dialogue = findAll(question, 'div').find((node) => /pb-confirm\b/.test(node.props.className ?? ''))
  assert.ok(dialogue, 'the confirmation lives in the section')
  assert.equal(dialogue.props.role, 'alertdialog')
  assert.equal(dialogue.props['aria-label'], 'Unsaved changes')
  assert.match(textOf(dialogue), /has unsaved changes/)
  assert.match(textOf(dialogue), /"workspace"/)
  assert.ok(findAll(dialogue, 'button').some((node) => textOf(node) === 'Keep editing'))
  assert.ok(findAll(dialogue, 'button').some((node) => textOf(node) === 'Discard'))

  // When “Keep editing” is chosen.
  const { tree: guardValue, setters: keptSetters } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText, pending: { page: 'workspace' } }))
  findAll(guardValue, 'button').find((node) => textOf(node) === 'Keep editing').props.onClick()

  // Then the question fades and the open page does not move.
  assert.deepEqual(keptSetters, [null])

  // When "Discard" is chosen.
  const { tree: abandon, setters: abandonSetters } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText, pending: { page: 'workspace' } }))
  findAll(abandon, 'button').find((node) => textOf(node) === 'Discard').props.onClick()

  // Then the requested page opens, the draft starts again from the file and the mode
  // returns to reading.
  assert.deepEqual(abandonSetters, ['workspace', null, null, null, 'read', null, null])

  // Given the page in Write mode with a draft.
  const readingState = mountPlaybook(playbookStates({ mode: 'write', draft: draftText }))
  readingState.setters.length = 0

  // When Read mode is requested.
  findAll(readingState.tree, 'button').find((node) => textOf(node) === 'Read').props.onClick()

  // Then the same confirmation blocks the return to reading.
  assert.deepEqual(readingState.setters, [{ mode: 'read' }])
  const { tree: returnValue } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText, pending: { mode: 'read' } }))
  assert.match(textOf(returnValue), /switch back to reading/)
  const { tree: renduLecture, setters: lectureSetters } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText, pending: { mode: 'read' } }))
  findAll(renduLecture, 'button').find((node) => textOf(node) === 'Discard').props.onClick()
  assert.deepEqual(lectureSetters, ['read', PLAYBOOK_DOC.text, null, null])

  // Then never a system box: the question is the panel's.
  const startValue = SOURCE.indexOf('function PlaybookView')
  const endValue = SOURCE.indexOf('function RepositoriesView')
  const source = SOURCE.slice(startValue, endValue)
  assert.equal(/\bconfirm\(/.test(source), false)
})

test('an unknown page falls back to the first, never to an empty editor', () => {
  // Given a session that stores a page the list no longer carries.
  const framing = {
    ...PLAYBOOK_DOC,
    page: 'framing',
    file: 'playbook/framing.md',
    step: 'framing',
    title: 'Framing — the repository sheet',
    lines: 12,
    text: '# Framing\n',
    html: '<h1>Framing</h1>',
    stateLine: { ok: true, entry: 'to-refine', exit: 'ready' },
    document: { path: 'workflows/framing.md', ok: true },
  }
  const { tree } = mountPlaybook(playbookStates({
    chosen: 'archive',
    doc: framing,
    draft: framing.text,
    baseline: framing.text,
  }))

  // Then the first page is open, with its header.
  const steps = findAll(tree, 'button').filter((node) => node.props.className === 'pb-step')
  assert.equal(steps[0].props['aria-current'], 'true')
  assert.match(textOf(tree), /Step 1 of 4 · Playbook/)
  assert.match(textOf(tree), /playbook\/framing\.md/)
  assert.match(textOf(tree), /12 lines/)
})

test('a page absent from disk reads “file absent” in the rail', () => {
  // Given the list where review is absent, but execution is open.
  const pages = PLAYBOOK_VIEW_PAGES.map((entry) => (entry.page === 'review'
    ? { ...entry, exists: false, lines: 0, stateLine: { entry: null, exit: null } }
    : entry))
  const { tree } = mountPlaybook(playbookStates({ view: { loading: false, error: null, pages } }))

  // Then the rail says so, instead of an invented path state.
  const steps = findAll(tree, 'button').filter((node) => String(node.props.className).startsWith('pb-step'))
  assert.match(steps[2].props.className, /pb-step--missing/)
  assert.match(textOf(steps[2]), /file absent/)
  assert.doesNotMatch(textOf(steps[2]), /every step/)
  assert.doesNotMatch(textOf(steps[2]), /ready →/)
})

test('the open page is stored in the session under missions.playbook-page', () => {
  // Given the section open on execution.
  const { ownValues, session } = mountPlaybook(playbookStates())

  // When the session effect runs.
  const writeCall = ownValues.find(({ fn }) => String(fn).includes('writePlaybookPage('))
  assert.ok(writeCall, 'the open page is written to the session, not merely read')
  writeCall.fn()

  // Then the key carries the open page.
  assert.equal(session.entries.get('missions.playbook-page'), 'execution')
})

test('the editor asks for the five pages, then the chosen page, from the server', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(String(url))
    if (String(url) === 'missions/api/playbooks') {
      return { ok: true, json: async () => ({ pages: PLAYBOOK_VIEW_PAGES }) }
    }
    return { ok: true, json: async () => PLAYBOOK_DOC }
  }
  try {
    // Given the section mounted with no page read yet.
    const { ownValues } = mountPlaybook(playbookStates({ chosen: null, doc: null, draft: null, baseline: null }))

    // When the mount effects run.
    for (const effect of ownValues) effect.fn()
    await tick()
    await tick()

    // Then the list is requested, then the text of the retained page.
    assert.equal(recordedCalls[0], 'missions/api/playbooks')
    assert.match(recordedCalls[1], /^missions\/api\/playbooks\/page\?page=/)
    assert.match(recordedCalls[1], /framing/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an unreadable page shows the server refusal and offers a readable page', async () => {
  const refusalState = 'playbook/execution.md is missing'
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url) === 'missions/api/playbooks') {
      return {
        ok: true,
        json: async () => ({
          pages: PLAYBOOK_VIEW_PAGES.map((entry) => (entry.page === 'execution' ? { ...entry, exists: false, lines: 0 } : entry)),
        }),
      }
    }
    return { ok: false, json: async () => ({ error: refusalState }) }
  }
  try {
    // When the page read fails.
    const { ownValues, setters } = mountPlaybook(playbookStates({ doc: null, draft: null, baseline: null }))
    const readingState = ownValues.find(({ fn }) => String(fn).includes('PLAYBOOK_PAGE_URL'))
    readingState.fn()
    await tick()
    await tick()

    // Then the server refusal rises to the view, as written.
    assert.equal(setters.filter((value) => value === refusalState).at(-1), refusalState, 'the read refusal reaches the screen')

    // Then rendered, the absent page says the refusal and stops waiting.
    const renderedView = mountPlaybook(playbookStates({ doc: null, draft: null, baseline: null, pageError: refusalState }))
    assert.match(textOf(renderedView.tree), /playbook\/execution\.md is missing/)
    assert.doesNotMatch(textOf(renderedView.tree), /Loading the page…/)

    // Then the first readable page opens with one click.
    const returnValue = findAll(renderedView.tree, 'button').find((node) => textOf(node) === 'Open "framing"')
    assert.ok(returnValue, 'an unreadable page offers a readable one')
    returnValue.props.onClick()
    assert.ok(renderedView.setters.includes('framing'), 'the click opens the proposed page')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a server refusal shows with its cause and writes nothing', async () => {
  const missingValue = 'playbook/execution.md: missing section “The rules”'
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: 'page invalid', errors: [missingValue] }) })
  try {
    // Given execution in Write mode, one section removed.
    const { tree, setters } = mountPlaybook(playbookStates({ mode: 'write', draft: 'court\n' }))

    // When Save sends the faulty draft.
    findAll(tree, 'button').find((node) => textOf(node) === 'Save').props.onClick()
    await tick()
    await tick()

    // Then the refusal arrives with the checkPage list.
    const refusalState = setters.filter((value) => value && typeof value === 'object' && value.kind === 'error').at(-1)
    assert.deepEqual(refusalState, { kind: 'error', message: 'page invalid', errors: [missingValue] })

    // Then rendered, the refusal is an alert and each gap a real text,
    // while the gate stays that of the saved version.
    const { tree: renderedView } = mountPlaybook(playbookStates({ mode: 'write', draft: 'court\n', status: refusalState }))
    const alertValue = findAll(renderedView, 'div').find((node) => /pb-status pb-status--error/.test(node.props.className ?? ''))
    assert.equal(alertValue.props.role, 'alert')
    assert.match(textOf(alertValue), /page invalid/)
    assert.equal(textOf(findAll(alertValue, 'li')[0]), missingValue)
    const budget = chipsOf(renderedView).at(-1)
    assert.equal(textOf(budget), '200 / 200 lines — cap reached')
    assert.match(budget.props.className, /pb-chip--warn/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a version conflict names the changed file and keeps the draft', async () => {
  const conflit = 'playbook/execution.md changed since it was read'
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: conflit }) })
  try {
    // Given execution in Write mode, one line added, the read version.
    const draftText = '## Before acting\n\nlocal edit\n'
    const { tree, setters } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText }))

    // When Save meets a file changed on disk.
    findAll(tree, 'button').find((node) => textOf(node) === 'Save').props.onClick()
    await tick()
    await tick()

    // Then the 409 names the changed file and the draft stays displayed.
    const refusalState = setters.filter((value) => value && typeof value === 'object' && value.kind === 'error').at(-1)
    assert.equal(refusalState.message, conflit)
    assert.deepEqual(setters.filter((value) => typeof value === 'string'), [], 'the draft is not erased')
    const { tree: renderedView } = mountPlaybook(playbookStates({ mode: 'write', draft: draftText, status: refusalState }))
    assert.match(textOf(renderedView), new RegExp(conflit.replace(/[/.]/g, '\\$&')))
    assert.equal(findAll(renderedView, 'textarea').find((node) => node.props.className === 'pb-text').props.value, draftText)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Cancel and Save stay closed without an edit, and open on the first character', () => {
  const gestureList = (tree) => findAll(tree, 'button').filter((node) => ['Cancel', 'Save', 'Saving…'].includes(textOf(node)))

  // Without an edit, saving would have nothing to write and cancel nothing to restore.
  const cleanValue = mountPlaybook(playbookStates({ mode: 'write' }))
  assert.deepEqual(gestureList(cleanValue.tree).map((node) => node.props.disabled), [true, true])

  // One more character wakes both gestures.
  const editedDraft = mountPlaybook(playbookStates({ mode: 'write', draft: '## Before acting\n\nedit\n' }))
  assert.deepEqual(gestureList(editedDraft.tree).map((node) => node.props.disabled), [false, false])

  // During the send, both close again — a second click does not double the write.
  const sendingState = mountPlaybook(playbookStates({ mode: 'write', draft: '## Before acting\n\nedit\n', saving: true }))
  assert.deepEqual(gestureList(sendingState.tree).map((node) => node.props.disabled), [true, true])
})

test('Cancel returns the draft to the last saved state', () => {
  const { tree, setters } = mountPlaybook(playbookStates({ mode: 'write', draft: 'unsaved edit\n' }))
  findAll(tree, 'button').find((node) => textOf(node) === 'Cancel').props.onClick()
  assert.deepEqual(setters, ['## Before acting\n', { kind: 'ok', message: 'Changes cancelled.' }])
})

test('the Playbook page has its rules, the tab its glyph in both themes', () => {
  // The wide rail is 208 px, and the current step carries the full badge.
  assert.match(rule('.pb-path-layout'), /grid-template-columns: 208px minmax\(0, 1fr\)/)
  assert.match(rule('.pb-step[aria-current="true"] .pb-step-num'), /background: var\(--dsw-alias-label-primary/)
  // The rendered document and its monospace editor.
  assert.match(rule('.pb-doc table'), /border-collapse: collapse/)
  assert.match(rule('.pb-text'), /font-family: var\(--dsw-font-mono/)
  // The refusal lists its gaps in red.
  assert.match(rule('.pb-errors'), /color: #a33a2a/)
  // One drawing per theme, and only one: the glyph follows the active theme.
  assert.equal((SOURCE.match(/playbook: \[/g) ?? []).length, 2)
  assert.match(SOURCE, /missions-tab-icon-\$\{id\}/)
})

test('under Settings, the tick does not reread the open missions list', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  const realSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 0 }
  globalThis.fetch = async (url, init = {}) => {
    recordedCalls.push({ url: String(url), method: init.method ?? 'GET' })
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { api, ctx, registered, effects } = load(
      undefined,
      [EMPTY_BAR, openView(DASH_MISSIONS)],
      memorySession({ 'missions.tab': 'usage' }),
    )
    api.apply(ctx)
    registered.main({})
    // The effects played as React would play them on mount: reading mounts,
    // the tick arms.
    for (const effect of effects) effect.fn()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(recordedCalls.map((recordedCall) => recordedCall.url), ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'], 'the mount reads the open list and the three badges')

    // The tick follows the section scope: neither tracker nor open list.
    const tickEffect = effects.find((effect) => String(effect.fn).includes('REFRESH_MS'))
    assert.ok(tickEffect, 'the tick is armed')
    assert.equal(tickEffect.deps[3], false, 'the tick depends on the read scope, not the tab: here Settings')

    recordedCalls.length = 0
    assert.ok(tick, 'the tick is an interval')
    tick()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(recordedCalls.map((recordedCall) => recordedCall.url), ['missions/api/repositories/count'], 'Settings only rereads the badge')
  } finally {
    globalThis.fetch = realFetch
    globalThis.setInterval = realSetInterval
  }
})

test('opening Done reads the closed rows once, without touching the open list', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(url)
    return { json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    // Missions tab: the mount reads the open list, the Done effect reads nothing.
    const openNode = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'missions' }))
    openNode.api.apply(openNode.ctx)
    openNode.registered.main({})
    const mountOpen = openNode.effects.find((effect) => String(effect.fn).includes('loadRepositoryCount()') && String(effect.fn).includes('loadDoneCount()'))
    const doneOpened = openNode.effects.find((effect) => String(effect.fn).includes("if (tab !== 'done')"))
    mountOpen.fn()
    doneOpened.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(recordedCalls, ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'])
    assert.equal(doneOpened.deps[0], 'missions')

    // Done tab: the same effects read only the closed rows.
    recordedCalls.length = 0
    const done = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'done' }))
    done.api.apply(done.ctx)
    done.registered.main({})
    const mountDoneView = done.effects.find((effect) => String(effect.fn).includes('loadRepositoryCount()') && String(effect.fn).includes('loadDoneCount()'))
    const doneEffect = done.effects.find((effect) => String(effect.fn).includes("if (tab !== 'done')"))
    mountDoneView.fn()
    doneEffect.fn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(recordedCalls, ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count', 'missions/api/list?done=1'])
    assert.equal(doneEffect.deps[0], 'done')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a click on the Repositories tab switches the panel and closes the drawer', () => {
  const { api, ctx, registered, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const tree = registered.main({})

  const buttonList = findAll(tree, 'button').filter((button) => button.props.role === 'tab')
  assert.equal(buttonList.length, 5, 'Missions, Done, Tasks, Repositories, Settings')
  const renderedButton = buttonList.find((button) => button.props.id === 'missions-tab-repositories')
  assert.ok(renderedButton, 'the tab has a stable identifier')
  assert.equal(renderedButton.props['aria-selected'], 'false')
  assert.equal(renderedButton.props['aria-controls'], 'missions-view-repositories')

  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(String(url))
    return { ok: true, json: async () => ({}) }
  }
  try {
    renderedButton.props.onClick()
    // The tab change writes the tab then empties the drawer selection:
    // a repository chosen in the tab does not survive another tab.
    assert.deepEqual(setters.slice(-2), ['repositories', null])
    // The click does not reread the count: the badge already has its value, and it is
    // the mount and the tick that refresh it. The scan belongs to the
    // mount of the tab view, played separately below. The only call of the
    // click is the gesture it counts, never a read.
    assert.equal(recordedCalls.includes('missions/api/repositories/count'), false, 'the click does not reread the count')
    assert.deepEqual(recordedCalls, ['missions/api/usage'], 'the click pays only the gesture it counts')
  } finally {
    globalThis.fetch = realFetch
  }
})

/** A tab badge, whatever its form: the digit or the loader. */
function badgeOf(renderedButton) {
  return findAll(renderedButton, 'span').find((span) => String(span.props.className ?? '').split(' ').includes('missions-tab-count'))
}

/** The badge of a tab still waiting for its count. */
function pendingBadge(renderedButton) {
  return findAll(renderedButton, 'span').find((span) => String(span.props.className ?? '').split(' ').includes('missions-tab-count-loader'))
}

test('the Repositories tab carries its count, and a pending badge before knowing it', () => {
  const panelView = (states) => {
    const { api, ctx, registered } = load(undefined, states, memorySession())
    api.apply(ctx)
    return registered.main({})
  }
  const tabNode = (tree, id) => findAll(tree, 'button').find((button) => button.props.id === `missions-tab-${id}`)

  // Count read: the badge is the Missions one — same class, same style —
  // and it carries the root repositories, not the scan total (30 clones,
  // 39 entries on this machine).
  const withValue = panelView(repositoriesStates(scanReady(REPO_SCAN), null, 30))
  assert.equal(textOf(badgeOf(tabNode(withValue, 'repositories'))), '30')
  assert.equal(SOURCE.includes("const REPOSITORIES_COUNT_URL = 'missions/api/repositories/count'"), true)
  // Missions keeps its own, on the open list: two counts, two sources.
  const openedItems = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  assert.equal(textOf(badgeOf(tabNode(withValue, 'missions'))), String(openedItems))
  // A proven count carries no loader.
  assert.equal(pendingBadge(tabNode(withValue, 'repositories')), undefined)

  // No answer yet: the badge is there, at its place in the digit
  // template, and carries the theme refresh drawing instead of a 0 that
  // nothing proves it.
  const beforeCall = panelView([EMPTY_BAR, viewWithoutAnswer()])
  const waitingBadge = badgeOf(tabNode(beforeCall, 'repositories'))
  assert.equal(waitingBadge.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(waitingBadge.props.title, 'Loading…', 'the waiting badge has a name')
  assert.equal(textOf(waitingBadge), '', 'no digit before the first answer')

  // The drawing is decorative: the loader changes neither the tab name nor its
  // tab role.
  const renderedView = renderTree(tabNode(beforeCall, 'repositories'))
  const drawingNode = findAll(pendingBadge(renderedView), 'svg')
  assert.equal(drawingNode.length, 1, 'the pending badge carries the theme drawing')
  assert.equal(drawingNode[0].props['aria-hidden'], 'true', 'the drawing does not double the name')
  assert.equal(textOf(renderedView), 'Repositories', 'the loader adds no word to the name')
  assert.equal(tabNode(beforeCall, 'repositories').props.role, 'tab')
  assert.equal(tabNode(beforeCall, 'repositories').props['aria-selected'], 'false')

  const missionsWaiting = badgeOf(tabNode(beforeCall, 'missions'))
  assert.equal(missionsWaiting.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(missionsWaiting.props.title, 'Loading…')
  assert.equal(textOf(tabNode(beforeCall, 'missions')), 'Missions', 'no digit before the first answer')
})

/** A tab of a test bar, by identifier. */
function tabOf(tree, id) {
  return findAll(tree, 'button').find((button) => button.props.id === `missions-tab-${id}`)
}

test('mounting without an answer leaves the Missions badge pending', () => {
  // Given a panel mounted before the first answer of the open list
  const tree = mountPanel([EMPTY_BAR, viewWithoutAnswer()], memorySession())
  // When the bar is rendered
  const renderedButton = tabOf(tree, 'missions')
  // Then the badge waits for the count, carrying no digit
  const pill = badgeOf(renderedButton)
  assert.equal(pill.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(pill.props.title, 'Loading…')
  assert.equal(textOf(pill), '')
  const renderedView = renderTree(renderedButton)
  assert.equal(findAll(pendingBadge(renderedView), 'svg').length, 1, 'the pending badge carries the theme drawing')
  assert.equal(textOf(renderedView), 'Missions', 'the loader adds no word to the name')
  assert.equal(renderedButton.props.role, 'tab')
  assert.equal(renderedButton.props['aria-selected'], 'true')
})

test('a first whole and empty answer proves the zero of Missions', async () => {
  const realFetch = globalThis.fetch
  const replyAction = (payload) => async (url) => {
    const targetNode = String(url)
    if (targetNode === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
    if (targetNode === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
    return { ok: true, json: async () => payload }
  }
  try {
    // Given a panel mounted before the first answer, and an empty and whole answer
    globalThis.fetch = replyAction({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' })
    const { api, ctx, registered, effects, setters } = load(undefined, [EMPTY_BAR, viewWithoutAnswer()], memorySession())
    api.apply(ctx)
    registered.main({})
    // When the mount reads the list
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // Then the whole answer publishes a proven, empty count, and the badge shows 0
    const publishedFlag = publishedViews(setters, viewWithoutAnswer()).find((next) => next.workspaceId === 'w')
    assert.ok(publishedFlag, 'the whole answer proves the count')
    assert.equal(publishedFlag.count, 0)
    assert.deepEqual(publishedFlag.missions, [])
    const renderedView = mountPanel([EMPTY_BAR, publishedFlag], memorySession())
    assert.equal(textOf(badgeOf(tabOf(renderedView, 'missions'))), '0')
    assert.equal(pendingBadge(tabOf(renderedView, 'missions')), undefined)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a first whole answer publishes the count of the open list', async () => {
  const realFetch = globalThis.fetch
  const replyAction = (payload) => async (url) => {
    const targetNode = String(url)
    if (targetNode === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
    if (targetNode === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
    return { ok: true, json: async () => payload }
  }
  try {
    // Given a panel mounted before the first answer, and the whole open list
    globalThis.fetch = replyAction({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' })
    const { api, ctx, registered, effects, setters } = load(undefined, [EMPTY_BAR, viewWithoutAnswer()], memorySession())
    api.apply(ctx)
    registered.main({})
    // When the mount reads the list
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // Then the badge publishes the open missions count, without a loader
    const publishedFlag = publishedViews(setters, viewWithoutAnswer()).find((next) => next.workspaceId === 'w')
    assert.ok(publishedFlag, 'the whole answer proves the count')
    const openedItems = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
    assert.equal(publishedFlag.count, openedItems)
    const renderedView = mountPanel([EMPTY_BAR, publishedFlag], memorySession())
    assert.equal(textOf(badgeOf(tabOf(renderedView, 'missions'))), String(openedItems))
    assert.equal(pendingBadge(tabOf(renderedView, 'missions')), undefined)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a first list failure leaves the Missions badge pending, without a zero', async () => {
  const realFetch = globalThis.fetch
  // Given a panel mounted before the first answer, and a read that fails
  const { api, ctx, registered, effects, setters } = load(undefined, [EMPTY_BAR, viewWithoutAnswer(), 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  try {
    globalThis.fetch = async () => { throw new Error('offline') }
    // When the mount reads the list
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // Then the failure is published without proving a count, and the badge still waits
    const failureValue = publishedViews(setters, viewWithoutAnswer()).find((next) => next.errors.length > 0)
    assert.ok(failureValue, 'the list failure is published')
    assert.equal(failureValue.count, null)
    assert.deepEqual(failureValue.missions, [])
    const failingValue = mountPanel([EMPTY_BAR, failureValue, 'missions'], memorySession())
    assert.equal(textOf(tabOf(failingValue, 'missions')), 'Missions', 'no digit, not even 0')
    assert.equal(pendingBadge(tabOf(failingValue, 'missions')).props.className, 'missions-tab-count missions-tab-count-loader')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the error banner of a failed list stays the view’s', () => {
  // Given a failed view, never proven
  const viewNode = { ...viewWithoutAnswer(), loading: false, errors: [{ project: 'panel', message: 'read failed' }] }
  // When the panel is rendered on the Missions tab
  const tree = mountPanel([EMPTY_BAR, viewNode, 'missions'], memorySession())
  // Then the banner comes from the view, and the badge waits without doubling it
  assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors').length, 1)
  assert.equal(pendingBadge(tabOf(tree, 'missions')).props.className, 'missions-tab-count missions-tab-count-loader')
})

test('the 60 s tick retries the list after a first failure and publishes the count', async () => {
  const realFetch = globalThis.fetch
  const realSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 1 }
  const { api, ctx, registered, effects, setters } = load(undefined, [EMPTY_BAR, viewWithoutAnswer(), 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  // Given a panel whose first read failed, and the armed tick
  effects.find((effect) => String(effect.fn).includes('REFRESH_MS')).fn()
  try {
    globalThis.fetch = async () => { throw new Error('offline') }
    await effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()')).fn()
    await new Promise((done) => setTimeout(done, 0))
    // When the tick rereads the list
    globalThis.fetch = async (url) => {
      const targetNode = String(url)
      if (targetNode === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
      if (targetNode === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
      return { ok: true, json: async () => ({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    setters.length = 0
    tick()
    await new Promise((done) => setTimeout(done, 0))
    // Then the whole answer proves the open missions count
    const provenValue = publishedViews(setters, viewWithoutAnswer()).find((next) => next.workspaceId === 'w')
    assert.ok(provenValue, 'the tick publishes the proven count')
    const openedItems = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
    assert.equal(provenValue.count, openedItems)
    const renderedView = mountPanel([EMPTY_BAR, provenValue], memorySession())
    assert.equal(textOf(badgeOf(tabOf(renderedView, 'missions'))), String(openedItems))
  } finally {
    globalThis.fetch = realFetch
    globalThis.setInterval = realSetInterval
  }
})

test('the explicit Refresh keeps the Missions digit during the reread', async () => {
  const realFetch = globalThis.fetch
  const openedItems = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const provenValue = { loading: false, count: openedItems, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  // Given an already proven list, its digit displayed, and the view Refresh
  const beforeCall = mountPanel([EMPTY_BAR, provenValue, 'missions'], memorySession())
  assert.equal(textOf(badgeOf(tabOf(beforeCall, 'missions'))), String(openedItems))
  const { api, ctx, registered, setters } = load(undefined, [EMPTY_BAR, provenValue, 'missions'], memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }) })
    setters.length = 0
    // When the explicit Refresh rereads the list
    await findAll(tree, 'MissionsView')[0].props.onRefresh()
    // Then the loading state stays proven, and the badge does not go through the loader again
    const whileValue = setters.filter((next) => typeof next === 'function').map((update) => update(provenValue)).find((next) => next.loading === true)
    assert.ok(whileValue, 'the reread goes through the loading state')
    assert.equal(whileValue.count, openedItems)
    const inProgressValue = mountPanel([EMPTY_BAR, whileValue, 'missions'], memorySession())
    assert.equal(textOf(badgeOf(tabOf(inProgressValue, 'missions'))), String(openedItems))
    assert.equal(pendingBadge(tabOf(inProgressValue, 'missions')), undefined)
    assert.ok(publishedViews(setters, provenValue).some((next) => next.count === openedItems && next.missions.length === DASH_MISSIONS.length))
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the silent tick rereads the list without un-proving the Missions count', async () => {
  const realFetch = globalThis.fetch
  const realSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 1 }
  const openedItems = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const provenValue = { loading: false, count: openedItems, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered, effects, setters } = load(undefined, [EMPTY_BAR, provenValue, 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  // Given an already proven list and the armed tick
  effects.find((effect) => String(effect.fn).includes('REFRESH_MS')).fn()
  try {
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }) })
    setters.length = 0
    // When the tick rereads the list silently
    tick()
    // Then no loading state is published, and the answer extends the proven count
    assert.equal(setters.length, 0)
    await new Promise((done) => setTimeout(done, 0))
    const afterCall = publishedViews(setters, provenValue).find((next) => next.count === openedItems && next.missions.length === DASH_MISSIONS.length)
    assert.ok(afterCall, 'the whole answer extends the proven count')
    const renderedView = mountPanel([EMPTY_BAR, afterCall], memorySession())
    assert.equal(textOf(badgeOf(tabOf(renderedView, 'missions'))), String(openedItems))
    assert.equal(pendingBadge(tabOf(renderedView, 'missions')), undefined)
  } finally {
    globalThis.fetch = realFetch
    globalThis.setInterval = realSetInterval
  }
})

test('a partial reread leaves the already proven Missions digit', async () => {
  const realFetch = globalThis.fetch
  const realSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 1 }
  const openedItems = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const provenValue = { loading: false, count: openedItems, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered, effects, setters } = load(undefined, [EMPTY_BAR, provenValue, 'missions'], memorySession())
  api.apply(ctx)
  registered.main({})
  // Given an already proven list and a reread that comes back partial
  effects.find((effect) => String(effect.fn).includes('REFRESH_MS')).fn()
  try {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ missions: [DASH_MISSIONS[0]], errors: [{ project: 'core', message: 'open missions: boom' }] }),
    })
    setters.length = 0
    // When the silent tick rereads the list
    tick()
    await new Promise((done) => setTimeout(done, 0))
    // Then the partial answer leaves the published count and the digit badge
    const partielle = publishedViews(setters, provenValue).find((next) => next.errors.length > 0)
    assert.ok(partielle, 'the partial answer is published with its errors')
    assert.equal(partielle.count, openedItems)
    const renderedView = mountPanel([EMPTY_BAR, partielle], memorySession())
    assert.equal(textOf(badgeOf(tabOf(renderedView, 'missions'))), String(openedItems))
    assert.equal(pendingBadge(tabOf(renderedView, 'missions')), undefined)
  } finally {
    globalThis.fetch = realFetch
    globalThis.setInterval = realSetInterval
  }
})

test('an explicit Refresh in failure leaves the already proven Missions digit', async () => {
  const realFetch = globalThis.fetch
  const openedItems = DASH_MISSIONS.filter((mission) => mission.state !== 'done').length
  const provenValue = { loading: false, count: openedItems, missions: DASH_MISSIONS, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const { api, ctx, registered, setters } = load(undefined, [EMPTY_BAR, provenValue, 'missions'], memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  try {
    // Given an already proven list, and an explicit Refresh that fails
    globalThis.fetch = async () => { throw new Error('offline') }
    setters.length = 0
    // When the Refresh rereads the list
    await findAll(tree, 'MissionsView')[0].props.onRefresh()
    // Then the failure is published, the proven count stays and the badge stays a digit
    const failureValue = publishedViews(setters, provenValue).find((next) => next.errors.length > 0)
    assert.ok(failureValue, 'the Refresh failure is published')
    assert.equal(failureValue.count, openedItems)
    const failingValue = mountPanel([EMPTY_BAR, failureValue, 'missions'], memorySession())
    assert.equal(textOf(badgeOf(tabOf(failingValue, 'missions'))), String(openedItems))
    assert.equal(pendingBadge(tabOf(failingValue, 'missions')), undefined)
  } finally {
    globalThis.fetch = realFetch
  }
})

/**
 * The panel states for the Done badge: the count lives in the state of
 * the closed view, with its rows and its errors.
 */
function doneCountStates(count, { tab = 'missions', missions = [], errors = [] } = {}) {
  return [
    EMPTY_BAR,
    openView(DASH_MISSIONS),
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

/** The Done tab badge, as the bar renders it. */
function doneBadge(tree) {
  const renderedButton = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-done')
  const span = badgeOf(renderedButton)
  return span === undefined ? undefined : textOf(span)
}

/** The Done count reader, found by the route it calls. */
function doneReader(effects) {
  for (const effect of effects) {
    const dep = (effect.deps ?? []).find((item) => typeof item === 'function' && String(item).includes('DONE_COUNT_URL'))
    if (dep) return dep
  }
  return null
}

test('the Done tab carries the count read on mount, without opening its rows', () => {
  // The published count shows on the bar, the tab left closed.
  const twoPanels = mountPanel(doneCountStates(2), memorySession())
  assert.equal(findAll(twoPanels, 'MissionsView').length, 1, 'the Done tab stays closed')
  assert.equal(doneBadge(twoPanels), '2')

  // Zero is a proven count: it shows, it is not erased.
  assert.equal(doneBadge(mountPanel(doneCountStates(0), memorySession())), '0')

  // No number yet: the pending badge carries the theme loader,
  // never a 0 that nothing proves.
  const waitingBadge = mountPanel(doneCountStates(null), memorySession())
  assert.equal(doneBadge(waitingBadge), '', 'no digit before the first answer')
  const renderedButton = findAll(waitingBadge, 'button').find((node) => node.props.id === 'missions-tab-done')
  const loader = pendingBadge(renderedButton)
  assert.equal(loader.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(loader.props.title, 'Loading…')
  assert.equal(findAll(pendingBadge(renderTree(renderedButton)), 'svg').length, 1, 'the pending badge carries the theme drawing')

  // The badge does not invent a count: the closed view alone carries it, and the
  // loader draws only while that count is `null`.
  assert.match(SOURCE, /if \(entry\.badge === 'done'\) return typeof doneView\.count === 'number' \? \{ count: doneView\.count \} : \{ loading: true \}/)
})

test('the Done count is read on mount, on its route, without paying the closed rows', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const targetNode = String(url)
    recordedCalls.push(targetNode)
    if (targetNode === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 2, errors: [] }) }
    if (targetNode === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 4 }) }
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { api, ctx, registered, effects, setters } = load(undefined, doneCountStates(null), memorySession())
    api.apply(ctx)
    registered.main({})
    const mountedView = effects.find((effect) => String(effect.fn).includes('loadDoneCount()'))
    assert.ok(mountedView, 'the Done count is a dependency of the mount effect')
    await mountedView.fn()
    await new Promise((done) => setTimeout(done, 0))

    // A single dedicated route: the mount pays no closed row.
    assert.deepEqual(recordedCalls, ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'])
    assert.equal(recordedCalls.some((url) => url.includes('done=1')), false, 'the mount reads no closed row')

    // The read number is published as is, ready for the badge.
    const publishedFlag = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ count: null }))
      .find((next) => next.count === 2)
    assert.ok(publishedFlag, 'the read count is published in the closed view')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a failed or partial Done count publishes no number, and lights no banner', async () => {
  const realFetch = globalThis.fetch
  const { api, ctx, registered, effects, setters } = load(undefined, doneCountStates(3), memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  const readingState = doneReader(effects)
  assert.ok(readingState, 'the Done count is a dependency of the mount effect')

  try {
    const lectures = [
      async () => { throw new Error('offline') },
      async () => ({ ok: false, status: 500, json: async () => ({ error: 'count failed' }) }),
      async () => ({ ok: true, json: async () => ({ count: 5, errors: [{ project: 'missions', message: 'done missions: boom' }] }) }),
    ]
    for (const answerValue of lectures) {
      globalThis.fetch = (url) => {
        assert.equal(String(url), 'missions/api/done/count')
        return answerValue()
      }
      const beforeCall = setters.length
      await readingState()
      assert.equal(setters.length, beforeCall, 'a failure or a partial count pushes no number')
    }

    // The badge keeps the already proven count, and no count read
    // lights the banner: only the lists carry it.
    assert.equal(doneBadge(tree), '3')
    assert.equal(findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors').length, 0)

    // The complete read publishes, zero included.
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ count: 0, errors: [] }) })
    await readingState()
    const publishedFlag = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ count: 3 }))
      .find((next) => next.count === 0)
    assert.ok(publishedFlag, 'a proven zero is publishable')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('opening Done fixes the badge to the closed rows count, a partial read leaves it', async () => {
  const closed = DASH_MISSIONS.find((mission) => mission.key === 'MIS-6')
  const opened = DASH_MISSIONS.find((mission) => mission.key === 'MIS-1')
  const realFetch = globalThis.fetch

  const { api, ctx, registered, effects, setters } = load(undefined, doneCountStates(9, { tab: 'done' }), memorySession())
  api.apply(ctx)
  registered.main({})
  const openAction = effects.find((effect) => String(effect.fn).includes("if (tab !== 'done')"))
  assert.ok(openAction, 'opening Done pays its read')

  try {
    // The server promises the closed scope: the client counts only the closed
    // rows, and the badge takes their number, not that of the received load.
    globalThis.fetch = async (url) => {
      assert.equal(String(url), 'missions/api/list?done=1')
      return { ok: true, json: async () => ({ missions: [closed, opened], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    await openAction.fn()
    await new Promise((done) => setTimeout(done, 0))
    const complete = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], errors: [], count: 9 }))
      .find((next) => next.count === 1)
    assert.ok(complete, 'a complete read fixes the count to the closed rows')

    // A read that comes back with errors has no count to prove:
    // the one already displayed stays.
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ missions: [closed], errors: [{ project: 'missions', message: 'done missions: boom' }] }),
    })
    await openAction.fn()
    await new Promise((done) => setTimeout(done, 0))
    const partielle = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], errors: [], count: 9 }))
      .find((next) => next.count === 9)
    assert.ok(partielle, 'a partial read leaves the published count')
  } finally {
    globalThis.fetch = realFetch
  }
})

/** The count reader as the panel arms it: a dependency of its mount effect. */
function countReader(effects) {
  for (const effect of effects) {
    const dep = (effect.deps ?? []).find((item) => typeof item === 'function' && String(item).includes('REPOSITORIES_COUNT_URL'))
    if (dep) return dep
  }
  return null
}

test('the count is read on mount, on each tab, and never the scan', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const targetNode = String(url)
    recordedCalls.push(targetNode)
    if (targetNode === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 30 }) }
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    // The read does not wait for the Repositories tab: that is the whole point of the
    // badge. On both tracker tabs, the count leaves once, and the
    // scan — which costs two git calls per repository — not at all.
    for (const tabNode of ['missions', 'done', 'repositories']) {
      recordedCalls.length = 0
      const { api, ctx, registered, effects } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': tabNode }))
      api.apply(ctx)
      registered.main({})
      const mountedView = effects.find((effect) => String(effect.fn).includes('loadRepositoryCount()') && String(effect.fn).includes('loadDoneCount()'))
      assert.ok(mountedView, `the mount reads the count (tab ${tabNode})`)
      mountedView.fn()
      await new Promise((done) => setTimeout(done, 0))
      assert.deepEqual(
        recordedCalls,
        ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count'],
        `tab ${tabNode}: the count once, the scan never`,
      )
      assert.equal(recordedCalls.filter((url) => url === 'missions/api/repositories').length, 0)
    }
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a count failure keeps the badge, with no banner, and the tick retries', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  const realInterval = globalThis.setInterval
  const realClear = globalThis.clearInterval
  const repositoriesTab = (tree) => findAll(tree, 'button').find((button) => button.props.id === 'missions-tab-repositories')
  const badgeNode = (tree) => {
    const span = findAll(repositoriesTab(tree), 'span').find((node) => node.props.className === 'missions-tab-count')
    return span === undefined ? undefined : textOf(span)
  }
  const bannerList = (tree) => findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors')

  const { api, ctx, registered, effects, setters } = load(undefined, repositoriesStates(scanReady(REPO_SCAN), null, 30), memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  assert.equal(badgeNode(tree), '30', 'an already displayed badge starts from the known count')

  const readingState = countReader(effects)
  assert.ok(readingState, 'the count is a dependency of the mount effect')

  try {
    // A failure pushes no count: the badge keeps its own, no 0
    // is displayed, and a badge lights no banner.
    globalThis.fetch = async (url) => { recordedCalls.push(String(url)); throw new Error('offline') }
    const beforeCall = setters.length
    await readingState()
    assert.equal(setters.length, beforeCall, 'a failure pushes no count')
    assert.deepEqual(recordedCalls, ['missions/api/repositories/count'], 'the count is reread, once')
    assert.equal(badgeNode(tree), '30', 'the badge keeps its value')
    assert.equal(bannerList(tree).length, 0, 'a badge lights no banner')

    // The 60 s tick retries, whatever the tab: the interval is armed and
    // its turn is played by hand, as the proof asks.
    let tour = null
    globalThis.setInterval = (callback) => { tour = callback; return 1 }
    globalThis.clearInterval = () => {}
    const tick = effects.find((effect) => String(effect.fn).includes('setInterval'))
    assert.ok(tick, 'the panel arms its 60 s tick')
    const stopTimer = tick.fn()
    assert.equal(typeof stopTimer, 'function', 'the tick unmounts with the panel')

    // The reread succeeds: the count is republished, still without a banner.
    globalThis.fetch = async (url) => {
      recordedCalls.push(String(url))
      if (String(url) === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 31 }) }
      return { ok: true, json: async () => ({ missions: [], errors: [] }) }
    }
    tour()
    await new Promise((done) => setTimeout(done, 0))
    assert.ok(setters.includes(31), 'the tick republishes the read count')
    assert.equal(bannerList(tree).length, 0, 'no banner after a failure then a success')
  } finally {
    globalThis.fetch = realFetch
    globalThis.setInterval = realInterval
    globalThis.clearInterval = realClear
  }

  // The republished value is the one the badge shows.
  const afterCall = load(undefined, repositoriesStates(scanReady(REPO_SCAN), null, 31), memorySession())
  afterCall.api.apply(afterCall.ctx)
  const renderedTree = afterCall.registered.main({})
  assert.equal(badgeNode(renderedTree), '31')
})

test('a first count failure leaves the badge pending, without a zero or a banner', async () => {
  const realFetch = globalThis.fetch
  const repositoriesTab = (tree) => findAll(tree, 'button').find((button) => button.props.id === 'missions-tab-repositories')
  const bannerList = (tree) => findAll(tree, 'div').filter((node) => node.props.className === 'missions-errors')

  // No proven count: the badge carries the loader from the mount.
  const { api, ctx, registered, effects, setters } = load(undefined, repositoriesStates(scanReady(REPO_SCAN), null, null), memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  assert.equal(pendingBadge(repositoriesTab(tree)).props.className, 'missions-tab-count missions-tab-count-loader')
  const readingState = countReader(effects)
  assert.ok(readingState, 'the count is a dependency of the mount effect')

  try {
    // The first failure pushes no number: the badge stays pending,
    // without a 0 and without a banner, until the next tick.
    globalThis.fetch = async () => { throw new Error('offline') }
    const beforeCall = setters.length
    await readingState()
    assert.equal(setters.length, beforeCall, 'a first failure pushes no count')
    const waitingBadge = pendingBadge(repositoriesTab(tree))
    assert.equal(waitingBadge.props.className, 'missions-tab-count missions-tab-count-loader', 'the loader stays until the tick')
    assert.equal(textOf(waitingBadge), '', 'no zero is displayed')
    assert.equal(textOf(repositoriesTab(tree)).includes('0'), false, 'no 0 takes the loader place')
    assert.equal(bannerList(tree).length, 0, 'a badge lights no banner')

    // The proven zero, for its part, is published: the bar renders it as a digit and the loader
    // leaves the badge.
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ count: 0 }) })
    await readingState()
    assert.ok(setters.includes(0), 'a proven zero is published')
    const renderedView = load(undefined, repositoriesStates(scanReady(REPO_SCAN), null, 0), memorySession())
    renderedView.api.apply(renderedView.ctx)
    const renderedTree = renderedView.registered.main({})
    assert.equal(textOf(badgeOf(repositoriesTab(renderedTree))), '0', 'the digit replaces the loader')
    assert.equal(pendingBadge(repositoriesTab(renderedTree)), undefined)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the pending badge takes the digit template and turns', () => {
  // Same badge as the digit — the count class — and the height of its
  // line spacing: the bar does not jump when the number arrives.
  assert.match(rule('.missions-tab-count'), /min-width: 18px/)
  const waitingBadge = rule('.missions-tab-count-loader')
  assert.match(waitingBadge, /display: inline-flex/)
  assert.match(waitingBadge, /height: 1lh/)
  // It turns, and the drawing stays visible when less motion is requested.
  assert.match(rule('.missions-tab-count-loader svg'), /animation: missions-tab-count-spin 1\.1s linear infinite/)
  assert.match(SOURCE, /@keyframes missions-tab-count-spin \{ to \{ transform: rotate\(360deg\); \} \}/)
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{ \.missions-tab-count-loader svg \{ animation: none; \} \}/)
  // The manga ring keeps its 24 px: the pending badge is the same badge.
  const ring = rule('.missions-panel[data-skin="paper"] .missions-tab-count')
  assert.match(ring, /width: 24px/)
  assert.match(ring, /height: 24px/)
})

test('the tab row scrolls rather than cutting a label', () => {
  // A third badge can overflow a narrow panel: the row scrolls,
  // and the scrollbar it would draw stays hidden.
  assert.match(rule('.missions-tabs'), /overflow-x: auto/)
  assert.match(rule('.missions-tabs'), /scrollbar-width: none/)
  assert.match(SOURCE, /\.missions-tabs::-webkit-scrollbar \{ display: none; \}/)
  // The badge gains no rule of its own: it is the Missions one, in
  // both themes.
  assert.match(rule('.missions-tab-count'), /border-radius: 9px/)
  assert.match(rule('.missions-panel[data-skin="paper"] .missions-tab-count'), /background: var\(--skin-accent\)/)
  assert.doesNotMatch(SOURCE, /missions-tab-count--/)
})

/** A named button of the drawer, by its exact label. */
function drawerButton(inner, label) {
  return findAll(inner, 'button').find((node) => textOf(node) === label) ?? null
}

/** A More item in the drawer, by its exact label. */
function itemMore(inner, label) {
  return findAll(inner, 'button').find((node) => (
    node.props.role === 'menuitem'
    && textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label')) === label
  )) ?? null
}

/** The actions bar of the drawer footer. */
function drawerBar(inner) {
  const actions = findAll(inner, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.ok(actions, 'the drawer actions bar is rendered')
  return actions
}

/** The name of the rendered repository rows, in order. */
function repositoryNames(inner) {
  return findAll(inner, 'button')
    .filter((node) => node.props['aria-label'] !== undefined && node.props['data-repository'] !== undefined)
    .map((node) => node.props['data-repository'])
}

/** A cleanup scan: one clean and merged worktree, three ineligible. */
const CLEANUP_SCAN = {
  ...REPO_SCAN,
  count: 5,
  repositories: [
    REPO_SCAN.repositories[0],
    { ...REPO_SCAN.repositories[2], name: 'clean-merged', branch: 'feat/clean', upstream: 'origin/feat/clean', tracking: true, ahead: 0, dirty: 0 },
    { ...REPO_SCAN.repositories[2], name: 'dirty-one', branch: 'feat/dirty', upstream: 'origin/feat/dirty', ahead: 0, dirty: 2 },
    { ...REPO_SCAN.repositories[2], name: 'ahead-two', branch: 'feat/ahead', upstream: 'origin/feat/ahead', ahead: 2, dirty: 0 },
    { ...REPO_SCAN.repositories[2], name: 'never-pushed', branch: 'feat/new', upstream: null, ahead: 0, dirty: 0 },
  ],
}

test('should split the repositories into All, Clones and Worktrees with their counts', () => {
  const { inner } = showRepositories(scanReady(REPO_SCAN))

  // Then the three segments carry the scan's counts, All by default.
  const segments = findAll(inner, 'button').filter((node) => node.props.className === 'missions-segment')
  assert.deepEqual(segments.map(textOf), ['All3', 'Clones2', 'Worktrees1'])
  assert.equal(segments[0].props['aria-pressed'], 'true')
  assert.deepEqual(repositoryNames(inner), ['missions', 'missions-gh20', 'zeta'])
  // The old switch is gone.
  assert.equal(findAll(inner, 'button').some((node) => textOf(node) === 'Show worktrees'), false)
})

test('should show only the chosen kind, and remember nothing in the session', () => {
  const session = memorySession()
  const renderedView = showRepositories(scanReady(REPO_SCAN), null, session)

  // When the Worktrees segment is chosen, the list keeps the worktrees alone.
  const worktrees = findAll(renderedView.inner, 'button').find((node) => textOf(node) === 'Worktrees1')
  worktrees.props.onClick()
  const afterCall = renderedView.rerender()

  assert.deepEqual(repositoryNames(afterCall), ['missions-gh20'])
  assert.equal(findAll(afterCall, 'button').find((node) => textOf(node) === 'Worktrees1').props['aria-pressed'], 'true')
  assert.equal(session.entries.size, 0, 'the segment is not written to the session')

  // And the Clones segment leaves the worktree out.
  const clones = findAll(afterCall, 'button').find((node) => textOf(node) === 'Clones2')
  clones.props.onClick()
  assert.deepEqual(repositoryNames(renderedView.rerender()), ['missions', 'zeta'])
})

test('should count and filter the states of the displayed kind only', () => {
  const renderedView = showRepositories(scanReady(REPO_SCAN))
  const worktrees = findAll(renderedView.inner, 'button').find((node) => textOf(node) === 'Worktrees1')
  worktrees.props.onClick()
  const afterCall = renderedView.rerender()

  // When the state menu opens on the Worktrees segment.
  const select = findAll(afterCall, 'button').find((node) => String(node.props['aria-label'] ?? '').startsWith('Filter by state'))
  assert.ok(select, 'the State menu is rendered')
  select.props.onClick()
  const withMenu = renderedView.rerender()

  // Then the counts are those of the displayed kind, not of the whole scan.
  const option = (state) => findAll(withMenu, 'label').find((node) => node.props['data-state'] === state)
  assert.equal(textOf(option('dirty')), 'Dirty1')
  assert.equal(textOf(option('clean')), 'Clean0')

  // And checking Dirty keeps only that row.
  findAll(option('dirty'), 'input')[0].props.onChange()
  const filtered = renderedView.rerender()
  assert.deepEqual(repositoryNames(filtered), ['missions-gh20'])
})

test('should make each repository row a single opening button, with no gesture in the list', () => {
  const { inner } = showRepositories(scanReady(REPO_SCAN))

  // Then every row, clone or worktree, is one button that opens the drawer.
  const rows = findAll(inner, 'button').filter((node) => node.props['data-repository'] !== undefined)
  assert.deepEqual(rows.map((node) => node.props['data-repository']), ['missions', 'missions-gh20', 'zeta'])
  for (const row of rows) {
    assert.equal(typeof row.props.onClick, 'function')
    assert.match(row.props['aria-label'], /^missions|^zeta/)
  }

  // And no row carries a menu, a menuitem, or one of the three gestures.
  assert.equal(findAll(inner, 'button').some((node) => String(node.props['aria-label'] ?? '').startsWith('Actions for the worktree')), false)
  assert.equal(findAll(inner, 'button').some((node) => node.props.role === 'menuitem'), false)
  const labels = findAll(inner, 'button').map(textOf)
  for (const gesture of ['Push', 'Bring into main', 'Remove worktree']) {
    assert.equal(labels.includes(gesture), false, `${gesture} is no longer in the row`)
  }
  assert.doesNotMatch(SOURCE, /Actions for the worktree|missions-repo-menu|missions-menu--row/)
})

test('should name the three worktree gestures in the drawer, and none on a clone', () => {
  const worktree = REPO_SCAN.repositories[2]

  // Then the worktree's bar names Push and Bring into main, and More carries
  // Remove worktree last, in danger.
  const { inner } = repositoryDrawer(worktree, { moreOpen: true })
  const bar = drawerBar(inner)
  assert.deepEqual(
    findAll(bar, 'button').filter((node) => node.props.role !== 'menuitem').map(textOf),
    ['Resolve conflicts', 'Push', 'Bring into main', 'More'],
  )
  const items = findAll(inner, 'button').filter((node) => node.props.role === 'menuitem')
  const remove = itemMore(inner, 'Remove worktree')
  assert.ok(remove, 'the removal is in More')
  assert.match(remove.props.className, /missions-menu-item--danger/)
  assert.equal(items.at(-1), remove, 'the removal is the last item')

  // And a clone carries none of the three.
  const clone = repositoryDrawer(REPO_SCAN.repositories[1], { moreOpen: true })
  assert.equal(drawerButton(clone.inner, 'Push'), null)
  assert.equal(drawerButton(clone.inner, 'Bring into main'), null)
  assert.equal(itemMore(clone.inner, 'Remove worktree'), null)
})

test('should confirm a worktree removal once, then close the drawer and read the scan again', async () => {
  const spy = usageSpy()
  try {
    const renderedView = repositoryDrawer(REPO_SCAN.repositories[2], { moreOpen: true })
    itemMore(renderedView.inner, 'Remove worktree').props.onClick()

    // Then the modal names the folder, the branch kept and the danger.
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue.inner, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog)
    assert.match(textOf(dialog), /missions-gh20/)
    assert.match(textOf(dialog), /gh-20-hover/)
    assert.match(textOf(dialog), /branch gh-20-hover is kept/)

    // When the modal confirms, one POST removes the folder and the scan reloads.
    spy.recordedCalls.length = 0
    findAll(dialog, 'button').find((node) => textOf(node) === 'Remove worktree').props.onClick()
    await nextTurn()

    const posts = spy.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/remove')
    assert.equal(posts.length, 1, 'a single POST')
    assert.equal(posts[0].method, 'POST')
    assert.deepEqual(posts[0].body, { name: 'missions-gh20' })
    assert.deepEqual(
      spy.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage').map((recordedCall) => recordedCall.body),
      [{ element: 'repository.action', detail: 'remove' }, { element: 'repository.remove', detail: 'missions-gh20' }],
    )
    // Then the drawer of the gone folder closes, and the panel bumps the scan.
    assert.equal(renderedView.rerender().node, null, 'the drawer of the removed worktree closes')
    assert.ok(renderedView.setters.some((value) => typeof value === 'function' && value(0) === 1), 'the list is reread')
  } finally {
    spy.restore()
  }
})

test('should bring a worktree into main after one modal, and keep a partial switch open', async () => {
  const recordedCalls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    recordedCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (String(url) === 'missions/api/usage') return { ok: true, status: 200, json: async () => ({}) }
    return {
      ok: true,
      status: 200,
      json: async () => ({ branch: 'gh-20-hover', main: { name: 'missions' }, removed: false, reason: 'held by git' }),
    }
  }
  try {
    const renderedView = repositoryDrawer(REPO_SCAN.repositories[2])
    drawerButton(renderedView.inner, 'Bring into main').props.onClick()

    const withValue = renderedView.rerender()
    const dialog = findAll(withValue.inner, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog)
    assert.match(textOf(dialog), /missions/)
    assert.match(textOf(dialog), /gh-20-hover/)

    recordedCalls.length = 0
    findAll(dialog, 'button').find((node) => textOf(node) === 'Bring into main').props.onClick()
    await nextTurn()

    const posts = recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/adopt')
    assert.equal(posts.length, 1, 'a single switch POST')
    assert.deepEqual(posts[0].body, { name: 'missions-gh20' })
    assert.deepEqual(
      recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage').map((recordedCall) => recordedCall.body),
      [{ element: 'repository.action', detail: 'adopt' }, { element: 'repository.adopt', detail: 'missions-gh20' }],
    )

    // Then the partial switch keeps the drawer open with the host's reason,
    // and the detail is read again with the scan.
    const final = renderedView.rerender()
    assert.ok(final.node, 'the partial switch keeps the drawer open')
    const banner = findAll(final.inner, 'div').find((node) => String(node.props.className ?? '').includes('missions-repos-gesture is-partial'))
    assert.ok(banner)
    assert.match(textOf(banner), /held by git/)
    const detailRead = renderedView.effects.filter((effect) => Array.isArray(effect.deps)
      && effect.deps.length === 2
      && effect.deps[0] === 'missions-gh20').at(-1)
    assert.ok(detailRead, 'the detail is reread')
    assert.equal(typeof detailRead.deps[1], 'function', 'the reread depends on the panel revision')
    assert.ok(renderedView.setters.some((value) => typeof value === 'function' && value(0) === 1), 'the list is reread')
  } finally {
    globalThis.fetch = realValue
  }
})

test('should close the drawer when the switch removes the worktree', async () => {
  const recordedCalls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    recordedCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (String(url) === 'missions/api/usage') return { ok: true, status: 200, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ branch: 'gh-20-hover', main: { name: 'missions' }, removed: true }) }
  }
  try {
    const renderedView = repositoryDrawer(REPO_SCAN.repositories[2])
    drawerButton(renderedView.inner, 'Bring into main').props.onClick()
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue.inner, 'div').find((node) => node.props.className === 'missions-confirm')
    findAll(dialog, 'button').find((node) => textOf(node) === 'Bring into main').props.onClick()
    await nextTurn()

    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/adopt').length, 1)
    assert.equal(renderedView.rerender().node, null, 'the complete switch closes the drawer')
  } finally {
    globalThis.fetch = realValue
  }
})

test('should ask a second yes before deleting ignored entries with the folder', async () => {
  const realValue = globalThis.fetch
  let posts = 0
  const recordedCalls = []
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === 'missions/api/usage') return { ok: true, status: 200, json: async () => ({}) }
    recordedCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    posts += 1
    if (posts === 1) return { ok: false, status: 409, json: async () => ({ error: 'ignored entries', ignored: true, files: ['.env'] }) }
    return { ok: true, status: 200, json: async () => ({ removed: true }) }
  }
  try {
    const renderedView = repositoryDrawer(REPO_SCAN.repositories[2], { moreOpen: true })
    itemMore(renderedView.inner, 'Remove worktree').props.onClick()
    const withValue = renderedView.rerender()
    findAll(withValue.inner, 'button').find((node) => textOf(node) === 'Remove worktree').props.onClick()
    await nextTurn()

    // Then a second yes names the ignored entry and sends acceptIgnored.
    const second = renderedView.rerender()
    const dialog = findAll(second.inner, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog, 'the second yes has its modal')
    assert.match(textOf(dialog), /\.env/)
    findAll(dialog, 'button').find((node) => textOf(node) === 'Remove them too').props.onClick()
    await nextTurn()

    const acceptedFlag = recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/remove')
    assert.equal(acceptedFlag.length, 2, 'a single extra POST')
    assert.equal(acceptedFlag.at(-1).body.acceptIgnored, true)
    assert.equal(renderedView.rerender().node, null, 'the drawer closes after the second yes')
  } finally {
    globalThis.fetch = realValue
  }
})

test('should push a worktree branch from the drawer without a modal, and disarm main and a detached HEAD', async () => {
  const scan = {
    ...REPO_SCAN,
    repositories: [
      REPO_SCAN.repositories[0],
      REPO_SCAN.repositories[2],
      { ...REPO_SCAN.repositories[2], name: 'on-main', branch: 'main', upstream: 'origin/main' },
      { ...REPO_SCAN.repositories[2], name: 'detached-one', branch: null, detached: true, upstream: null },
    ],
  }
  const recordedCalls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    recordedCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    return { ok: true, status: 200, json: async () => ({ pushed: true, branch: 'gh-20-hover', upstream: 'origin/gh-20-hover' }) }
  }
  try {
    // Then main and a detached HEAD are disarmed with their reason in the title,
    // and a click on a disarmed button sends nothing.
    for (const [repository, reason] of [
      [scan.repositories[2], /main is never pushed/],
      [scan.repositories[3], /detached HEAD/],
    ]) {
      const renderedView = repositoryDrawer(repository)
      const push = drawerButton(renderedView.inner, 'Push')
      assert.equal(push.props.disabled, true)
      assert.match(push.props.title, reason)
      push.props.onClick()
      await nextTurn()
    }
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/push').length, 0)

    // When an ordinary branch is pushed twice in one tick, one request leaves.
    recordedCalls.length = 0
    const renderedView = repositoryDrawer(scan.repositories[1])
    const push = drawerButton(renderedView.inner, 'Push')
    push.props.onClick()
    push.props.onClick()
    await nextTurn()

    const posts = recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/push')
    assert.equal(posts.length, 1, 'a double click produces a single POST')
    assert.deepEqual(posts[0].body, { name: 'missions-gh20' })
    assert.deepEqual(
      recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage').map((recordedCall) => recordedCall.body),
      [{ element: 'repository.action', detail: 'push' }, { element: 'repository.push', detail: 'missions-gh20' }],
    )

    // Then no modal opened, and the drawer says what git did.
    const final = renderedView.rerender()
    assert.equal(findAll(final.inner, 'div').some((node) => node.props.className === 'missions-confirm'), false)
    const banner = findAll(final.inner, 'div').find((node) => String(node.props.className ?? '').includes('missions-repos-gesture'))
    assert.match(textOf(banner), /Pushed gh-20-hover to origin\/gh-20-hover\./)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should clean up only the clean, merged worktrees, keeping their branches', async () => {
  const spy = usageSpy()
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === 'missions/api/usage') return { ok: true, status: 200, json: async () => ({}) }
    spy.recordedCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    return { ok: true, status: 200, json: async () => ({ removed: true }) }
  }
  try {
    const renderedView = showRepositories(scanReady(CLEANUP_SCAN))
    const cleanup = findAll(renderedView.inner, 'button').find((node) => textOf(node).startsWith('Clean up'))
    assert.equal(textOf(cleanup), 'Clean up (1)', 'a single worktree is eligible')

    // When Clean up is clicked, the modal lists the eligible worktree only.
    cleanup.props.onClick()
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog)
    assert.match(textOf(dialog), /clean-merged/)
    assert.doesNotMatch(textOf(dialog), /dirty-one/)
    assert.doesNotMatch(textOf(dialog), /ahead-two/)
    assert.match(textOf(dialog), /branches are kept/i)

    // Then the confirm removes each eligible checkout, one POST each.
    findAll(dialog, 'button').find((node) => textOf(node) === 'Clean up 1').props.onClick()
    await nextTurn()
    const posts = spy.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/remove')
    assert.deepEqual(posts.map((post) => post.body), [{ name: 'clean-merged' }])
  } finally {
    globalThis.fetch = realValue
  }
})

test('should disable Clean up when no worktree is provably clean and merged', () => {
  const { inner } = showRepositories(scanReady(REPO_SCAN))
  const cleanup = findAll(inner, 'button').find((node) => textOf(node).startsWith('Clean up'))
  assert.equal(textOf(cleanup), 'Clean up')
  assert.equal(cleanup.props.disabled, true)
})

test('should say an empty kind instead of falling back to the other one', () => {
  const unSeul = {
    ...REPO_SCAN,
    count: 1,
    repositories: [REPO_SCAN.repositories[0]],
  }
  const renderedView = showRepositories(scanReady(unSeul))
  const worktrees = findAll(renderedView.inner, 'button').find((node) => textOf(node) === 'Worktrees0')
  worktrees.props.onClick()
  const afterCall = renderedView.rerender()

  assert.equal(repositoryNames(afterCall).length, 0)
  assert.match(textOf(afterCall), /No worktree in the workspace root\./)
  assert.doesNotMatch(textOf(afterCall), /Show worktrees/)
})

test('should keep a scan error and an empty root as their own banners', () => {
  const errorNode = showRepositories({ loading: false, data: null, error: 'permission denied' })
  assert.match(textOf(errorNode.inner), /The scan failed\. permission denied/)

  const emptyValue = showRepositories(scanReady({ ...REPO_SCAN, count: 0, repositories: [] }))
  assert.match(textOf(emptyValue.inner), /No repository in the workspace root\./)
})

test('should keep the host refusal as the drawer banner, word for word', async () => {
  const realValue = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'the worktree is dirty' }) })
  try {
    const renderedView = repositoryDrawer(REPO_SCAN.repositories[2], { moreOpen: true })
    itemMore(renderedView.inner, 'Remove worktree').props.onClick()
    const withValue = renderedView.rerender()
    findAll(withValue.inner, 'button').find((node) => textOf(node) === 'Remove worktree').props.onClick()
    await nextTurn()

    // Then the banner carries the host's own sentence, and the drawer stays open.
    const final = renderedView.rerender()
    assert.ok(final.node)
    const banner = findAll(final.inner, 'div').find((node) => String(node.props.className ?? '').includes('missions-repos-gesture is-error'))
    assert.ok(banner)
    assert.match(textOf(banner), /Not removed: the worktree is dirty/)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should name each ending of a push in the drawer banner', async () => {
  const realValue = globalThis.fetch
  const cases = [
    [{ pushed: false, upToDate: false, behind: 2 }, /Nothing to push: gh-20-hover is behind origin by 2 commits\./],
    [{ pushed: false, upToDate: true }, /Nothing to push: gh-20-hover is up to date with origin\./],
    [{ pushed: true, forced: true, branch: 'gh-20-hover', upstream: 'origin/gh-20-hover' }, /Pushed gh-20-hover to origin\/gh-20-hover \(force-with-lease\)\./],
  ]
  try {
    for (const [body, expected] of cases) {
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => body })
      const renderedView = repositoryDrawer(REPO_SCAN.repositories[2])
      drawerButton(renderedView.inner, 'Push').props.onClick()
      await nextTurn()
      const final = renderedView.rerender()
      const banner = findAll(final.inner, 'div').find((node) => String(node.props.className ?? '').includes('missions-repos-gesture'))
      assert.match(textOf(banner), expected)
    }
  } finally {
    globalThis.fetch = realValue
  }
})

test('should cancel a worktree removal without writing or counting it', () => {
  const spy = usageSpy()
  try {
    const renderedView = repositoryDrawer(REPO_SCAN.repositories[2], { moreOpen: true })
    itemMore(renderedView.inner, 'Remove worktree').props.onClick()
    const withValue = renderedView.rerender()
    findAll(withValue.inner, 'button').find((node) => textOf(node) === 'Cancel').props.onClick()

    // Then the modal is gone, no POST left, and nothing was counted.
    spy.noGesture('cancel counts nothing')
    assert.equal(spy.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/repositories/remove').length, 0)
  } finally {
    spy.restore()
  }
})

test('should lock the whole repositories tab while a gesture runs', async () => {
  // Given a gesture running in the panel: the drawer's other actions are out.
  const { inner } = repositoryDrawer(REPO_SCAN.repositories[2], { busy: true, moreOpen: true })
  assert.equal(conflictsButton(inner).props.disabled, true)
  assert.equal(drawerButton(inner, 'Push').props.disabled, true)
  assert.equal(drawerButton(inner, 'Bring into main').props.disabled, true)
  assert.equal(itemMore(inner, 'Squash the mission branch into one commit').props.disabled, true)
  assert.equal(itemMore(inner, 'Remove worktree').props.disabled, true)

  // And a click on a disarmed action sends nothing.
  const spy = usageSpy()
  try {
    drawerButton(inner, 'Push').props.onClick()
    await nextTurn()
    spy.noGesture('a disarmed gesture emits nothing')
  } finally {
    spy.restore()
  }

  // The tab's own cleanup is disabled by the same lock.
  const { api, ctx, registered } = load(undefined, repositoriesStates(scanReady(CLEANUP_SCAN), null, null, true), memorySession())
  api.apply(ctx)
  const view = renderTree(findAll(registered.main({}), 'RepositoriesView')[0])
  const cleanup = findAll(view, 'button').find((node) => textOf(node).startsWith('Clean up'))
  assert.equal(cleanup.props.disabled, true)
})

test('should close the open drawer when its worktree is removed', () => {
  const repository = REPO_SCAN.repositories[2]
  const renderedView = showRepositories(scanReady(REPO_SCAN), repository)
  const view = findAll(renderedView.tree, 'RepositoriesView')[0]
  assert.ok(view)

  // The panel's callback closes the drawer of the removed checkout.
  view.props.onRemoved(repository)
  assert.ok(renderedView.setters.includes(null))
})

test('should open the worktrees tab with one counted gesture and show the loader first', () => {
  const spy = usageSpy()
  try {
    const repository = REPO_SCAN.repositories[1]
    const { inner } = repositoryDrawer(repository)
    const tab = findAll(inner, 'button').find((node) => textOf(node) === 'Worktrees')
    assert.ok(tab)
    tab.props.onClick()
    spy.gestureEntry('repository.tab.worktrees')

    // The first frame of the section is the loader, never a false empty state.
    const openNode = repositoryDrawer(repository, { section: 'worktrees' }).inner
    assert.equal(findAll(openNode, 'div').some((node) => node.props.className === 'missions-loader'), true)
    assert.doesNotMatch(textOf(openNode), /No worktree of this repository/)
  } finally {
    spy.restore()
  }
})

test('should name every pair and every linked checkout when closing a split mission', async () => {
  const mission = {
    ...MISSION,
    repo: '~/projects/missions',
    state: 'ready-for-prod',
    branches: [
      { branch: 'fix/mis-42-p1', base: 'main' },
      { branch: 'fix/mis-42', base: 'fix/mis-42-p1' },
    ],
    updatedAt: MISSION.updated,
  }
  const realValue = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      repositories: [
        { kind: 'worktree', name: 'wt-p1', branch: 'fix/mis-42-p1', path: '/w/wt-p1' },
        { kind: 'worktree', name: 'wt-p2', branch: 'fix/mis-42', path: '/w/wt-p2' },
        { kind: 'worktree', name: 'other', branch: 'feat/other', path: '/w/other' },
      ],
    }),
  })
  try {
    const renderedView = mountDrawer(mission)
    itemDeMore(openMore(renderedView), 'Close the local checkout').props.onClick()
    await nextTurn()
    const withValue = renderedView.rerender()
    const dialog = findAll(withValue, 'div').find((node) => node.props.className === 'missions-confirm')

    // Then the modal names every pair's branch and every linked checkout read.
    assert.match(textOf(dialog), /fix\/mis-42-p1, fix\/mis-42/)
    assert.match(textOf(dialog), /wt-p1/)
    assert.match(textOf(dialog), /wt-p2/)
    assert.doesNotMatch(textOf(dialog), /otherNode/)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should send one pin only when P is pressed twice while the write runs', async () => {
  const recordedCalls = []
  const realValue = globalThis.fetch
  let releaseHandler = null
  globalThis.fetch = (url, init = {}) => new Promise((resolve) => {
    recordedCalls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null })
    releaseHandler = () => resolve({ ok: true, status: 200, json: async () => ({}) })
  })
  const keydown = []
  const realDoc = globalThis.document.addEventListener
  globalThis.document.addEventListener = (type, fn) => { if (type === 'keydown') keydown.push(fn) }
  try {
    const renderedView = mountDrawer(MISSION)
    renderedView.effects.find((entry) => String(entry.fn).includes('runPrimary')).fn()

    keydown[0]({ key: 'p', target: { tagName: 'BODY' }, preventDefault() {} })
    keydown[0]({ key: 'p', target: { tagName: 'BODY' }, preventDefault() {} })
    await nextTurn()
    releaseHandler()
    await nextTurn()

    // Then one pin POST, and one action counted.
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/pin').length, 1)
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage' && recordedCall.body?.element === 'mission.action' && recordedCall.body?.detail === 'pin').length, 1)
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage' && recordedCall.body?.element === 'mission.pin').length, 1)
  } finally {
    globalThis.document.addEventListener = realDoc
    globalThis.fetch = realValue
  }
})

test('should count the kind, the worktree action and the cleanup', async () => {
  const spy = usageSpy()
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === 'missions/api/usage') {
      spy.recordedCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
      return { ok: true, status: 200, json: async () => ({}) }
    }
    spy.recordedCalls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    return { ok: true, status: 200, json: async () => ({}) }
  }
  try {
    const renderedView = showRepositories(scanReady(CLEANUP_SCAN))
    // The segment gesture is counted with the kind it shows.
    findAll(renderedView.inner, 'button').find((node) => textOf(node) === 'Worktrees4').props.onClick()
    spy.gestureEntry('repository.kind', 'worktrees')

    // The cleanup is counted with its count.
    const withValue = renderedView.rerender()
    findAll(withValue, 'button').find((node) => textOf(node).startsWith('Clean up')).props.onClick()
    const second = renderedView.rerender()
    findAll(second, 'div').find((node) => node.props.className === 'missions-confirm')
    findAll(second, 'button').find((node) => textOf(node) === 'Clean up 1').props.onClick()
    await nextTurn()
    spy.gestureEntry('repository.cleanup', '1')
  } finally {
    globalThis.fetch = realValue
  }
})

function drawerView(states) {
  const { api, ctx, registered, setters, effects } = load(undefined, states, memorySession())
  api.apply(ctx)
  const tree = registered.main({})
  const node = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(node, 'the drawer of the chosen repository is mounted')
  return { tree, node, inner: renderTree(node), setters, effects }
}

test('History shows a page, the branch total, and loads the next', async () => {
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
      { sha: 'a1b2c3d', date: REPO_NOW - 60 * 1000, subject: 'MIS-116: add the tab' },
      { sha: '5de99bc', date: REPO_NOW - 26 * HOUR, subject: 'MIS-114: stack the labels' },
    ], true),
  }
  const { inner } = drawerView([
    ...repositoriesStates(scanReady(detail), repository),
    'history', history, null,
  ])

  const select = findAll(inner, 'select')[0]
  assert.deepEqual(findAll(inner, 'option').map((option) => option.props.value), ['main', 'feat/mis-116'])
  assert.equal(select.props.value, 'feat/mis-116', 'the selector shows the read branch')
  assert.match(textOf(inner), /3 094 commits on feat\/mis-116/, 'the total carries spaced thousands')
  assert.match(textOf(inner), /a1b2c3d/)
  assert.match(textOf(inner), /MIS-114: stack the labels/)
  assert.equal(findAll(inner, 'li').filter((li) => li.props.className === 'missions-history-commit').length, 2)

  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(String(url))
    return { ok: true, json: async () => page([], false) }
  }
  try {
    // Changing branch starts again from the first page, and says so to the server.
    await select.props.onChange({ target: { value: 'main' } })
    const commits = () => recordedCalls.filter((url) => String(url).includes('repositories/commits'))
    assert.match(commits()[0], /repositories\/commits\?name=missions&skip=0&branch=main/)

    // “Show more” requests the next page of the displayed branch.
    const plus = findAll(inner, 'button').find((button) => textOf(button) === 'Show more')
    assert.ok(plus, 'the page has more')
    await plus.props.onClick()
    assert.match(commits()[1], /skip=2/, 'the next page starts after the two read rows')
    assert.match(commits()[1], /branch=feat%2Fmis-116/, 'the chosen branch is kept')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('switching to History loads the default branch, without imposing one', async () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const { effects } = drawerView([
    ...repositoriesStates(scanReady(detail), repository),
    'history', { loading: false, more: false, data: null, error: null }, null,
  ])

  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(String(url))
    return { ok: true, json: async () => ({ branch: 'main', branches: ['main'], commits: [], hasMore: false, total: 0 }) }
  }
  try {
    const readingState = effects.find((effect) => Array.isArray(effect.deps) && effect.deps[0] === 'history' && effect.deps[1] === repository.name)
    assert.ok(readingState, 'an effect reads History on opening')
    readingState.fn()
    await new Promise((done) => setImmediate(done))
  } finally {
    globalThis.fetch = realFetch
  }

  assert.match(recordedCalls[0], /repositories\/commits\?name=missions&skip=0$/, 'the first page, with no imposed branch')
})

test('Show more adds the next page instead of replacing it', async () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const page = (commits, hasMore) => ({ branch: 'main', branches: ['main'], total: 3, hasMore, commits })
  const history = {
    loading: false, more: false, error: null,
    data: page([
      { sha: 'a1b2c3d', date: REPO_NOW, subject: 'MIS-1: un' },
      { sha: '5de99bc', date: REPO_NOW, subject: 'MIS-2: two' },
    ], true),
  }
  const { inner, setters } = drawerView([
    ...repositoriesStates(scanReady(detail), repository),
    'history', history, null,
  ])

  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => page([{ sha: 'fffffff', date: REPO_NOW, subject: 'MIS-3: three' }], false),
  })
  try {
    const plus = findAll(inner, 'button').find((button) => textOf(button) === 'Show more')
    await plus.props.onClick()
  } finally {
    globalThis.fetch = realFetch
  }

  // During the read, the displayed page stays under the selector: it does not
  // disappear under the cursor that just asked for the rest.
  const whileValue = setters[0](history)
  assert.equal(whileValue.more, true)
  assert.equal(whileValue.data, history.data)

  // On arrival, the received page is added to the one we had.
  const afterCall = setters[1]({ ...history, loading: true, more: true })
  assert.equal(afterCall.loading, false)
  assert.equal(afterCall.more, false)
  assert.deepEqual(afterCall.data.commits.map((commit) => commit.sha), ['a1b2c3d', '5de99bc', 'fffffff'])
  assert.equal(afterCall.data.hasMore, false, 'the last page says so')
})

test('a History failure is a banner, not an endless load', () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const { inner } = drawerView([
    ...repositoriesStates(scanReady(detail), repository),
    'history', { loading: false, more: false, data: null, error: 'no local branch to read' }, null,
  ])

  // The first read failed: nothing to show, but the failure is said — the
  // selector no longer waits for a read that will never come.
  const bannerNode = findAll(inner, 'div').find((div) => div.props.className === 'missions-repos-error')
  assert.ok(bannerNode, 'the failure is visible')
  assert.equal(bannerNode.props.role, 'alert')
  assert.match(textOf(bannerNode), /no local branch to read/)
  assert.doesNotMatch(textOf(inner), /Reading branches…/, 'the selector no longer reads indefinitely')
  assert.doesNotMatch(textOf(inner), /Loading…/, 'no endless load under the banner')
})

test('the drawer tabs toggle, and another repository brings back Details', () => {
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  const { inner, setters, effects } = drawerView([
    ...repositoriesStates(scanReady(detail), repository),
    'details', null, null,
  ])

  const tabNode = findAll(inner, 'button').find((button) => textOf(button) === 'History')
  tabNode.props.onClick()
  assert.equal(setters.at(-1), 'history', 'the chosen tab becomes the section')

  // The reset depends only on the name, and opens Details.
  const remise = effects.find((effect) => Array.isArray(effect.deps) && effect.deps.length === 1 && effect.deps[0] === repository.name)
  assert.ok(remise, 'an effect listens for the repository change')
  remise.fn()
  assert.equal(setters.at(-1), 'details', 'another repository reopens the drawer on Details')
})

/**
 * A test server: deletion and send answer from the given queue,
 * the usage record with an empty success. The calls are kept with their body.
 */
test('should keep the repository drawer sections Details, Worktrees and History', () => {
  const repository = REPO_SCAN.repositories[1]
  const worktree = { ...REPO_SCAN.repositories[2], name: 'missions-gh20', main: { name: 'missions', path: repository.path } }
  const { inner } = repositoryDrawer(repository, {
    section: 'worktrees',
    worktrees: { loading: false, error: null, data: [worktree] },
  })

  // Then the tab is there, selected when its section is the open one.
  const tabs = findAll(inner, 'button').filter((node) => node.props.className === 'missions-repo-tab')
  assert.deepEqual(tabs.map(textOf), ['Details', 'Worktrees', 'History'])
  assert.equal(tabs[1].props['aria-selected'], 'true')

  // And the section lists the linked checkout with its branch, state and path.
  const panel = findAll(inner, 'section').find((node) => node.props['aria-label'] === 'Linked worktrees')
  assert.ok(panel)
  assert.match(textOf(panel), /missions-gh20/)
  assert.match(textOf(panel), /gh-20-hover/)
  assert.match(textOf(panel), /\/Users\/me\/projects\/missions-gh20/)

  // The read is the existing workspace scan, not a new route.
  assert.match(SOURCE, /readRoute\(REPOSITORIES_URL\)/)
  assert.match(SOURCE, /row\?\.main\?\.name === repository\.name \|\| row\?\.main\?\.path === repository\.path/)
})

test('a row click opens the drawer, the cross and Escape close it', () => {
  const repository = REPO_SCAN.repositories[1]
  const { tree, inner, effects, setters } = showRepositories(scanReady(REPO_SCAN), repository, memorySession())

  // The row is a button, not a drawing of a button: its handler sets the
  // repository to the panel selector, and the tab change sets it back to `null`.
  const rowsList = findAll(inner, 'button').filter((button) => button.props['data-repository'] !== undefined)
  assert.equal(rowsList.length, 3)
  rowsList[0].props.onClick()
  assert.deepEqual(setters.slice(-1), [repository], 'a row click opens this repository')

  const drawerView = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(drawerView, 'the drawer of the chosen repository is mounted')
  const closeControl = findAll(renderTree(drawerView), 'button')
    .find((button) => button.props.className === 'missions-drawer-close')
  assert.ok(closeControl, 'the drawer has its cross')
  closeControl.props.onClick()
  assert.deepEqual(setters.slice(-1), [null], 'the cross closes the drawer')

  // Escape is a real key: the drawer arms it on mount, removes it on
  // leaving, and only `Escape` triggers the close.
  const listenerList = new Map()
  const fakeDocument = {
    addEventListener: (type, callback) => { listenerList.set(type, callback) },
    removeEventListener: (type) => { listenerList.delete(type) },
  }
  const realDocument = globalThis.document
  globalThis.document = fakeDocument
  try {
    const keyValue = effects.find((effect) => /addEventListener\('keydown'/.test(String(effect.fn)) && /onClose\(\)/.test(String(effect.fn)))
    assert.ok(keyValue, 'the drawer arms Escape on mount')
    const beforeCall = setters.length
    const removeValue = keyValue.fn()
    assert.equal(typeof removeValue, 'function', 'the drawer returns its unsubscribe')
    listenerList.get('keydown')({ key: 'Escape' })
    assert.equal(setters.length, beforeCall + 1, 'Escape goes through the selector')
    assert.deepEqual(setters.slice(-1), [null], 'Escape closes the drawer')
    removeValue()
    assert.equal(listenerList.has('keydown'), false, 'the key does not survive the drawer')
  } finally {
    if (realDocument === undefined) delete globalThis.document
    else globalThis.document = realDocument
  }
})

test('the Repositories tab has its grid and its two themes', () => {
  assert.match(rule('.missions-repo-grid'), /grid-template-columns/)
  assert.match(rule('.missions-repo-grid'), /minmax\(0, 1\.55fr\)/)
  assert.match(rule('.missions-repo-state[data-dirty="true"]'), /font-weight: 600/)
  assert.match(rule('.missions-repo-state[data-error="true"]'), /#cf222e/)

  // The manga theme does not copy the grid: it dresses it in paper and ink.
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-repo \{/)
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-repo-head \{/)
  // The last commit column yields first when the panel narrows.
  assert.match(SOURCE, /@media \(max-width: 860px\) \{\s+\.missions-repo-grid \{ grid-template-columns: [^}]+\}\s+\.missions-col-commit \{ display: none; \}/)

  // The row no longer carries a menu: no reserved slot, no actions button,
  // no dropdown menu.
  assert.equal(SOURCE.includes('missions-repo-headmain'), false)
  assert.equal(SOURCE.includes('missions-repo-main-slot'), false)
  assert.equal(SOURCE.includes('missions-repo-menu'), false)
  assert.equal(SOURCE.includes('missions-menu--row'), false)
})

/** The drawer of a repository, mounted with the services the panel passes to it. */
function repositoryDrawer(repository, { services = undefined, note = null, moreOpen = false, detail = undefined, section = 'details', worktrees = null, busy = false } = {}) {
  const state = detail ?? scanReady({ ...repository, remote: 'https://github.com/daedalforge/missions.git' })
  const states = [
    ...repositoriesStates(state, repository, null, busy),
    section, null, note, moreOpen, worktrees ?? { loading: false, data: null, error: null },
  ]
  const { api, ctx, registered, setters, effects, queue, resetHooks } = load(undefined, states, memorySession())
  api.apply(ctx)
  const mountPanel = () => {
    const tree = registered.main({})
    return { tree, node: findAll(tree, 'RepositoryDrawer')[0] ?? null }
  }
  const firstPanel = mountPanel()
  assert.ok(firstPanel.node, 'the drawer of the chosen repository is mounted')
  // The real render passes `services` and `workspaceId` to the drawer: the
  // test sets them on the same node.
  const propose = (node) => (services ? { ...node, props: { ...node.props, services, workspaceId: 'w' } } : node)
  const inner = renderTree(propose(firstPanel.node))
  // The same drawer after a click: the setters feed the panel states,
  // and the drawer rereads itself with the revision and the lock they just set.
  const rerender = () => {
    resetHooks()
    queue.length = 0
    queue.push(...states)
    const nextItem = mountPanel()
    return {
      tree: nextItem.tree,
      node: nextItem.node,
      inner: nextItem.node === null ? null : renderTree(propose(nextItem.node)),
    }
  }
  return { tree: firstPanel.tree, node: firstPanel.node, inner, setters, effects, rerender }
}

/**
 * The drawer of a repository, mounted with the detail the test gives it and the
 * services the panel passes to it. `repositoriesStates` provides fifteen states
 * to the panel then the sixteenth to the drawer `detail`; `renderTree` invokes the
 * drawer, so that is where its last four `useState` take the queue.
 */
function squashDrawer(repository, { detail, services = undefined, note = null, moreOpen = true } = {}) {
  const detailState = detail ?? scanReady({ ...repository, remote: 'https://github.com/daedalforge/missions.git' })
  const { api, ctx, registered, setters } = load(
    undefined,
    [...repositoriesStates(detailState, repository), 'details', null, note, moreOpen],
    memorySession(),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const node = findAll(tree, 'RepositoryDrawer')[0]
  assert.ok(node, 'the drawer of the chosen repository is mounted')
  const propose = services ? { ...node, props: { ...node.props, services, workspaceId: 'w' } } : node
  return { inner: renderTree(propose), setters }
}

function conflictsButton(inner) {
  return findAll(inner, 'button').find((node) => node.props['aria-label'] === 'Resolve conflicts') ?? null
}

/** The footer action row: it carries the repository's two gestures. */
function actionsSquash(inner) {
  const actions = findAll(inner, 'div').filter((node) => node.props.className === 'missions-drawer-actions')
  assert.equal(actions.length, 1, 'a single action row')
  return actions[0]
}

function squashButton(inner) {
  const menu = findAll(inner, 'div').find((node) => node.props.role === 'menu')
  const renderedButton = menu === undefined
    ? null
    : findAll(menu, 'button').find((node) => textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label')).startsWith('Squash'))
  assert.ok(renderedButton, 'the squash gesture is in More')
  return renderedButton
}

test('should keep Resolve conflicts named, and primary only on a conflict', () => {
  const repository = REPO_SCAN.repositories[1]
  for (const stateName of REPO_SCAN.repositories) {
    const { inner } = repositoryDrawer(stateName)
    const renderedButton = conflictsButton(inner)
    assert.ok(renderedButton, `the resolve gesture is rendered for ${stateName.name}`)
    assert.equal(textOf(renderedButton), 'Resolve conflicts')
    assert.doesNotMatch(renderedButton.props.className, /missions-action--primary/, 'without a conflict, no primary')
  }

  // With an unmerged entry, the same gesture becomes the drawer's primary.
  const conflit = repositoryDrawer(repository, {
    detail: scanReady({ ...repository, conflict: true, remote: 'https://github.com/daedalforge/missions.git' }),
  })
  assert.match(conflictsButton(conflit.inner).props.className, /missions-action--primary/)

  // The bar keeps the mission drawer's family, and Squash is not in it.
  const footerNode = findAll(conflit.inner, 'div').find((node) => node.props.className === 'missions-drawer-foot')
  assert.ok(footerNode)
  const actions = findAll(footerNode, 'div').find((node) => node.props.className === 'missions-drawer-actions')
  assert.deepEqual(
    findAll(actions, 'button').filter((node) => node.props.role !== 'menuitem').map((node) => textOf(node)),
    ['Resolve conflicts', 'More'],
  )
})

test('a click on “Resolve conflicts” opens the session in the repository workspace', async () => {
  const repository = REPO_SCAN.repositories[1]
  const openedRows = []
  const services = {
    getService: (name) => {
      if (name === 'uiWorkspace') {
        return { startSession: (id, options) => openedRows.push({ id, prompt: options?.prompt }) }
      }
      if (name === 'workspaces') {
        return {
          list: {
            getSnapshot: () => [
              { workspaceId: 'w-zeta', path: '/Users/me/projects/zeta' },
              { workspaceId: 'w-missions', path: repository.path },
            ],
          },
        }
      }
      return null
    },
  }

  const { inner } = repositoryDrawer(repository, { services })
  await conflictsButton(inner).props.onClick()

  assert.equal(openedRows.length, 1, 'one click, one session')
  assert.equal(openedRows[0].id, 'w-missions', 'the id is that of the workspace whose path is the repository')
  assert.match(openedRows[0].prompt, /Path: \/Users\/me\/projects\/missions\./)
  assert.match(openedRows[0].prompt, /Current branch: feat\/mis-116\./)
  assert.match(openedRows[0].prompt, /you never merge the PR/)
  assert.match(openedRows[0].prompt, /you never write on main/)
})

/** The naming controller, attached to the repository workspace: another comes first. */
function servicesNamingRepository(repository) {
  const { services, recordedCalls } = namingServices()
  const otherNode = { workspaceId: 'w-other', path: `${REPO_SCAN.root}/otherNode` }
  return {
    recordedCalls,
    services: {
      getService: (name) => (name === 'workspaces'
        ? { list: { getSnapshot: () => [otherNode, { workspaceId: 'w-repository', path: repository.path }] } }
        : services.getService(name)),
    },
  }
}

test('a click on “Resolve conflicts” creates, names, prefills and opens the repository session', async () => {
  // Given the `missions` repository drawer and a session controller that names
  const repository = REPO_SCAN.repositories[1]
  const { services, recordedCalls } = servicesNamingRepository(repository)
  const { inner } = repositoryDrawer(repository, { services })

  // When the “Resolve conflicts” gesture leaves
  await conflictsButton(inner).props.onClick()

  // Then the session is born in the workspace whose path is the repository, under
  // the repository title, before its draft is set and it is opened
  assert.deepEqual(recordedCalls.created, [{ workspaceId: 'w-repository' }], 'the workspace is chosen by its path')
  assert.deepEqual(recordedCalls.renamed, ['missions - Fix conflicts'])
  assert.deepEqual(recordedCalls.prompted, [repositoryConflictPrompt(repository)])
  assert.deepEqual(recordedCalls.opened, ['s-new'])
  assert.deepEqual(recordedCalls.orderList, ['rename', 'open'], 'the name is set before the opening')
  assert.deepEqual(recordedCalls.startSession, [], 'the naming path replaces startSession')
})

test('the conflict session name follows the repository whose drawer is open', async () => {
  // Given the `zeta` repository drawer, distinct from `missions`
  const repository = REPO_SCAN.repositories[0]
  const { services, recordedCalls } = servicesNamingRepository(repository)
  const { inner } = repositoryDrawer(repository, { services })

  // When the “Resolve conflicts” gesture leaves
  await conflictsButton(inner).props.onClick()

  // Then the title follows the repository name, never a fixed value, and the
  // workspace stays that of this repository
  assert.deepEqual(recordedCalls.created, [{ workspaceId: 'w-repository' }])
  assert.deepEqual(recordedCalls.renamed, ['zeta - Fix conflicts'])
})

test('should put Squash in More, named and blocked by its reading', () => {
  const label = 'Squash the mission branch into one commit'
  const repository = REPO_SCAN.repositories[1]

  // Then an unreadable repository disarms it and says why, still in More.
  const readingState = squashButton(squashDrawer(repository, { detail: { loading: true, data: null, error: null } }).inner)
  assert.equal(readingState.props.disabled, true)
  assert.match(textOf(readingState), /Reading the repository…/)

  const failureValue = squashButton(squashDrawer(repository, { detail: { loading: false, data: null, error: 'fatal: not a git repository' } }).inner)
  assert.equal(failureValue.props.disabled, true)
  assert.match(textOf(failureValue), /The repository could not be read/)

  const detachedValue = squashButton(squashDrawer(repository, { detail: scanReady({ ...repository, detached: true, branch: null, remote: 'x' }) }).inner)
  assert.equal(detachedValue.props.disabled, true)
  assert.match(textOf(detachedValue), /Detached HEAD — no branch to squash/)

  // Then a readable branch unlocks it under its full name.
  const activeItem = squashButton(squashDrawer(repository).inner)
  assert.equal(activeItem.props.disabled, false)
  assert.match(textOf(activeItem), new RegExp(label))
})

test('should open the squash session from More, without sending it', async () => {
  const repository = REPO_SCAN.repositories[1]
  const openedRows = []
  let sentFlag = false
  const services = {
    getService: (name) => {
      if (name === 'uiWorkspace') {
        return { startSession: (id, options) => openedRows.push({ id, prompt: options?.prompt }) }
      }
      if (name === 'workspaces') {
        return {
          list: {
            getSnapshot: () => [
              { workspaceId: 'w-zeta', path: '/Users/me/projects/zeta' },
              { workspaceId: 'w-missions', path: repository.path },
            ],
          },
        }
      }
      if (name === 'sessions') return { create: () => { sentFlag = true; throw new Error('sent') } }
      return null
    },
  }

  const { inner } = squashDrawer(repository, { services })
  await squashButton(inner).props.onClick()

  assert.equal(openedRows.length, 1, 'one click, one session')
  assert.equal(openedRows[0].id, 'w-missions', 'the id is that of the workspace whose path is the repository')
  assert.equal(sentFlag, false, 'the prompt is set in the composer, never sent')
  assert.match(openedRows[0].prompt, /Path: \/Users\/me\/projects\/missions\./)
  assert.match(openedRows[0].prompt, /Current branch: feat\/mis-116\./)
  assert.match(openedRows[0].prompt, /git reset --soft/)
})

test('should say a refused squash session without losing the prompt', async () => {
  const repository = REPO_SCAN.repositories[1]
  const sentItems = []
  const services = {
    getService: (name) => (name === 'uiWorkspace'
      ? { startSession: (id, options) => { sentItems.push(options?.prompt); throw new Error('workspace/not-found') } }
      : null),
  }

  const { inner, setters } = squashDrawer(repository, { services })
  const renderedButton = squashButton(inner)
  await renderedButton.props.onClick()

  assert.ok(setters.includes('Session not opened: workspace/not-found'), 'the failure is said in one line')
  await renderedButton.props.onClick()
  assert.equal(sentItems.length, 2)
  assert.equal(sentItems[0], sentItems[1])

  const afterCall = squashDrawer(repository, { services, note: 'Session not opened: workspace/not-found' })
  assert.match(textOf(afterCall.inner), /Session not opened: workspace\/not-found/)
})

test('should count Squash once, and every worktree action with its name', async () => {
  const spy = usageSpy()
  try {
    const repository = REPO_SCAN.repositories[1]
    const services = {
      getService: (name) => {
        if (name === 'uiWorkspace') return { startSession: () => {} }
        if (name === 'workspaces') return { list: { getSnapshot: () => [{ workspaceId: 'w-missions', path: repository.path }] } }
        return null
      },
    }
    const { inner } = squashDrawer(repository, { services })
    await squashButton(inner).props.onClick()
    assert.deepEqual(
      spy.recordedCalls,
      [
        { url: 'missions/api/usage', method: 'POST', body: { element: 'repository.action', detail: 'squash' } },
        { url: 'missions/api/usage', method: 'POST', body: { element: 'repository.squash' } },
      ],
      'the gesture and its action, once each',
    )
    spy.recordedCalls.length = 0
  } finally {
    spy.restore()
  }
})

test('the conflicts button counts “repository.resolve”, a single POST', async () => {
  const spy = usageSpy()
  try {
    const repository = REPO_SCAN.repositories[1]
    const services = {
      getService: (name) => {
        if (name === 'uiWorkspace') return { startSession: () => {} }
        if (name === 'workspaces') return { list: { getSnapshot: () => [{ workspaceId: 'w-missions', path: repository.path }] } }
        return null
      },
    }
    const { inner } = repositoryDrawer(repository, { services })
    await conflictsButton(inner).props.onClick()
    spy.gestureEntry('repository.resolve')
  } finally {
    spy.restore()
  }
})

function mountClosureDrawer(mission = { ...MISSION, state: 'ready-for-prod', updatedAt: MISSION.updated }) {
  return mountDrawer(mission)
}

function closureButton(tree) {
  return findAll(tree, 'button').find((node) => /close the local checkout/i.test(gestureName(node))) ?? null
}

test('should offer the local checkout only in ready-for-prod, as a More danger', () => {
  // Given every state but ready-for-prod.
  for (const state of ['to-refine', 'ready', 'in-progress', 'in-review', 'done', 'blocked', null]) {
    const renderedView = mountClosureDrawer({ ...MISSION, state, updatedAt: MISSION.updated })
    const more = findAll(renderedView.tree, 'button').find((node) => textOf(node) === 'More')
    if (more === undefined) continue
    assert.equal(itemDeMore(openMore(renderedView), 'Close the local checkout'), null, `no closure in ${state}`)
  }

  // Then ready-for-prod carries it in More, marked as a danger.
  const renderedView = mountClosureDrawer()
  const item = itemDeMore(openMore(renderedView), 'Close the local checkout')
  assert.ok(item)
  assert.match(item.props.className, /missions-menu-item--danger/)
  assert.equal(item.props.disabled, false)
  assert.equal(findAll(renderedView.tree, 'button').some((node) => /close the local checkout/i.test(gestureName(node))), false)

  // And the session lock disarms it instead of hiding it.
  const withoutValue = mountClosureDrawer({ ...MISSION, state: 'ready-for-prod', branch: null, updatedAt: MISSION.updated })
  assert.equal(itemDeMore(openMore(withoutValue), 'Close the local checkout').props.disabled, true)
})

/* Tolgee: the gesture only appears for a project that declares its locales. */

const TRANSLATIONS = {
  locales: ['fr', 'en'],
  languageFile: 'locales/{locale}.json',
  reference: 'fr',
}

/** The Tolgee import button, named by its accessible label. */
function tolgeeButton(tree) {
  return gestureButton(tree, 'Tolgee import')
}

test('should offer the Tolgee import only in More, for a translated mission at work or in review', () => {
  // Given a project that declares its locales.
  const stateList = ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done', null]

  // When each state renders, with and without the declaration.
  for (const state of stateList) {
    const renderedView = mountDrawer({ ...MISSION, state, translations: TRANSLATIONS, updatedAt: MISSION.updated })
    const labels = moreItemsOf(renderedView).map((node) => textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label')))
    const expected = state === 'in-progress' || state === 'in-review'
    assert.equal(labels.includes('Tolgee import'), expected, `Tolgee in ${state}`)
    const withoutValue = mountDrawer({ ...MISSION, state, translations: null, updatedAt: MISSION.updated })
    const noLabelItems = moreItemsOf(withoutValue).map((node) => textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label')))
    assert.equal(noLabelItems.includes('Tolgee import'), false, `no import without locales in ${state}`)
  }
})

test('should import the diff from More and render the report', async () => {
  const calls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null })
    return {
      ok: true,
      status: 200,
      json: async () => ({
        file: 'missions/MIS-42/import-tolgee.xliff',
        keys: [
          { key: 'greet', value: 'Hello', missing: ['en'], occurrences: ['src/a.js:1'] },
          { key: 'bye', value: 'Goodbye', missing: ['en', 'de'], occurrences: ['src/b.js:2'] },
        ],
        untranslated: [],
        warnings: [],
      }),
    }
  }
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'in-progress', translations: TRANSLATIONS, updatedAt: MISSION.updated })
    const tree = openMore(renderedView)
    await itemDeMore(tree, 'Tolgee import').props.onClick()

    // Then the route is posted once with the mission, and the report lists the keys.
    const imports = calls.filter((entry) => entry.url === 'missions/api/tolgee')
    assert.deepEqual(imports, [{ url: 'missions/api/tolgee', method: 'POST', body: { key: 'MIS-42', project: 'missions' } }])
    const afterCall = renderedView.rerender()
    const reportValue = findAll(afterCall, 'p').find((node) => node.props.className === 'missions-tolgee-note')
    assert.ok(reportValue)
    assert.match(textOf(reportValue), /2 missing key\(s\) in en, de/)
    assert.match(textOf(reportValue), /file written to missions\/MIS-42\/import-tolgee\.xliff/)
    const itemList = findAll(afterCall, 'div').find((node) => node.props.className === 'missions-tolgee')
    assert.ok(itemList)
    assert.match(textOf(itemList), /greet/)
    assert.match(textOf(itemList), /missing in en/)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should say when no translation key is missing, without a file', async () => {
  const realValue = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ file: null, keys: [], untranslated: [{ key: 'newKey', occurrences: ['src/a.js:3'] }], warnings: [] }),
  })
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'in-review', translations: TRANSLATIONS, updatedAt: MISSION.updated })
    await itemDeMore(openMore(renderedView), 'Tolgee import').props.onClick()

    const afterCall = renderedView.rerender()
    const note = findAll(afterCall, 'p').find((node) => node.props.className === 'missions-tolgee-note')
    assert.match(textOf(note), /1 key\(s\) without a fr value to write first — no file written\./)
    const itemList = findAll(afterCall, 'div').find((node) => node.props.className === 'missions-tolgee')
    assert.match(textOf(itemList), /To write in fr first/)
    assert.match(textOf(itemList), /newKey/)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should report a refused Tolgee import in an alert', async () => {
  const realValue = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: 'no changed source file on feat/mis-42 against main' }),
  })
  try {
    const renderedView = mountDrawer({ ...MISSION, state: 'in-progress', translations: TRANSLATIONS, updatedAt: MISSION.updated })
    await itemDeMore(openMore(renderedView), 'Tolgee import').props.onClick()

    const afterCall = renderedView.rerender()
    const alertValue = findAll(afterCall, 'p').find((node) => node.props.role === 'alert')
    assert.ok(alertValue)
    assert.match(textOf(alertValue), /^Import Tolgee : no changed source file on feat\/mis-42 against main/)
    assert.equal(findAll(afterCall, 'div').some((node) => node.props.className === 'missions-tolgee'), false)
  } finally {
    globalThis.fetch = realValue
  }
})

test('should wire the Tolgee route, its More item and its report', () => {
  assert.match(SOURCE, /const TOLGEE_URL = 'missions\/api\/tolgee'/)
  assert.match(SOURCE, /label: 'Tolgee import'/)
  assert.match(SOURCE, /body: JSON\.stringify\(\{ key: mission\.key, project: mission\.project \?\? null \}\)/)
  assert.match(SOURCE, /Translation keys of the diff/)
  assert.match(SOURCE, /To write in fr first/)
  assert.match(SOURCE, /missing in \$\{entry\.missing\.join\(', '\)\}/)
  assert.match(SOURCE, /entry\.occurrences \?\? \[\]\)\.join/)
  assert.match(SOURCE, /className: 'missions-tolgee'/)
  assert.match(rule('.missions-tolgee'), /display: grid/)
  assert.match(SOURCE, /mission\.translations && stateInRange\(mission\.state, 'in-progress', 'in-review'\)/)
})

/* Usage: the record is read in a tab, and each gesture counts there. */

const DAY = 86_400_000
const USAGE_NOW = Date.now()
// The record keeps ISO dates: this is what the route returns, as is.
const USAGE_AGO = (days) => new Date(USAGE_NOW - days * DAY).toISOString()

/**
 * A record as the route returns it: four declared gestures, one removed.
 *
 * The removed one weighs on the total, hence on the others' share: it is what holds
 * the four verdicts in the same record.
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
 * The panel mounted on the Usage section of Settings, with the record already read:
 * the bar states, the tab, the section, then the one `UsageTab`
 * consumes on mount.
 */
/**
 * The panel mounted on a Settings section, with no other sheet: from
 * what to prove that the empty drawer does not return under any of the three sections.
 */
function mountSection(section) {
  const { api, ctx, registered } = load(
    undefined,
    [
      EMPTY_BAR,
      openView(DASH_MISSIONS),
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
        null,
    ],
    memorySession({ 'missions.tab': section }),
  )
  api.apply(ctx)
  return registered.main({})
}

/**
 * The panel mounted on Settings, with the record already read: the states of the
 * bar, the tab, the section, then those the view consumes on mounting.
 * `selected` keeps a mission chosen outside the tab, to prove that it
 * does not open a sheet under Settings.
 */
function mountUsage(usageReport = USAGE_LOADED, selected = null) {
  const { api, ctx, registered, setters, effects } = load(
    undefined,
    [
      EMPTY_BAR,
      openView(DASH_MISSIONS),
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
      // The repository count of the badge, read on mount and kept in the panel.
      null,
      // The fourteenth state is the Settings section, restored with the tab.
      'usage',
          // The tree checklist index, before the `UsageTab` one.
      null,
      // The creation drawer, closed: `UsageTab` comes after.
      false,
      // The tooltip layer, off at rest, then the Tasks badge,
      // with no number before its route: `UsageTab` comes after.
      null,
      null,
      // The scan revision and the gesture lock, before the view.
      0, false,
      { loading: false, usage: usageReport, error: null },
    ],
    memorySession({ 'missions.tab': 'usage' }),
  )
  api.apply(ctx)
  const tree = registered.main({})
  const tab = findAll(tree, 'UsageTab')[0]
  assert.ok(tab, 'the Usage tab carries its view')
  return { tree, tab, inner: renderTree(tab), setters, effects }
}

test('each gesture of the registry is emitted by one place in the panel, and nothing else', () => {
  const known = new Set(USAGE_ELEMENTS.map((element) => element.id))
  // The identifiers written in plain text: if they leave the registry, it is a
  // typo the route will refuse with a 400 on the first click.
  const staticIds = [...SOURCE.matchAll(/track\('([a-z][a-z.\-]*)'/g)].map((match) => match[1])
  assert.ok(staticIds.length > 20, 'the panel counts its gestures')
  for (const id of staticIds) assert.ok(known.has(id), `gesture unknown to the registry: ${id}`)

  // The dynamic families: a single write for all their values.
  const families = {
    tab: /track\(`tab\.\$\{viewed\}`\)/,
    filter: /track\(`filter\.\$\{key\}`/,
    'mission.tab': /track\(`mission\.tab\.\$\{entry\.id\}`\)/,
    'repository.tab': /track\(`repository\.tab\.\$\{entry\.id\}`\)/,
    'workflow.arc': /track\(exists \? 'workflow\.arc\.update' : 'workflow\.arc\.add'\)/,
  }
  for (const [family, pattern] of Object.entries(families)) {
    assert.match(SOURCE, pattern, `the ${family} family is counted from a single place`)
  }

  // Every registry identifier is therefore emitted, either in plain text or by its
  // family: no declared gesture stays without a counter.
  // The tab families are enumerated: a new tab without its registry entry is
  // an id the route refuses, so the list is checked rather than presumed.
  for (const [name, pattern] of [['DRAWER_TABS', /DRAWER_TABS = \[([\s\S]*?)\n    \]/], ['REPOSITORY_TABS', /REPOSITORY_TABS = \[([\s\S]*?)\n    \]/]]) {
    const block = SOURCE.match(pattern)?.[1] ?? ''
    const ids = [...block.matchAll(/\{ id: '([^']+)'/g)].map((match) => match[1])
    assert.ok(ids.length > 0, `${name} declares its tabs`)
    for (const id of ids) assert.ok(known.has(`repository.tab.${id}`) || known.has(`mission.tab.${id}`), `${name} ${id} is declared`)
  }

  const covered = (id) => staticIds.includes(id) || Object.keys(families).some((family) => id.startsWith(`${family}.`))
  const orphans = USAGE_ELEMENTS.map((element) => element.id).filter((id) => !covered(id))
  assert.deepEqual(orphans, [])
})

test('each client address goes through the panel routes prefix', () => {
  const urls = [...SOURCE.matchAll(/[A-Z_]+_URL = '([^']+)'/g)].map((match) => match[1])
  assert.ok(urls.length >= 14)
  for (const url of urls) assert.ok(url.startsWith('missions/api/'), `address outside the prefix: ${url}`)
  // And no full address is written anywhere but in those constants.
  assert.doesNotMatch(SOURCE, /fetch\('/)
  assert.doesNotMatch(SOURCE, /readRoute\('/)
})

test('the Usage tab reads the record once, and does not mount the list', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    recordedCalls.push(String(url))
    return { ok: true, json: async () => USAGE_LOADED }
  }
  try {
    const { tree, effects } = mountUsage()
    assert.equal(findAll(tree, 'MissionsView').length, 0, 'the list does not mount under Usage')

    // The tab arms a single effect: reading the record, and nothing else.
    const beforeCall = effects.length
    const node = findAll(tree, 'UsageTab')[0]
    renderTree(node)
    assert.equal(effects.length - beforeCall, 1)
    effects.at(-1).fn()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(recordedCalls, ['missions/api/usage'])

    // The drawer column says where the digit comes from, and that it orders nothing.
    assert.match(textOf(tree), /A recommendation is a reading of the counts, not an order/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the record reads like a report: sorted gestures, verdicts, never used', () => {
  const { inner } = mountUsage()
  const textValue = textOf(inner)

  // The total counts the removed ones, and the window starts at `startedAt`.
  assert.match(textValue, /100 gestures counted/)
  assert.match(textValue, /40 days · since/)
  assert.match(textValue, /Most used/)
  const top = findAll(inner, 'li').filter((li) => li.props.className === 'missions-usage-top-item')
  assert.deepEqual(top.map((li) => textOf(li.children[1])), ['Usage tab', 'Filter by state', 'Declare branch and base'])

  // The four verdicts read with the count that produced them.
  assert.match(textValue, /Grow/)
  assert.match(textValue, /Keep/)
  assert.match(textValue, /Improve/)
  assert.match(textValue, /Remove/)
  // The retained detail shows, the never used ones count, and the removed
  // gesture keeps its count in a separate section.
  assert.match(textValue, /in-review \u00d74/)
  assert.match(textValue, /Never used \(62\)/)
  assert.match(textValue, /Retired/)
  assert.match(textValue, /old.gesture/)
  assert.match(textValue, /Missions tab/)
})

test('an absent, empty or corrupt record are not confused', () => {
  // No file: the panel never counted anything here, so no verdict.
  const emptyValue = mountUsage(null)
  assert.match(textOf(emptyValue.inner), /No tally on this machine yet/)
  assert.match(textOf(emptyValue.inner), /gestures it counts will show up here/)

  // A readable but empty file: everything is declared, nothing is used, and the
  // door is not crossed — so a recommendation would be a lie.
  const zero = mountUsage({ version: 1, startedAt: USAGE_AGO(2), elements: {} })
  assert.match(textOf(zero.inner), /0 gestures counted/)
  assert.match(textOf(zero.inner), /Never used \(65\)/)
  assert.match(textOf(zero.inner), /No verdict yet: the tally needs 7 days and 20 gestures/)

  // An unreadable file says corrupted, it does not pass for empty.
  const brokenValue = mountUsage({ version: 1, startedAt: null, updatedAt: null, broken: true, elements: {} })
  assert.match(textOf(brokenValue.inner), /could not be read/)
})

test('each gesture counts once, and a failed record breaks no click', async () => {
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: JSON.parse(init.body), keepalive: init.keepalive })
    return { ok: true, json: async () => USAGE_LOADED }
  }
  try {
    const { api, ctx, registered, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const renderedButton = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-settings')
    assert.ok(renderedButton, 'the bar carries the Settings tab')

    renderedButton.props.onClick()
    // Settings opens its Usage section: the gesture stays `tab.usage` in the registry.
    assert.deepEqual(setters.slice(-2), ['settings', null], 'the click opens Settings')
    assert.deepEqual(calls, [{ url: 'missions/api/usage', method: 'POST', body: { element: 'tab.usage' }, keepalive: true }])
  } finally {
    globalThis.fetch = realFetch
  }

  // The record fails: the gesture it counted happens anyway.
  globalThis.fetch = () => { throw new Error('offline') }
  try {
    const { api, ctx, registered, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const renderedButton = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-settings')
    assert.doesNotThrow(() => renderedButton.props.onClick())
    assert.deepEqual(setters.slice(-2), ['settings', null])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the search counts when it is left, not on every keystroke', () => {
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return { ok: true, json: async () => ({}) }
  }
  try {
    const { api, ctx, registered } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'missions' }))
    api.apply(ctx)
    const tree = registered.main({})
    const view = renderTree(findAll(tree, 'MissionsView')[0])
    const input = findAll(view, 'input').find((node) => node.props.type === 'search')

    input.props.onChange({ target: { value: 'm' } })
    input.props.onChange({ target: { value: 'mis' } })
    assert.deepEqual(calls, [], 'no POST per keystroke')

    // Three measures, one per question: the gesture, the query length and
    // the family it found.
    input.props.onBlur({ target: { value: 'mis' } })
    assert.deepEqual(calls, [
      { url: 'missions/api/usage', body: { element: 'filter.search', detail: 'mis' } },
      { url: 'missions/api/usage', body: { element: 'search.q', detail: '2-3' } },
      { url: 'missions/api/usage', body: { element: 'search.family', detail: 'mission' } },
    ])
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the mount and the refresh tick count nothing', async () => {
  const calls = []
  const realFetch = globalThis.fetch
  const realSetInterval = globalThis.setInterval
  let tick = null
  globalThis.setInterval = (fn) => { tick = fn; return 0 }
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' })
    return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { api, ctx, registered, effects } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'missions' }))
    api.apply(ctx)
    registered.main({})
    // The panel effects played as React would play them on mount.
    for (const effect of effects) effect.fn()
    await new Promise((done) => setTimeout(done, 0))
    // The mount reads the list and the three badge counts, and counts
    // nothing. The Missions tab also reads the tree checklist index:
    // five reads on mount, none is a counted gesture.
    assert.deepEqual(calls.map((call) => call.method), ['GET', 'GET', 'GET', 'GET', 'GET'], 'the mount reads the list, the three counts and the index, without counting')
    assert.deepEqual(calls.map((call) => call.url), ['missions/api/list', 'missions/api/done/count', 'missions/api/repositories/count', 'missions/api/tasks/count', 'missions/api/checklist-index'])

    assert.ok(tick, 'the 60 s tick is armed')
    calls.length = 0
    tick()
    await new Promise((done) => setTimeout(done, 0))
    assert.deepEqual(calls.map((call) => call.method), ['GET', 'GET'], 'the tick refreshes, without counting')
  } finally {
    globalThis.fetch = realFetch
    globalThis.setInterval = realSetInterval
  }
})

test('Usage sits before Workflows in the Settings sections, and its verdicts have their two themes', () => {
  const start = SOURCE.indexOf('const SETTINGS_VIEWS = [')
  const sections = SOURCE.slice(start, SOURCE.indexOf(']', start))
  assert.ok(sections.indexOf("'usage'") < sections.indexOf("'workflows'"))

  // Each verdict has its rule, in the default theme as in manga.
  for (const verdict of ['grow', 'keep', 'improve', 'remove', 'none']) {
    assert.ok(rule(`.missions-usage-verdict--${verdict}`).length > 0, `missing rule: ${verdict}`)
  }
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-usage-verdict--grow/)
})

// ---------------------------------------------------------------------------
// Each gesture costs one POST, and only one: the record counts clicks, not
// intentions. The tests below click each rendered handler and
// read the request that really leaves — the static reading of `track('…')`
// does not prove that a button is wired.
// ---------------------------------------------------------------------------

/** A spy `fetch`: GETs answer `{}`, POSTs are recorded. */
function usageSpy() {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    recordedCalls.push({
      url: String(url),
      method: init.method ?? 'GET',
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    })
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' }
  }
  return {
    recordedCalls,
    postList: () => recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage' && recordedCall.method === 'POST'),
    /** A click, a POST — with the exact body the registry expects. */
    gestureEntry(element, detail) {
      const postList = this.postList()
      assert.equal(postList.length, 1, `a single POST for ${element}, not ${postList.length}`)
      assert.deepEqual(
        postList[0].body,
        detail === undefined ? { element } : { element, detail },
        `the body of ${element} names the gesture and its detail`,
      )
      recordedCalls.length = 0
    },
    /** A click that counts several measures: the exact list, in order. */
    gestureList(pairList) {
      const postList = this.postList()
      assert.deepEqual(postList.map((poste) => poste.body.element), pairList.map(([element]) => element))
      pairList.forEach(([element, detail], index) => {
        assert.equal(postList[index].body.detail, detail, `the detail of ${element}`)
      })
      recordedCalls.length = 0
    },
    /** A click the record does not count. */
    noGesture(reasonText) {
      assert.deepEqual(this.postList(), [], reasonText)
      recordedCalls.length = 0
    },
    restore() {
      globalThis.fetch = realFetch
    },
  }
}

/** Clicks a box of a `ChecklistFilter` menu, opened as React would. */
function clickFilterBox(rawValue, queue, label, index = 0) {
  // The filters are not resolved yet: the
  // component once to get its `ChecklistFilter`, which we then render
  // open menu is rendered, as the chip click would have set it.
  const nameValue = {
    Priority: 'PriorityFilter',
    Type: 'TypeFilter',
    Epic: 'EpicFilter',
    Repository: 'ProjectFilter',
  }[label]
  const containerNode = findAll(rawValue, nameValue)[0]
  assert.ok(containerNode, `the ${label} filter is mounted`)
  const filterNode = containerNode.fn({ ...containerNode.props, children: containerNode.children })
  assert.equal(filterNode.type, 'ChecklistFilter', `the ${label} filter goes through the checkbox menu`)
  // The chip sets `open === true`; the fake React does not rerun the render, the
  // test therefore replays this render with the state the click would have set.
  queue.push(true)
  const openNode = renderTree(filterNode)
  const cases = findAll(openNode, 'input').filter((node) => node.props.type === 'checkbox')
  assert.ok(cases.length > index, `the ${label} menu has its boxes`)
  return { openNode, caisse: cases[index] }
}

test('each tab of the bar counts its gesture, except the one already open', () => {
  const spy = usageSpy()
  try {
    const { api, ctx, registered } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const tabNodes = findAll(tree, 'button').filter((node) => node.props.className === 'missions-tab')
    assert.equal(tabNodes.length, 5, 'five tabs: missions, done, tasks, repositories, settings')

    // The tab we are already on counts nothing: a gesture, not a state.
    const currentValue = tabNodes.find((node) => node.props.id === 'missions-tab-missions')
    currentValue.props.onClick()
    spy.noGesture('clicking the already open tab counts nothing')

    for (const tabNode of tabNodes) {
      const id = tabNode.props.id.replace('missions-tab-', '')
      if (id === 'missions') continue
      tabNode.props.onClick()
      // Settings counts the section it opens: the registry keeps `tab.usage`.
      spy.gestureEntry(id === 'settings' ? 'tab.usage' : `tab.${id}`)
    }
  } finally {
    spy.restore()
  }
})

test('each filter of the bar counts a single POST, with its detail', () => {
  const spy = usageSpy()
  try {
    // The Epic and Project chips need values to offer: each mission
    // receives its group's epic, as the real read would.
    const missions = DASH_MISSIONS.map((mission) => ({
      ...mission,
      epic: mission.state === 'ready' ? 'Missions v1' : 'Socle',
    }))
    const { api, ctx, registered, queue } = load(
      undefined,
      [
        EMPTY_BAR,
        openView(missions),
        'missions',
        '',
        { ...EMPTY_BAR.filters, type: 'bug' },
      ],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const panelViewNode = findAll(tree, 'MissionsView')[0]
    const view = renderTree(panelViewNode)
    // The same render, unresolved: the checkbox filters are still components,
    // set in the column by the workbench.
    const panelViewOut = panelViewNode.fn({ ...panelViewNode.props, children: panelViewNode.children })
    const rawValue = findAll(panelViewOut, 'Workbench')[0].props.filters

    // Checking a second value leaves the first checked: the POST carries the
    // whole list, not the last box clicked.
    const type = clickFilterBox(rawValue, queue, 'Type', 1)
    type.caisse.props.onChange()
    spy.gestureEntry('filter.type', 'bug,story')

    const epic = clickFilterBox(rawValue, queue, 'Epic')
    const optionEpic = findAll(epic.openNode, 'label').find((node) => String(node.props.className) === 'missions-status-option')
    epic.caisse.props.onChange()
    spy.gestureEntry('filter.epic', optionEpic.props['data-state'])

    const repository = clickFilterBox(rawValue, queue, 'Repository')
    const optionRepository = findAll(repository.openNode, 'label').find((node) => String(node.props.className) === 'missions-status-option')
    repository.caisse.props.onChange()
    spy.gestureEntry('filter.project', optionRepository.props['data-state'])

    // The Missions tab filters by state through its band: one segment per state,
    // never a sum — the click sends the ordered list.
    const bande = findAll(view, 'div').find((node) => node.props.className === 'missions-band')
    assert.ok(bande, 'the state band is rendered')
    const segment = findAll(bande, 'button').find((node) => node.props['data-state'] === 'in-progress')
    segment.props.onClick()
    spy.gestureEntry('filter.state', 'in-progress')

    const priorityValue = clickFilterBox(rawValue, queue, 'Priority')
    const priorityOption = findAll(priorityValue.openNode, 'label').find((node) => String(node.props.className) === 'missions-status-option')
    priorityValue.caisse.props.onChange()
    spy.gestureEntry('filter.priority', priorityOption.props['data-state'])

    const switchValue = findAll(view, 'button').find((node) => node.props.role === 'switch')
    assert.ok(switchValue, 'the “Missing” switch is rendered')
    switchValue.props.onClick()
    spy.gestureEntry('filter.missing', 'any')

    // The bar has active filters: the cleaning button is there, and its
    // detail says the tab.
    const nettoyer = findAll(view, 'button').find((node) => node.props.className === 'missions-clear')
    assert.ok(nettoyer, 'the cleaning button is rendered with an active filter')
    nettoyer.props.onClick()
    spy.gestureEntry('filter.clear', 'open')
  } finally {
    spy.restore()
  }
})

test('theme, search, refresh, retry and mission opening count their gesture', async () => {
  const spy = usageSpy()
  try {
    const { api, ctx, registered } = load(
      undefined,
      [EMPTY_BAR, openView(DASH_MISSIONS), 'missions'],
      memorySession(),
    )
    api.apply(ctx)
    const tree = registered.main({})
    const view = renderTree(findAll(tree, 'MissionsView')[0])

    const themeSelect = findAll(tree, 'ThemeSelect')[0]
    assert.ok(themeSelect, 'the theme selector is mounted')
    const theme = findAll(renderTree(themeSelect), 'select').find((node) => node.props['aria-label'] === 'Theme')
    assert.ok(theme, 'the theme selector is rendered')
    theme.props.onChange({ target: { value: 'manga' } })
    spy.gestureEntry('action.theme', 'manga')

    const searchValue = findAll(view, 'input').find((node) => node.props.type === 'search')
    searchValue.props.onChange({ target: { value: 'mi' } })
    spy.noGesture('no POST per keystroke')
    // The query is measured in three questions: the gesture, its length, the
    // family found.
    searchValue.props.onBlur({ target: { value: 'mis' } })
    spy.gestureList([['filter.search', 'mis'], ['search.q', '2-3'], ['search.family', 'mission']])

    const rafraichir = findAll(view, 'button').find((node) => node.props['aria-label'] === 'Refresh')
    assert.ok(rafraichir, 'the refresh button is rendered')
    await rafraichir.props.onClick()
    spy.gestureEntry('list.refresh', 'open')

    const rowNode = findAll(view, 'div').find((node) => node.props.className === 'missions-tree-row')
    assert.ok(rowNode, 'the tree rows are rendered')
    rowNode.props.onClick()
    // A click opens: the highlight follows the row, the sheet mounts.
    spy.gestureList([['preview.kind', 'mission'], ['mission.open', 'row']])
  } finally {
    spy.restore()
  }
})

test('a failed list offers a retry that counts the gesture, in both tabs', async () => {
  const spy = usageSpy()
  const failureValue = (missions = []) => ({ loading: false, missions, errors: [{ project: 'missions', message: 'boom' }], workspaceId: 'w', workspaceRoot: '/w' })
  try {
    for (const tabNode of ['missions', 'done']) {
      const stateList = tabNode === 'missions'
        ? [EMPTY_BAR, failureValue(DASH_MISSIONS), 'missions']
        : [
            EMPTY_BAR, openView(DASH_MISSIONS), 'done', '', { ...EMPTY_BAR.filters }, null, 'default', null,
            EMPTY_BAR, failureValue([]), '',
          ]
      const { api, ctx, registered } = load(undefined, stateList, memorySession())
      api.apply(ctx)
      const tree = registered.main({})
      // The banner lives in the panel, above the view: it carries the
      // retry of both reads, the list and the journal.
      const reprise = findAll(tree, 'button').find((node) => node.props.className === 'missions-retry')
      assert.ok(reprise, `the retry banner is rendered for ${tabNode}`)
      await reprise.props.onClick()
      spy.gestureEntry('list.retry', tabNode === 'done' ? 'done' : 'open')
    }
  } finally {
    spy.restore()
  }
})

test('without `fetch`, the panel counts nothing and the gesture still happens', () => {
  const realFetch = globalThis.fetch
  // The real browser may not expose `fetch`: the counter must stay silent,
  // not break the panel.
  delete globalThis.fetch
  try {
    const { api, ctx, registered, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
    api.apply(ctx)
    const tree = registered.main({})
    const tabNode = findAll(tree, 'button').find((node) => node.props.id === 'missions-tab-settings')
    assert.ok(tabNode, 'the bar carries the Settings tab')
    assert.doesNotThrow(() => tabNode.props.onClick(), 'a click without `fetch` does not throw')
    assert.deepEqual(setters.slice(-2), ['settings', null], 'the click still opens its section')
  } finally {
    globalThis.fetch = realFetch
  }
})

/** The drawer with its eighteen states, prefilled if the test needs it. */
function mountDrawerWith(mission, drawerStates = []) {
  const view = { loading: false, missions: [mission], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const emptyValue = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
  const panelView = [
    EMPTY_BAR, view, 'missions', '', { ...EMPTY_BAR.filters }, mission,
    'default', null, EMPTY_BAR, emptyValue, '', { ...EMPTY_BAR.filters, state: ['done'] }, null,
    // The Settings section, restored with the tab: the drawer comes after.
    'usage',
    // The tree checklist index, before the drawer as in the panel.
    null,
    // The creation drawer, closed: the tree view then the drawer come after.
    false,
    // The tooltip layer, off at rest, then the Tasks badge.
    null,
    null,
  ]
  // The tree view consumes its state (the cursor) before the drawer.
  const { api, ctx, registered, setters, queue, resetHooks } = load(undefined, [...panelView, 0, false, null, ...drawerStates], memorySession())
  api.apply(ctx)
  const renderedView = registered.main({})
  const viewNode = findAll(renderedView, 'MissionsView')[0]
  assert.ok(viewNode, 'the Missions view is mounted')
  const panelViewOut = viewNode.fn({ ...viewNode.props, children: viewNode.children.length === 1 ? viewNode.children[0] : viewNode.children })
  assert.ok(findAll(panelViewOut, 'Workbench')[0], 'the Missions view mounts its workbench')
  // The drawer is mounted by the panel, beside the view: it consumes its
  // states after it, not in its tree.
  const nodeItem = findAll(renderedView, 'MissionDrawer')[0]
  assert.ok(nodeItem, 'the drawer is mounted')
  const rerender = () => {
    resetHooks()
    queue.length = 0
    queue.push(...panelView, 0, false, null, ...drawerStates)
    const next = registered.main({})
    // The tree view consumes its cursor state before the drawer, as at mount.
    const viewNode = findAll(next, 'MissionsView')[0]
    viewNode.fn({ ...viewNode.props, children: viewNode.children.length === 1 ? viewNode.children[0] : viewNode.children })
    const node = findAll(next, 'MissionDrawer')[0]
    assert.ok(node, 'the drawer stays mounted')
    return { inner: renderTree(node), setters, queue, rerender }
  }
  return { inner: renderTree(nodeItem), setters, queue, rerender }
}

test('should count each drawer tab, the priority, the estimation and the tracker once', () => {
  const spy = usageSpy()
  try {
    const { inner } = mountDrawerWith({ ...MISSION, url: 'https://github.com/daedalforge/missions/issues/42' })

    for (const tabNode of findAll(inner, 'button').filter((node) => node.props.className === 'missions-drawer-tab')) {
      const labelText = textOf(tabNode).trim()
      tabNode.props.onClick()
      spy.gestureEntry(`mission.tab.${labelText.toLowerCase()}`)
    }

    const priorityValue = findAll(inner, 'select').find((node) => node.props.className === 'missions-priority-select')
    assert.ok(priorityValue, 'the priority selector is rendered')
    priorityValue.props.onChange({ target: { value: 'urgent' } })
    spy.gestureEntry('mission.priority', 'urgent')

    const estimation = findAll(inner, 'select').find((node) => node.props.className === 'missions-points-select')
    assert.ok(estimation, 'the points selector is rendered')
    estimation.props.onChange({ target: { value: '5' } })
    spy.gestureEntry('mission.points', '5')

    // The tracker left the bar for More: its click counts the item and the opening.
    const base = mountDrawerWith({ ...MISSION, url: 'https://github.com/daedalforge/missions/issues/42' })
    const openNode = openMore({ tree: base.inner, rerender: () => base.rerender().inner })
    const tracker = findAll(openNode, 'a').find((node) => node.props.role === 'menuitem' && textOf(node).startsWith('Open on the tracker'))
    assert.ok(tracker, 'the tracker link is in More')
    tracker.props.onClick()
    spy.gestureList([['mission.action.more', 'tracker'], ['mission.open-tracker', undefined]])
  } finally {
    spy.restore()
  }
})

test('should count the block, the declaration, the sessions and the feedback once', async () => {
  const spy = usageSpy()
  try {
    // The block asks for its reason: the form is armed as the toggle would leave it.
    const armedFlag = mountDrawerWith(MISSION, [
      null, MISSION.branch, MISSION.base, false, null, null, null, 'details', false, true, 'The test server is down',
    ])
    const blockButton = findAll(armedFlag.inner, 'button').find((node) => node.props.className === 'missions-blocked-apply')
    assert.ok(blockButton, 'the “Block” button is rendered as soon as the form is armed')
    await blockButton.props.onClick()
    spy.gestureEntry('mission.block', 'block')

    // Declaring a branch: the mission has none yet, so the form is dirty.
    const neuve = mountDrawerWith({ ...MISSION, branch: null, base: null })
    const saveButton = findAll(neuve.inner, 'button').find((node) => node.props.className === 'missions-declare-save')
    assert.ok(saveButton, 'the declaration button is rendered')
    assert.equal(saveButton.props.disabled, false)
    await saveButton.props.onClick()
    spy.gestureEntry('mission.declare')

    // In review, the primary validates and the secondary reads the remarks.
    const review = mountDrawerWith({ ...MISSION, state: 'in-review' })
    const validation = validationButton(review.inner)
    const feedbackList = feedbackButton(review.inner)
    assert.ok(validation)
    assert.ok(feedbackList)
    await validation.props.onClick().catch(() => {})
    spy.gestureList([['mission.action', 'validate'], ['mission.session', 'drawer:missions']])
    await feedbackList.props.onClick().catch(() => {})
    spy.gestureList([['mission.action', 'feedback'], ['mission.feedback-session', undefined]])

    // The validation session is a rare gesture: it counts its item and its session.
    const toValidate = mountDrawerWith({ ...MISSION, state: 'ready' })
    const validateFlag = itemDeMore(openMore({ tree: toValidate.inner, rerender: () => toValidate.rerender().inner }), 'Validate the mission')
    assert.ok(validateFlag, 'the validation is offered in More')
    await validateFlag.props.onClick().catch(() => {})
    spy.gestureList([['mission.action.more', 'validate'], ['mission.validation-session', undefined]])
  } finally {
    spy.restore()
  }
})

test('should count the local checkout once, on the modal confirm', async () => {
  const spy = usageSpy()
  try {
    const renderedView = mountDrawerWith({ ...MISSION, state: 'ready-for-prod' })
    const openNode = openMore({ tree: renderedView.inner, rerender: () => renderedView.rerender().inner })
    const closeControl = itemDeMore(openNode, 'Close the local checkout')
    assert.ok(closeControl, 'the closure gesture is rendered in ready-for-prod')
    closeControl.props.onClick()
    spy.gestureEntry('mission.action.more', 'close-checkout')

    const withValue = renderedView.rerender()
    const dialog = findAll(withValue.inner, 'div').find((node) => node.props.className === 'missions-confirm')
    assert.ok(dialog, 'the closure opens its modal')
    await findAll(dialog, 'button').find((node) => textOf(node) === 'Close the checkout').props.onClick()
    spy.gestureList([['mission.action', 'close-checkout'], ['mission.close-checkout', undefined]])
  } finally {
    spy.restore()
  }
})

test('opening a repository and its tabs, its branch, its next page count a single POST', async () => {
  const spy = usageSpy()
  const repository = REPO_SCAN.repositories[1]
  const detail = { ...repository, remote: 'https://github.com/daedalforge/missions.git', ahead: 1, behind: 0 }
  try {
    // The repository row is a button: the click opens the drawer and counts the repository.
    const rowsList = showRepositories(scanReady(REPO_SCAN)).inner
    const rowNode = findAll(rowsList, 'button').find((node) => node.props['data-repository'] !== undefined)
    assert.ok(rowNode, 'the repository row is clickable')
    rowNode.props.onClick()
    spy.gestureEntry('repository.open', rowNode.props['data-repository'])

    // The three tabs of the repository drawer.
    const tabNodes = drawerView([
      ...repositoriesStates(scanReady(detail), repository),
      'details', null, null,
    ]).inner
    for (const tabNode of findAll(tabNodes, 'button').filter((node) => node.props.className === 'missions-repo-tab')) {
      tabNode.props.onClick()
      spy.gestureEntry(`repository.tab.${textOf(tabNode).trim().toLowerCase()}`)
    }

    // The commits page: changing branch counts, and so does “Show more”.
    const history = {
      loading: false,
      // `more` is the “page in progress” state: at rest it is false, and it is
      // `data.hasMore` that says commits remain.
      more: false,
      data: { branch: 'main', branches: ['main', 'feat/x'], commits: [{ sha: 'abc1234', date: REPO_NOW, subject: 'main' }], hasMore: true },
      error: null,
    }
    const readingState = drawerView([
      ...repositoriesStates(scanReady(detail), repository),
      'history', history, null,
    ]).inner
    const branchValue = findAll(readingState, 'select').find((node) => node.props['aria-label'] === 'Branch')
    assert.ok(branchValue, 'the branch selector is rendered')
    branchValue.props.onChange({ target: { value: 'main' } })
    spy.gestureEntry('repository.branch', 'main')

    const plus = findAll(readingState, 'button').find((node) => textOf(node).trim() === 'Show more')
    assert.ok(plus, 'the next page button is rendered')
    plus.props.onClick()
    spy.gestureEntry('repository.more')
  } finally {
    spy.restore()
  }
})

test('each workflow graph gesture counts a single POST', async () => {
  const spy = usageSpy()
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  try {
    const mountGraph = (chosen = null, arc = null) => {
      const { api, ctx, registered, queue } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'workflows' }))
      api.apply(ctx)
      const viewNode = findAll(registered.main({}), 'WorkflowsView')[0]
      assert.ok(viewNode, 'the Workflows tab is mounted')
      const stateList = workflowStates(review, chosen)
      if (arc) stateList[6] = arc
      queue.push(...stateList)
      return renderTree(viewNode)
    }
    const renderedButton = (graph, textValue, cssClass) => {
      const nodeItem = findAll(graph, 'button').find((node) => (cssClass ? node.props.className === cssClass : textOf(node).trim() === textValue))
      assert.ok(nodeItem, `the ${textValue ?? cssClass} button is rendered`)
      return nodeItem
    }

    const graph = mountGraph()
    const cardNode = findAll(graph, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
    assert.ok(cardNode, 'the workflow card is rendered')
    cardNode.props.onClick()
    spy.gestureEntry('workflow.step', 'review')

    renderedButton(graph, 'Reload').props.onClick()
    spy.gestureEntry('workflow.reload')

    renderedButton(graph, 'Save').props.onClick()
    spy.gestureEntry('workflow.save')

    // Without a chosen gesture, the card offers the add; with one, it offers the remove.
    renderedButton(graph, 'Add a step').props.onClick()
    spy.gestureEntry('workflow.gesture.add')

    const chosenItem = mountGraph('decide')
    renderedButton(chosenItem, 'Delete the step').props.onClick()
    spy.gestureEntry('workflow.gesture.remove')

    // A free pair: the arc is added. The same pair: it is updated.
    const takenValue = new Set((review.edges ?? []).map((edge) => `${edge.from}→${edge.to}`))
    let freeValue = null
    for (const startEdge of review.nodes) {
      for (const arrivalEdge of review.nodes) {
        if (startEdge.id !== arrivalEdge.id && !takenValue.has(`${startEdge.id}→${arrivalEdge.id}`)) { freeValue = { from: startEdge.id, to: arrivalEdge.id }; break }
      }
      if (freeValue) break
    }
    assert.ok(freeValue, 'the review model has a free pair for a new arc')
    renderedButton(mountGraph(null, { ...freeValue, when: '' }), 'Add the arc').props.onClick()
    spy.gestureEntry('workflow.arc.add')

    const existingEdge = review.edges[0]
    const updateCall = mountGraph(null, { from: existingEdge.from, to: existingEdge.to, when: 'again' })
    renderedButton(updateCall, 'Update the arc').props.onClick()
    spy.gestureEntry('workflow.arc.update')

    renderedButton(updateCall, null, 'wf-arc-del').props.onClick({ stopPropagation() {} })
    spy.gestureEntry('workflow.arc.remove')
  } finally {
    spy.restore()
  }
})
function mountArchiveDrawer(mission = { ...MISSION, state: 'done', updatedAt: MISSION.updated }) {
  return mountDrawer(mission)
}

function archiveButton(tree) {
  return findAll(tree, 'button').find((node) => gestureName(node) === 'Archive') ?? null
}

test('should offer Archive as the text primary only in done', () => {
  // Given every state but done.
  for (const state of ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'blocked', null]) {
    const { tree } = mountArchiveDrawer({ ...MISSION, state, updatedAt: MISSION.updated })
    assert.equal(archiveButton(tree), null, `no archive button for ${state}`)
  }

  // Then done carries it as the named primary, and no session survives.
  const { tree } = mountArchiveDrawer()
  const renderedButton = archiveButton(tree)
  assert.ok(renderedButton, 'the button must be rendered in done')
  assert.match(renderedButton.props.className, /missions-action--primary/)
  assert.equal(textOf(renderedButton), 'Archive')
  assert.equal(renderedButton.props.disabled, false)
  assert.equal(sessionButton(tree), null, 'a done mission plays no session')
  // No other icon in the bar carries the archive.
  assert.equal(findAll(tree, 'button').some((node) => node.props.className.includes('missions-action--icon')), false)

  // Then the bundle wires the route and the panel's modal, never a browser prompt.
  assert.match(SOURCE, /const ARCHIVE_URL = 'missions\/api\/archive'/)
  assert.match(SOURCE, /title: 'Archive the mission'/)
  assert.match(SOURCE, /confirmLabel: 'Confirm archive'/)
  assert.match(SOURCE, /missions\/archives\/\$\{folderName \?\? mission\.key\}/)
  assert.match(SOURCE, /body: JSON\.stringify\(\{ key: mission\.key, project: mission\.project \?\? null \}\)/)
  assert.match(SOURCE, /onArchived: applyArchive/)
  assert.match(SOURCE, /const applyArchive = \(archived\) => \{/)
})

test('should name the archive instead of a session block in done', () => {
  const { tree } = mountArchiveDrawer()
  const textValue = textOf(tree)
  // The old sentence is gone, and the archive is the remaining gesture.
  assert.doesNotMatch(textValue, /Session blocked: mission is done/)
  assert.match(textValue, /This mission is done: no session\. Archive moves the folder to missions\/archives\./)
  assert.equal(findAll(tree, 'button').some((node) => /^Start a session/.test(gestureName(node))), false)

  // Another blocker keeps its sentence and its alert colour.
  const { tree: blockedValue } = mountDrawer({ ...MISSION, state: 'in-progress', branch: null, updatedAt: MISSION.updated })
  assert.match(textOf(blockedValue), /Session blocked: branch is not declared/)
  const alertValue = findAll(blockedValue, 'p').find((node) => node.props.id === 'missions-session-blocked')
  assert.equal(alertValue.props.className, 'missions-drawer-note missions-drawer-note--blocked')
})

test('should report a refused archive and reopen its modal on the next click', async () => {
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    return { ok: false, status: 409, json: async () => ({ error: 'missions/archives/MIS-42 already exists' }) }
  }
  try {
    const renderedView = mountArchiveDrawer()
    findAll(renderedView.tree, 'button').find((node) => textOf(node) === 'Archive').props.onClick()
    const withValue = renderedView.rerender()
    await findAll(withValue, 'button').find((node) => textOf(node) === 'Confirm archive').props.onClick()

    // Then the refusal is named with its cause, and the mission stays in the list.
    const note = renderedView.setters.filter((value) => value && typeof value === 'object' && 'error' in value).at(-1)
    assert.equal(note.error, true)
    assert.match(note.text, /Archive refused: missions\/archives\/MIS-42 already exists/)
    assert.equal(calls.filter((url) => url === 'missions/api/archive').length, 1)
    const kept = renderedView.setters.reduce(
      (state, next) => (typeof next === 'function' ? next(state) : state),
      { missions: [{ key: 'MIS-42' }, { key: 'MIS-43' }] },
    )
    assert.deepEqual(kept.missions.map((mission) => mission.key), ['MIS-42', 'MIS-43'])

    // And the next click reopens the modal instead of writing again.
    const afterCall = renderedView.rerender()
    findAll(afterCall, 'button').find((node) => textOf(node) === 'Archive').props.onClick()
    const reopenedValue = renderedView.rerender()
    assert.ok(findAll(reopenedValue, 'div').find((node) => node.props.className === 'missions-confirm'))
    assert.equal(calls.filter((url) => url === 'missions/api/archive').length, 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('archiving removes the Done row and closes the drawer', async () => {
  const calls = []
  const realFetch = globalThis.fetch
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
    const { drawer, setters } = mountDrawer(mission)
    assert.equal(typeof drawer.props.onArchived, 'function')

    drawer.props.onArchived({ key: 'MIS-42', folder: 'MIS-42' })

    // The drawer is closed again.
    assert.ok(setters.includes(null), 'the drawer must close')
    // The left row leaves both list copies, without waiting for the server.
    const filtered = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [{ key: 'MIS-42' }, { key: 'MIS-1' }] }))
    assert.ok(filtered.every((next) => next.missions.length === 1 && next.missions[0].key === 'MIS-1'))
    // The badge loses the archived mission at once too.
    const badgeNode = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [{ key: 'MIS-42' }, { key: 'MIS-1' }], count: 3 }))
      .find((next) => next.count === 2)
    assert.ok(badgeNode, 'the badge decreases without waiting for the reread')
    assert.deepEqual(calls, ['missions/api/list?done=1&refresh=1'])
  } finally {
    globalThis.fetch = realFetch
  }
})

const WORKFLOW_STATES = ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done']

/** A list entry, as the route returns it. */
function workflowEntry(over = {}) {
  return {
    workflow: 'framing',
    kind: 'step',
    title: 'Framing',
    document: 'workflows/framing.md',
    summary: 'Understand the ticket.',
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [
      { id: 'read', label: 'Read the ticket', section: 'What we do', writer: 'session' },
      { id: 'write', label: 'Write the sheet', section: 'What we do', writer: 'session' },
    ],
    edges: [
      { from: 'to-refine', to: 'read' },
      { from: 'read', to: 'write' },
      { from: 'write', to: 'ready' },
    ],
    counts: { nodes: 2, edges: 3 },
    headings: ['What we do'],
    errors: [],
    orphanSections: [],
    file: 'workflows/model/framing.yml',
    text: 'workflow: framing',
    ...over,
  }
}

/** The splitting flow, as the server returns it to the panel. */
function actionFlowEntry(over = {}) {
  return {
    kind: 'action-flow',
    flow: 'splitting',
    title: 'Split an oversized PR',
    description: 'Turn an oversized PR into several stacked PRs.',
    workflow: 'review',
    action: 'split',
    section: 'When the PR is too big',
    writer: 'session',
    entry: ['the PR is too big for a serious review', 'the mission fits in one pair'],
    steps: [
      'Find the PR',
      'Read the commits',
      'Propose the bounds',
      'Create the branches',
      'Push and open the PRs',
      'Retarget the PR',
      'Write branches:',
      'Record in the journal',
    ],
    gate: 'the requester confirmed the split',
    forbidden: ['merge a PR', 'close a PR or the ticket', 'set a label', 'approve a PR', 'write on main', 'force-push', 'create a new commit'],
    proof: 'the branches list written by the route',
    counts: { entry: 2, steps: 8, forbidden: 7 },
    local: false,
    file: 'workflows/model/actions/splitting.yml',
    errors: [],
    ...over,
  }
}

/** The statuses workflow, the other kind of model. */
function statusesEntry() {
  return {
    workflow: 'statuses',
    kind: 'statuses',
    title: 'Mission statuses',
    document: 'workflows/statuses.md',
    summary: 'The six canonical states and the eight transitions that link them.',
    entry: 'to-refine',
    exit: ['done'],
    nodes: [
      { id: 'to-refine', label: 'To frame', description: 'Nothing is decided.', tracker: 'native status Backlog' },
      { id: 'ready', label: 'Ready', description: 'The framing is validated.', tracker: 'native status Todo' },
      { id: 'in-progress', label: 'In progress', description: 'The branch is pushed.', tracker: 'native status In progress' },
      { id: 'in-review', label: 'In review', description: 'The PR is open.', tracker: 'native status In review' },
      { id: 'ready-for-prod', label: 'Ready to ship', description: 'The PR is approved.', tracker: 'label ready-for-prod' },
      { id: 'done', label: 'Done', description: 'Merge done.', tracker: 'native status Done or closed issue' },
    ],
    edges: [
      { from: 'to-refine', to: 'ready', when: 'framing validated', writer: 'session' },
      { from: 'ready', to: 'in-progress', when: 'branch pushed', writer: 'session' },
      { from: 'in-progress', to: 'in-review', when: 'PR open and complete', writer: 'session' },
      { from: 'in-progress', to: 'to-refine', when: 'wrong framing', writer: 'requester' },
      { from: 'in-review', to: 'ready-for-prod', when: 'review approved', writer: 'session' },
      { from: 'in-review', to: 'in-progress', when: 'changes requested', writer: 'requester' },
      { from: 'in-review', to: 'to-refine', when: 'diff out of scope', writer: 'requester' },
      { from: 'ready-for-prod', to: 'done', when: 'merged and ticket closed', writer: 'requester' },
    ],
    counts: { nodes: 6, edges: 8 },
    headings: [],
    errors: [],
    orphanSections: [],
    file: 'workflows/model/statuses.yml',
    text: 'workflow: statuses',
  }
}

/** The panel mounted on Workflows, with the wanted list and entry. */
function showWorkflows(workflows, options = {}) {
  const actionFlows = options.actionFlows ?? []
  const activeFlow = actionFlows.find((flow) => `action-flow:${flow.flow}` === options.step) ?? null
  const active = activeFlow ?? workflows.find((workflow) => workflow.workflow === options.step) ?? workflows[0]
  const activeKey = activeFlow ? `action-flow:${activeFlow.flow}` : active.workflow
  const activeModel = activeFlow ? actionFlowModelOf(activeFlow) : modelOf(active)
  const { api, ctx, registered, queue, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession({ 'missions.tab': 'workflows' }))
  api.apply(ctx)
  const viewNode = findAll(registered.main({}), 'WorkflowsView')[0]
  assert.ok(viewNode, 'the Workflows tab is mounted')
  const model = options.draft ?? activeModel
  queue.push(...WORKFLOW_HOOKS.map((name) => {
    if (name in options) return options[name]
    if (name === 'view') return { loading: false, error: null, workflows, actionFlows, writers: ['requester', 'session', 'tool'], states: WORKFLOW_STATES }
    if (name === 'step') return options.step ?? activeKey
    if (name === 'draft') return model
    if (name === 'baseline') return activeModel
    if (name === 'exitText') return (model.exit ?? []).join(', ')
    if (name === 'tab') return options.tab ?? 'graph'
    if (name === 'form') return { title: '', description: '', kind: 'step' }
    if (name === 'arc') return { from: '', to: '', when: '' }
    if (name === 'status' || name === 'chosen' || name === 'selectedArc') return null
    return false
  }))
  return { rendered: renderTree(viewNode), setters, queue }
}

test('the workflow list shows kind, summary, counts and entry → exits', () => {
  const { rendered, setters } = showWorkflows([workflowEntry(), statusesEntry()])

  const cardNodes = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(cardNodes.length, 2)
  assert.deepEqual(cardNodes.map((cardNode) => cardNode.props['data-workflow']), ['framing', 'statuses'])
  assert.equal(cardNodes[0].props['data-kind'], 'step')
  assert.equal(cardNodes[1].props['data-kind'], 'statuses')
  assert.match(textOf(cardNodes[0]), /Framing/)
  assert.match(textOf(cardNodes[0]), /steps/)
  assert.match(textOf(cardNodes[0]), /Understand the ticket/)
  assert.match(textOf(cardNodes[0]), /2 steps · 3 arcs/)
  assert.match(textOf(cardNodes[1]), /6 states · 8 events/)
  assert.match(textOf(cardNodes[1]), /to-refine/)
  assert.match(textOf(cardNodes[1]), /done/)

  cardNodes[1].props.onClick()
  assert.equal(setters.at(-1), 'statuses', 'the click chooses the workflow')
})

test('the statuses workflow draws six states, eight events and its legend', () => {
  const { rendered } = showWorkflows([workflowEntry(), statusesEntry()], { step: 'statuses' })

  const nodes = findAll(rendered, 'g').filter((node) => node.props['data-node'])
  assert.deepEqual(nodes.map((node) => node.props['data-node']), WORKFLOW_STATES)
  assert.ok(nodes.every((node) => node.props['data-kind'] === 'state'), 'the points are states')
  const links = findAll(rendered, 'g').filter((node) => node.props.className === 'wf-link-group')
  assert.equal(links.length, 8, 'the eight transitions are arcs')
  assert.match(textOf(rendered), /back arc/, 'the legend says the return')
  assert.match(textOf(rendered), /initial/)
  assert.match(textOf(rendered), /terminal/)

  const table = findAll(rendered, 'table').find((node) => node.props.className === 'wf-map-table')
  assert.ok(table, 'the tracker mapping is there')
  assert.equal(findAll(table, 'tr').length, 7, 'a header and six states')
  assert.match(textOf(table), /native status Done or closed issue/)
})

test('a status state is edited by its label and its description, the rest is read-only', () => {
  const { rendered, setters } = showWorkflows([statusesEntry()], { step: 'statuses', chosen: 'in-review' })

  const cardTitles = findAll(rendered, 'div').filter((node) => node.props.className === 'wf-card-title')
  assert.equal(textOf(cardTitles[0]), 'State')
  const fieldList = findAll(rendered, 'input')
  const labelText = fieldList.find((input) => input.props.value === 'In review')
  assert.ok(labelText, 'the state label is a field')
  labelText.props.onChange({ target: { value: 'Under review' } })
  const updateCall = setters.at(-2)
  const draft = typeof updateCall === 'function' ? updateCall(modelOf(statusesEntry())) : updateCall
  assert.equal(draft.nodes.find((node) => node.id === 'in-review').label, 'Under review')
  const description = findAll(rendered, 'textarea').find((node) => node.props.value === 'The PR is open.')
  assert.ok(description, 'the description is a field')
  assert.match(textOf(rendered), /Identifier/)
  assert.match(textOf(rendered), /Role/)
  assert.match(textOf(rendered), /Tracker/)
  assert.match(textOf(rendered), /read-only/)
  const stateCard = findAll(rendered, 'div').find((node) => node.props.className === 'wf-card' && textOf(node).includes('Identifier'))
  assert.equal(findAll(stateCard, 'select').length, 0, 'id, role and tracker are not selects')
})

test('an event shows start and end read-only and is edited by its four fields', () => {
  const { rendered, setters } = showWorkflows([statusesEntry()], {
    step: 'statuses',
    selectedArc: { from: 'in-review', to: 'in-progress' },
  })

  const cardTitles = findAll(rendered, 'div').filter((node) => node.props.className === 'wf-card-title')
  assert.equal(textOf(cardTitles[0]), 'Event')
  assert.match(textOf(rendered), /Fromin-review/)
  assert.match(textOf(rendered), /Toin-progress/)
  assert.match(textOf(rendered), /changes requested/)
  const whenCondition = findAll(rendered, 'input').find((input) => input.props.value === 'changes requested')
  whenCondition.props.onChange({ target: { value: 'the review asks for a fix' } })
  const updateCall = setters.at(-2)
  const draft = typeof updateCall === 'function' ? updateCall(modelOf(statusesEntry())) : updateCall
  assert.equal(draft.edges.find((edge) => edge.from === 'in-review' && edge.to === 'in-progress').when, 'the review asks for a fix')
  const writerValue = findAll(rendered, 'select').find((select) => select.props.value === 'requester')
  assert.ok(writerValue, 'the arc writer is a select')
  assert.match(textOf(rendered), /read-only/)
})

test('Save sends the whole draft to the model route', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url: String(url), options })
    return { ok: true, json: async () => ({ workflow: 'statuses', file: 'workflows/model/statuses.yml', entry: statusesEntry() }) }
  }
  try {
    const { rendered } = showWorkflows([statusesEntry()], { step: 'statuses' })
    findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Save').props.onClick()
    await new Promise((done) => setTimeout(done, 0))
    const sentItems = recordedCalls.filter((recordedCall) => String(recordedCall.url).includes('workflows/model'))
    assert.equal(sentItems.length, 1)
    assert.equal(sentItems[0].url, 'missions/api/workflows/model')
    const body = JSON.parse(sentItems[0].options.body)
    assert.equal(body.workflow, 'statuses')
    assert.equal(body.model.kind, 'statuses')
    assert.equal(body.model.nodes.length, 6)
    assert.equal(body.model.edges.length, 8)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Cancel returns the draft to the read file, without posting anything', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { recordedCalls.push(args); return { ok: true, json: async () => ({}) } }
  try {
    const { rendered, setters } = showWorkflows([statusesEntry()], { step: 'statuses', chosen: 'done' })
    const cancelAction = findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Cancel')
    assert.ok(cancelAction, 'Cancel is rendered')
    cancelAction.props.onClick()
    const draft = setters.findLast((value) => value && typeof value === 'object' && value.workflow === 'statuses')
    assert.equal(draft.nodes.find((node) => node.id === 'done').label, 'Done')
    assert.equal(recordedCalls.length, 0, 'Cancel writes nothing')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an action flow is a list entry, with its badge and its link', () => {
  // Given: a workflow homonymous with the flow, and the splitting flow.
  const { rendered, setters } = showWorkflows([workflowEntry({ workflow: 'splitting', title: 'Splitting' })], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:splitting',
  })

  // Then: the two entries share the list, the flow carries its badge and its link.
  const cardNodes = findAll(rendered, 'button').filter((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(cardNodes.length, 2, 'the workflows then the flows, a single list')
  const flow = cardNodes.find((node) => node.props['data-flow'] === 'splitting')
  assert.ok(flow, 'the flow has its card')
  assert.equal(flow.props['data-kind'], 'action-flow')
  assert.equal(flow.props['aria-pressed'], true, 'the card of the open flow is pressed')
  assert.match(textOf(flow), /Action flow/)
  assert.match(textOf(flow), /review/)
  assert.match(textOf(flow), /split/)
  assert.match(textOf(flow), /8 steps/)
  const workflow = cardNodes.find((node) => node.props['data-workflow'] === 'splitting')
  assert.ok(workflow, 'the homonymous workflow keeps its card')
  assert.equal(workflow.props['aria-pressed'], false, 'the open flow does not press the homonymous workflow')

  // When / Then: the click chooses the key of its type, flow prefixed.
  workflow.props.onClick()
  assert.equal(setters.at(-1), 'splitting')
  flow.props.onClick()
  assert.equal(setters.at(-1), 'action-flow:splitting', 'the prefixed key distinguishes a homonymous flow')
})

test('the action flow sheet carries Information and Procedure, and its procedure reads as lists', () => {
  const { rendered } = showWorkflows([workflowEntry()], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:splitting',
    tab: 'procedure',
  })

  const tabNodes = findAll(rendered, 'button').filter((node) => node.props.role === 'tab')
  assert.deepEqual(tabNodes.map(textOf), ['Information', 'Procedure'])
  assert.equal(tabNodes[1].props['aria-selected'], 'true')

  const text = textOf(rendered)
  for (const rubrique of ['Entry conditions', 'Steps', 'Gate', 'Interdictions', 'Exit proof']) {
    assert.match(text, new RegExp(rubrique), rubrique)
  }
  assert.match(text, /read-only/)
  const valueList = findAll(rendered, 'input').map((node) => node.props.value)
  for (const condition of actionFlowEntry().entry) assert.ok(valueList.includes(condition), condition)
  for (const forbiddenItem of actionFlowEntry().forbidden) assert.ok(valueList.includes(forbiddenItem), forbiddenItem)
  for (const labelText of ['Add a condition', 'Add a step', 'Add an interdiction']) {
    assert.ok(findAll(rendered, 'button').some((node) => textOf(node) === labelText), labelText)
  }
  assert.equal(findAll(rendered, 'svg').length, 0, 'a flow has no graph')
})

test('the information of a flow edits the title and shows the link read-only', () => {
  const { rendered, setters } = showWorkflows([workflowEntry()], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:splitting',
    tab: 'infos',
  })

  const fieldList = findAll(rendered, 'input')
  assert.equal(fieldList.some((node) => node.props.value === 'review'), false, 'the workflow is not edited')
  assert.equal(fieldList.some((node) => node.props.value === 'split'), false, 'the action is not edited')
  const codes = findAll(rendered, 'code').map(textOf)
  for (const fieldValue of ['splitting', 'review', 'split', 'When the PR is too big', 'session']) {
    assert.ok(codes.includes(fieldValue), fieldValue)
  }

  const titleText = fieldList.find((node) => node.props.value === 'Split an oversized PR')
  assert.ok(titleText, 'the title is edited')
  titleText.props.onChange({ target: { value: 'Split differently' } })
  const draft = setters
    .filter((value) => typeof value === 'function')
    .map((update) => update(actionFlowModelOf(actionFlowEntry())))
    .findLast((value) => value?.kind === 'action-flow')
  assert.equal(draft.title, 'Split differently')
})

test('the steps of a flow are added, removed and reordered', () => {
  const base = actionFlowModelOf(actionFlowEntry())
  const { rendered, setters } = showWorkflows([workflowEntry()], {
    actionFlows: [actionFlowEntry()],
    step: 'action-flow:splitting',
    tab: 'procedure',
  })
  const lastDraft = () => {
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

  findAll(rendered, 'button').find((node) => node.props['aria-label'] === 'Move step 1' && textOf(node) === '↓').props.onClick()
  assert.deepEqual(lastDraft().steps.slice(0, 2), ['Read the commits', 'Find the PR'], 'moving down swaps two steps')

  findAll(rendered, 'button').find((node) => textOf(node) === 'Add a step').props.onClick()
  assert.equal(lastDraft().steps.length, 9)
  assert.equal(lastDraft().steps.at(-1), 'New step')

  findAll(rendered, 'button').find((node) => node.props['aria-label'] === 'Remove step 1').props.onClick()
  assert.equal(lastDraft().steps.length, 7)
  assert.equal(lastDraft().steps[0], 'Read the commits')
})

test('Save posts an action flow to its route and updates the list', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  const rereadFlag = actionFlowEntry({ title: 'Split differently', steps: ['Read the commits', 'Find the PR'], gate: 'confirmed bounds' })
  globalThis.fetch = async (url, options) => {
    recordedCalls.push({ url: String(url), options })
    return { ok: true, json: async () => ({ flow: 'splitting', file: 'workflows/model/actions/splitting.yml', local: false, entry: rereadFlag }) }
  }
  try {
    const { rendered, setters } = showWorkflows([workflowEntry()], {
      actionFlows: [actionFlowEntry()],
      step: 'action-flow:splitting',
      tab: 'procedure',
      draft: actionFlowModelOf(rereadFlag),
    })

    findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Save').props.onClick()
    await new Promise((done) => setTimeout(done, 0))

    const sentItems = recordedCalls.filter((recordedCall) => String(recordedCall.url).includes('action-flows/model'))
    assert.equal(sentItems.length, 1)
    assert.equal(sentItems[0].url, 'missions/api/action-flows/model')
    const body = JSON.parse(sentItems[0].options.body)
    assert.equal(body.flow, 'splitting')
    assert.equal(body.model.kind, 'action-flow')
    assert.deepEqual(body.model.steps.slice(0, 2), ['Read the commits', 'Find the PR'])
    assert.equal(body.model.gate, 'confirmed bounds')
    assert.equal('local' in body.model, false, 'the storage does not leave in the YAML')

    const panelViews = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ workflows: [workflowEntry()], actionFlows: [actionFlowEntry()], writers: [], states: [] }))
      .filter((value) => value && Array.isArray(value.actionFlows))
    assert.ok(panelViews.some((viewNode) => viewNode.actionFlows[0].title === 'Split differently'), 'the list rereads the saved entry')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Cancel returns the flow to the read file, without posting anything', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { recordedCalls.push(args); return { ok: true, json: async () => ({}) } }
  try {
    const { rendered, setters } = showWorkflows([workflowEntry()], {
      actionFlows: [actionFlowEntry()],
      step: 'action-flow:splitting',
      tab: 'procedure',
      draft: actionFlowModelOf(actionFlowEntry({ title: 'Draft', steps: ['a single step'] })),
    })

    findAll(rendered, 'button').find((node) => textOf(node).trim() === 'Cancel').props.onClick()
    const base = actionFlowModelOf(actionFlowEntry({ title: 'Draft', steps: ['a single step'] }))
    const draft = setters
      .map((value) => (typeof value === 'function' ? value(base) : value))
      .findLast((value) => value?.kind === 'action-flow')
    assert.equal(draft.title, 'Split an oversized PR')
    assert.equal(draft.steps.length, 8)
    assert.equal(recordedCalls.length, 0, 'Cancel writes nothing')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the creation in the panel only asks for the title, the description and the type', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { recordedCalls.push(args); return { ok: true, json: async () => ({}) } }
  try {
    const { rendered, setters } = showWorkflows([workflowEntry()], { creating: true, tab: 'infos' })
    assert.match(textOf(rendered), /New workflow/)
    assert.match(textOf(rendered), /follow from it/)
    assert.match(textOf(rendered), /280 characters/)
    assert.equal(findAll(rendered, 'form').length, 1, 'a single form: the panel one')
    assert.equal(findAll(rendered, 'div').some((node) => /wf-modal/.test(node.props.className ?? '')), false, 'no modal')

    const formNode = findAll(rendered, 'form')[0]
    formNode.props.onSubmit({ preventDefault() {} })
    const errorList = setters.at(-1)
    assert.equal(errorList.title, 'The title is required.')
    assert.equal(errorList.key, undefined, 'no key field: it cannot be missing')
    assert.equal(errorList.document, undefined, 'no document field: it cannot be missing')
    assert.equal(recordedCalls.length, 0, 'an empty form writes nothing')
  } finally {
    globalThis.fetch = realFetch
  }
})

// --- Illustrated skin (MIS-170) ------------------------------------------
// A single illustrated theme: the structure lives once under data-skin="paper",
// the theme only brings its tokens and its rare decor variants.

const WITHOUT_IMAGES = SOURCE.replace(/[A-Za-z0-9+/=]{200,}/g, '')

function paletteOf(startValue) {
  const at = SOURCE.indexOf(startValue)
  assert.ok(at >= 0, `palette missing: ${startValue}`)
  const open = SOURCE.indexOf('{', at)
  const body = SOURCE.slice(open + 1, SOURCE.indexOf('}', open))
  const tokens = new Map()
  for (const match of body.matchAll(/--skin-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})/g)) tokens.set(match[1], match[2].toLowerCase())
  return tokens
}

function contrastValue(textValue, backgroundValue) {
  const luminance = (hex) => {
    const n = parseInt(hex.slice(1), 16)
    const channels = [n >> 16 & 255, n >> 8 & 255, n & 255].map((v) => {
      const c = v / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
  }
  const [highValue, lowValue] = [luminance(textValue), luminance(backgroundValue)].sort((a, b) => b - a)
  return (highValue + 0.05) / (lowValue + 0.05)
}

function themeRules() {
  const start = SOURCE.indexOf('const THEME_CSS = `')
  assert.ok(start >= 0)
  const css = SOURCE.slice(start, SOURCE.indexOf('\n`', start)).replace(/\/\*[\s\S]*?\*\//g, '')
  const ruleList = []
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim().replace(/\s+/g, ' ')
    if (selector) ruleList.push({ selector, body: match[2] })
  }
  return ruleList
}

const MANGA_LIGHT = '.missions-panel[data-skin="paper"][data-theme="manga"]'
const MANGA_DARK = ':root[data-ds-dark-theme] .missions-panel[data-skin="paper"][data-theme="manga"]'
const SHARED_CLASSES = ['missions-card', 'missions-rowitem', 'missions-toolbar', 'missions-tabs', 'missions-tab-count', 'missions-drawer-tabs']
const CONTRAST_THRESHOLDS = [7, 4.5, 4.5]

function treeTheme(theme, session = {}, viewNode = { loading: false, missions: [MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }, initial = [EMPTY_BAR, viewNode]) {
  const { api, ctx, registered } = load({ getItem: () => theme, setItem: () => {} }, initial, memorySession(session))
  api.apply(ctx)
  return registered.main({})
}

function themeRendering(theme, session = {}, viewNode) {
  return renderTree(treeTheme(theme, session, viewNode))
}

function themeFromStorage(storage) {
  const { api, ctx, registered } = load(storage, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const panelView = findAll(registered.main({}), 'div').find((node) => node.props.className === 'missions-panel')
  assert.ok(panelView, 'the panel is mounted')
  return panelView.props['data-theme']
}

test('the illustrated theme is unique and its skin stays shared', () => {
  // Given both themes rendered
  const manga = JSON.stringify(themeRendering('manga', { 'missions.tab': 'missions' }))
  const defaultSkin = JSON.stringify(themeRendering('default'))

  // When the dark skin overrides the light skin
  const lightItems = new Set([...paletteOf(MANGA_LIGHT).keys()])
  const darkItems = [...paletteOf(MANGA_DARK).keys()]

  // Then the skin is requested only by Naruto
  assert.match(manga, /"data-skin":"paper"/)
  assert.doesNotMatch(defaultSkin, /"data-skin"/)

  // Then the dark block names only tokens already defined in light
  assert.ok(lightItems.size > 0, 'the light palette carries its tokens')
  for (const nameValue of darkItems) assert.ok(lightItems.has(nameValue), `unknown dark token: ${nameValue}`)

  // Then the structure lives under data-skin and no theme rule copies it
  for (const cssClass of SHARED_CLASSES) {
    assert.match(SOURCE, new RegExp(`\\.missions-panel\\[data-skin="paper"\\] \\.${cssClass}[ ,{]`), `${cssClass} absent from the skin`)
    assert.doesNotMatch(SOURCE, new RegExp(`\\[data-theme="manga"\\] \\.${cssClass}\\b`), `${cssClass} duplicated by theme`)
  }
  assert.doesNotMatch(SOURCE, /\[data-skin="paper"\]\[data-theme="manga"\] \.missions-(card|group|toolbar|tabs|tab-count|drawer-tabs)\b/)
})

test('the Naruto palette keeps texts readable, light as dark', () => {
  // Given the light palette and its dark override
  const claire = paletteOf(MANGA_LIGHT)
  const darkValue = new Map([...claire, ...paletteOf(MANGA_DARK)])

  // When each text / background pair is measured
  const pairList = ['ink|page', 'ink-2|page-2', 'ink-3|page']

  // Then the texts stay above the thresholds, in both variants
  for (const [nameValue, tokens] of [['light', claire], ['dark', darkValue]]) {
    for (const [index, pairValue] of pairList.entries()) {
      const [inkValue, backgroundValue] = pairValue.split('|')
      assert.ok(tokens.get(inkValue) && tokens.get(backgroundValue), `${nameValue}: token missing for ${inkValue} on ${backgroundValue}`)
      const ratio = contrastValue(tokens.get(inkValue), tokens.get(backgroundValue))
      assert.ok(ratio >= CONTRAST_THRESHOLDS[index], `${nameValue}: ${inkValue} on ${backgroundValue} under the threshold (${ratio.toFixed(2)})`)
    }
  }

  // Then the dark theme follows the two attributes the host sets
  assert.ok(SOURCE.includes(MANGA_DARK), 'the dark variant targets root')
  assert.ok(SOURCE.includes(`body[data-ds-dark-theme] .missions-panel[data-skin="paper"][data-theme="manga"]`), 'the dark variant targets body')
})

test('the shared skin carries no Konoha constant', () => {
  // Given the skin rules, without any theme variant
  const partagees = themeRules().filter(({ selector }) => selector.includes('[data-skin="paper"]') && !selector.includes('[data-theme='))
  const textValue = partagees.map(({ selector, body }) => `${selector} {${body}}`).join('\n')

  // When the skin's share in the theme block is measured
  assert.ok(partagees.length > 50, 'the shared skin is indeed the bulk of the theme block')

  // Then it contains no image, glyph or hue specific to Naruto
  assert.doesNotMatch(textValue, /data:image|webp/i, 'no embedded image in the skin')
  assert.doesNotMatch(textValue, /Naruto|忍/, 'no Konoha glyph or name in the skin')
  assert.doesNotMatch(textValue, /#f2a26f|#a85526|#fbf4e6|#aec7a7/i, 'no hard-coded Naruto hue in the skin')
})

test('the Naruto theme keeps its photo, its kicker and its glyph', () => {
  // Given the Naruto theme mounted on the Missions view
  const flat = JSON.stringify(themeRendering('manga', { 'missions.tab': 'missions' }))

  // When the panel is rendered
  assert.match(flat, /"data-theme":"manga"/)
  assert.match(flat, /"data-skin":"paper"/)

  // Then the Konoha decor is intact: photo, kicker and mark
  assert.match(flat, /missions-hero-photo/)
  assert.match(flat, /data:image\/webp/)
  assert.match(flat, /Konoha · mission log/)
  assert.match(flat, /忍/)
})

const FRAME_HERO = '.missions-panel[data-skin="paper"] .missions-hero-frame'
const PHOTO_HERO = '.missions-panel[data-skin="paper"] .missions-hero-photo'
const PORTRAIT_HERO = '.missions-panel[data-skin="paper"] .missions-hero-avatar'
const BUBBLE_HERO = '.missions-panel[data-skin="paper"] .missions-hero-bubble'
const AIR_HERO = '.missions-panel[data-skin="paper"] .missions-hero-air'

/** The body of the skin rule, at the start of the line: the dark block precedes it. */
function skinRule(selector) {
  const at = SOURCE.indexOf(`\n${selector} {`)
  assert.ok(at >= 0, `skin rule missing: ${selector}`)
  return SOURCE.slice(at + selector.length + 1, SOURCE.indexOf('}', at))
}

test('the frame surrounds the banner and carries the photo', () => {
  // Given the rendered Naruto banner
  const renderedTree = treeTheme('manga', { 'missions.tab': 'missions' })
  const hero = findAll(renderedTree, 'div').find((node) => node.props.className === 'missions-hero')
  assert.ok(hero, 'the banner is mounted')

  // When its children and the frame rules are read
  const childNodes = hero.children.map((node) => node.props.className)
  const frameValue = rule(FRAME_HERO)
  const photo = skinRule(PHOTO_HERO)

  // Then the photo lives in a single frame, the banner's first child
  assert.deepEqual(childNodes, ['missions-hero-frame', 'missions-hero-air', 'missions-hero-bubble', 'missions-hero-avatar'])
  const image = hero.children[0].children
  assert.equal(image.length, 1, 'the frame carries only the photo')
  assert.equal(image[0].type, 'img')
  assert.equal(image[0].props.className, 'missions-hero-photo')
  assert.match(image[0].props.src, /^data:image\/webp;base64,/)

  // Then the frame surrounds the banner with the same border on both sides
  assert.match(frameValue, /position: absolute/)
  assert.match(frameValue, /inset: 9px 9px 0/)
  assert.match(frameValue, /box-sizing: border-box/)
  assert.match(frameValue, /width: calc\(100% - 18px\)/)
  assert.match(frameValue, /height: calc\(100% - 7\.5px\)/)
  assert.match(frameValue, /overflow: hidden/)
  assert.match(frameValue, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(frameValue, /border-radius: 6px/)
  assert.match(frameValue, /filter: saturate\(\.62\) contrast\(1\) brightness\(1\.08\)/)

  // Then the photo fills the frame, with no border, filter or overflow of its own
  assert.match(photo, /position: absolute/)
  assert.match(photo, /inset: 0/)
  assert.match(photo, /width: 100%/)
  assert.match(photo, /height: 100%/)
  assert.match(photo, /object-fit: cover/)
  assert.match(photo, /object-position: 50% 54%/)
  assert.doesNotMatch(photo, /filter/)
  assert.doesNotMatch(photo, /border/)
})

test('the dark theme filters the frame, border included', () => {
  // Given the two dark variants the host sets on the panel
  // When the banner's dark filter rule is reread
  const darkValue = SOURCE.match(/[^}]*\{ filter: saturate\(\.45\) brightness\(\.55\) contrast\(1\.02\); \}/)

  // Then the filter applies to the frame, which holds the border, never to the photo
  assert.ok(darkValue, 'the banner’s dark rule exists')
  assert.match(darkValue[0], /\.missions-hero-frame/)
  assert.doesNotMatch(darkValue[0], /\.missions-hero-photo/)
  assert.match(darkValue[0], /:root\[data-ds-dark-theme\]/)
  assert.match(darkValue[0], /body\[data-ds-dark-theme\]/)
})

test('the camera drift lasts fourteen seconds, with its framing reserve', () => {
  // Given the built bundle and its theme block
  // When the photo rule and the drift keyframes are extracted
  const photo = skinRule(PHOTO_HERO)
  const derive = lineOf('@keyframes missions-hero-drift')

  // Then the photo is framed with reserve, then drifts from one edge to the other
  assert.match(photo, /--hero-scale: 1\.12/)
  assert.match(photo, /--hero-pan: 4%/)
  // Then the zoom reserve covers the pan: no edge can appear
  const echelle = Number(photo.match(/--hero-scale: ([\d.]+)/)[1])
  const pan = Number(photo.match(/--hero-pan: ([\d.]+)%/)[1])
  assert.ok(pan <= (echelle - 1) * 50, 'the reserve covers the pan')
  assert.match(photo, /transform: scale\(var\(--hero-scale\)\)/)
  assert.match(photo, /animation: missions-hero-drift 14s ease-in-out infinite alternate/)

  // Then the round trip returns exactly to the start: the seam is invisible
  assert.match(derive, /from \{ transform: scale\(var\(--hero-scale, 1\.12\)\) translateX\(calc\(-1 \* var\(--hero-pan, 4%\)\)\); \}/)
  assert.match(derive, /to \{ transform: scale\(var\(--hero-scale, 1\.12\)\) translateX\(var\(--hero-pan, 4%\)\); \}/)
})

test('narrow docks keep a minimum amplitude', () => {
  // Given the two width steps of the banner
  // Then the pan does not go below 28 px and the zoom grows to cover it
  assert.match(SOURCE, /--hero-scale: 1\.28; --hero-pan: max\(6%, 28px\)/)
  assert.match(SOURCE, /--hero-scale: 1\.36; --hero-pan: max\(6%, 28px\)/)
})

test('the portrait, the badge and the bubble align on the ring', () => {
  // Given the Konoha banner mounted under the paper skin
  const renderedTree = treeTheme('manga', { 'missions.tab': 'missions' })
  const hero = findAll(renderedTree, 'div').find((node) => node.props.className === 'missions-hero')

  // When the portrait and bubble rules are extracted
  const portrait = rule(PORTRAIT_HERO)
  const bubbleValue = rule(BUBBLE_HERO)

  // Then neither carries an animation: the decor moves, not them
  assert.doesNotMatch(portrait, /animation/)
  assert.doesNotMatch(bubbleValue, /animation/)

  // Then their geometry shares the ring axis and the circle center
  assert.match(portrait, /right: 21px; bottom: 10\.5px; width: 112px; height: 112px/)
  assert.match(portrait, /box-shadow: 0 0 0 1\.5px var\(--skin-ink\), 4px 4px 0 var\(--skin-shadow\)/)
  assert.match(bubbleValue, /right: 149px; bottom: 69\.5px/)
  assert.match(bubbleValue, /transform: translateY\(50%\)/)
  assert.match(bubbleValue, /box-shadow: 2px 2px 0 var\(--skin-shadow\)/)
  assert.match(rule(`${BUBBLE_HERO}::after`), /right: -7px; bottom: calc\(50% - 6\.25px\)/)

  // Then the badge aligns on the ring's right edge
  const actions = rule('.missions-panel[data-skin="paper"] .missions-head--hero .missions-actions')
  assert.match(actions, /right: 19px/)

  // Then the bubble keeps its text: a title and a subtitle, intact
  const bubbleNode = hero.children.find((node) => node.props.className === 'missions-hero-bubble')
  assert.deepEqual(bubbleNode.children.map((node) => node.type), ['b', 'span'])
  assert.match(textOf(bubbleNode.children[0]), /^\d+ missions?!$/)
  assert.match(textOf(bubbleNode.children[1]), /^\d+ projects?$/)
  assert.match(rule(`${BUBBLE_HERO} b`), /font-size: 11px/)
  assert.match(rule(`${BUBBLE_HERO} span`), /font-size: 8\.5px/)
  assert.doesNotMatch(rule(`${BUBBLE_HERO} b`), /animation/)
  assert.doesNotMatch(rule(`${BUBBLE_HERO} span`), /animation/)
})

test('the narrow banner keeps the ring nine pixels from the edge', () => {
  // Given the narrow width step of the banner
  const startValue = SOURCE.indexOf('@container (max-width: 760px) {')
  assert.ok(startValue >= 0, 'the narrow step exists')

  // When its rule block is extracted up to the closing brace
  const blockValue = SOURCE.slice(startValue, SOURCE.indexOf('\n}', startValue) + 2)

  // Then the banner and the head shortening together
  assert.match(blockValue, /\.missions-hero \{ height: 150px; \}/)

  // Then the portrait shrinks without taking back the skin anchor
  assert.match(blockValue, /\.missions-hero-avatar \{ width: 84px; height: 84px; \}/)
  assert.doesNotMatch(blockValue, /missions-hero-avatar \{[^}]*(?:right|bottom):/)

  // Then the bubble disappears and the badge keeps its edge, without a local override
  assert.match(blockValue, /\.missions-hero-bubble \{ display: none; \}/)
  assert.doesNotMatch(blockValue, /missions-actions/)
})

test('the mist slides one whole tile per cycle', () => {
  // Given the frame mist layer and its keyframes
  // When the pseudo-element rule and the translation are read
  const brume = rule(`${FRAME_HERO}::before`)
  const slideValue = lineOf('@keyframes missions-hero-mist')

  // Then two layers tiled horizontally, one period per cycle
  assert.match(brume, /width: 200%/)
  assert.match(brume, /background-size: 50% 100%, 25% 100%/)
  assert.match(brume, /background-repeat: repeat-x/)
  assert.match(brume, /mix-blend-mode: screen/)
  assert.match(brume, /mask-image: linear-gradient\(#000 0 62%/)
  assert.match(brume, /animation: missions-hero-mist 60s linear infinite/)

  // Then the translation is one tile of each layer: the cycle closes
  assert.match(slideValue, /from \{ transform: translate3d\(0, 0, 0\); \}/)
  assert.match(slideValue, /to \{ transform: translate3d\(-50%, 0, 0\); \}/)
})

test('the light sweeps the frame then goes out off-screen', () => {
  // Given the frame light layer and its keyframes
  // When the pseudo-element rule and the crossing are read
  const lumiere = rule(`${FRAME_HERO}::after`)
  const balayage = lineOf('@keyframes missions-hero-sweep')

  // Then the band is decorative and crossed in less than half the cycle
  assert.match(lumiere, /pointer-events: none/)
  assert.match(lumiere, /mix-blend-mode: screen/)
  assert.match(lumiere, /animation: missions-hero-sweep 12s linear infinite/)
  assert.match(balayage, /0% \{ transform: translateX\(-130%\); \}/)
  assert.match(balayage, /45% \{ transform: translateX\(130%\); \}/)

  // Then it ends off-screen on the right and starts again off-screen on the left
  assert.match(balayage, /100% \{ transform: translateX\(130%\); \}/)
})

test('nine dust motes rise and fade at both ends of the cycle', () => {
  // Given the rendered Naruto banner
  const renderedTree = treeTheme('manga', { 'missions.tab': 'missions' })
  const hero = findAll(renderedTree, 'div').find((node) => node.props.className === 'missions-hero')

  // When the air layer and its keyframes are read
  const air = hero.children.find((node) => node.props.className === 'missions-hero-air')
  const grain = rule(`${AIR_HERO} i`)
  const mountedValue = lineOf('@keyframes missions-hero-mote')

  // Then nine grains, each with its position and its delay, on the layer's single cadence
  assert.equal(air.children.length, 9)
  for (const node of air.children) {
    assert.equal(node.type, 'i')
    assert.match(node.props.style.left, /^\d+%$/)
    assert.match(node.props.style.animationDelay, /^-\d+\.\d\ds$/)
    assert.equal(node.props.style.animationDuration, undefined)
  }

  // Then each mounted in its own loop, invisible at both ends
  const retards = air.children.map((node) => node.props.style.animationDelay)
  assert.equal(new Set(retards).size, 9, 'each grain has its own delay')
  assert.match(grain, /width: 3px; height: 3px/)
  // Then the dust keeps its light color in dark theme, where --skin-page is black
  assert.match(grain, /background: rgb\(255 249 235 \/ \.82\)/)
  assert.match(grain, /animation: missions-hero-mote 9s linear infinite/)
  assert.match(mountedValue, /0% \{ transform: translate3d\(0, 16px, 0\) scale\(\.7\); opacity: 0; \}/)
  assert.match(mountedValue, /100% \{ transform: translate3d\(6px, -54px, 0\) scale\(1\.05\); opacity: 0; \}/)
})

test('the banner animations only touch transform and opacity', () => {
  // Given the four keyframes of the decor
  const keyframes = ['missions-hero-drift', 'missions-hero-mist', 'missions-hero-sweep', 'missions-hero-mote']

  // When each keyframe is read
  // Then none moves a layout, paint or shadow property
  for (const nameValue of keyframes) {
    const blockValue = lineOf(`@keyframes ${nameValue}`)
    assert.ok(blockValue.includes(`@keyframes ${nameValue}`), `keyframe missing: ${nameValue}`)
    assert.doesNotMatch(blockValue, /(?:^|[\s;{])(width|height|top|left|margin|box-shadow|filter)\s*:/)
  }
})

test('the dust cadence is the same in the CSS and the markup', () => {
  // Given the period named in the markup block and the CSS declaration
  const blockValue = SOURCE.slice(SOURCE.indexOf('const HERO_MOTES = '), SOURCE.indexOf('const THEME_CSS = '))
  const periodValue = Number(blockValue.match(/period: (\d+),/)[1])
  const declaration = lineOf('animation: missions-hero-mote')

  // Then the CSS animates the dust on that period
  assert.match(declaration, new RegExp(`animation: missions-hero-mote ${periodValue}s linear infinite`))
})

test('reduced motion cuts the four banner animations', () => {
  // Given the reduced-motion block dedicated to the banner
  const at = SOURCE.indexOf(`@media (prefers-reduced-motion: reduce) {\n  ${PHOTO_HERO}`)
  assert.ok(at >= 0, 'the banner has its own reduced-motion block')

  // When the cut selectors are read
  const blockValue = SOURCE.slice(at, SOURCE.indexOf('\n}', at))

  // Then the photo returns to its original framing, without zoom or drift
  assert.match(blockValue, /{ animation: none; transform: none; }/)

  // Then the mist, the light and the dust stop too
  for (const selectorNode of [`${FRAME_HERO}::before`, `${FRAME_HERO}::after`, `${AIR_HERO} i`]) {
    assert.ok(blockValue.includes(selectorNode), `animation not cut: ${selectorNode}`)
  }
})

test('the banner animations only live under the paper skin', () => {
  // Given all the rules of the theme block
  const ruleList = themeRules()

  // When those declaring a banner animation are kept
  const animees = ruleList.filter(({ body }) => /animation: missions-hero-/.test(body))

  // Then each declaration is carried by the paper skin, never the bare skin
  assert.ok(animees.length >= 3, 'the three animations are declared')
  for (const { selector } of animees) {
    assert.ok(selector.startsWith('.missions-panel[data-skin="paper"] '), `animation outside the skin: ${selector}`)
  }
})

test('the Default theme mounts neither banner nor animation', () => {
  // Given the Default theme
  // When the panel is rendered
  const flat = JSON.stringify(themeRendering('default'))

  // Then it carries neither the Konoha decor nor its animations
  assert.doesNotMatch(flat, /missions-hero/)
  assert.doesNotMatch(flat, /missions-hero-drift|missions-hero-mist|missions-hero-sweep|missions-hero-mote/)
})

test('the source keeps no trace of the Christmas theme', () => {
  // Given the source and the bundle, embedded images set aside
  const sources = [WITHOUT_IMAGES, WITHOUT_IMAGES.replace(/\s+/g, ' ')]

  // When each pattern of the removed theme is searched
  const motifs = [/noel/i, /no\u00ebl/i, /snow/i, /flocon/i, /❄/, /missions-hero-scene/, /missions-empty-scene/, /missions-snowflake-turn/]

  // Then none appears
  for (const source of sources) {
    for (const patternValue of motifs) assert.doesNotMatch(source, patternValue, `remaining trace: ${patternValue}`)
  }
})

test('the theme selector offers Default then Naruto', () => {
  // Given
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'missions'])
  api.apply(ctx)
  const themeSelect = findAll(registered.main({}), 'ThemeSelect')[0]
  assert.ok(themeSelect, 'the theme selector is mounted')

  // When
  const select = findAll(renderTree(themeSelect), 'select').find((node) => node.props['aria-label'] === 'Theme')

  // Then
  assert.ok(select, 'the “Theme” select is rendered')
  assert.deepEqual(select.children.map((option) => option.props.value), ['default', 'manga'])
  assert.deepEqual(select.children.map((option) => textOf(option)), ['Default', 'Naruto'])
  assert.equal(select.props.value, 'default')
})

test('THEMES declares the two themes in order', () => {
  // Given
  const startValue = SOURCE.indexOf('const THEMES = [')
  assert.ok(startValue >= 0, 'THEMES is declared')

  // When
  const blockValue = SOURCE.slice(startValue, SOURCE.indexOf('\n    ]', startValue))

  // Then
  const entryList = [...blockValue.matchAll(/\{ id: '([^']+)', label: '([^']+)' \}/g)].map((match) => [match[1], match[2]])
  assert.deepEqual(entryList, [['default', 'Default'], ['manga', 'Naruto']])
})

test('a stored noel theme falls back to Default, selector included', () => {
  // Given a storage still keeping the removed theme identifier
  const stockage = { getItem: () => 'noel', setItem: () => {} }
  const { api, ctx, registered } = load(stockage, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const tree = registered.main({})

  // When the panel and its selector read that storage
  const panelView = findAll(tree, 'div').find((node) => node.props.className === 'missions-panel')
  const select = findAll(renderTree(findAll(tree, 'ThemeSelect')[0]), 'select')
    .find((node) => node.props['aria-label'] === 'Theme')

  // Then the current theme is Default, without an illustrated skin
  assert.equal(panelView.props['data-theme'], 'default')
  assert.equal(panelView.props['data-skin'], undefined)
  assert.equal(select.props.value, 'default')
  assert.equal(select.children.length, 2)
  assert.equal(themeFromStorage(stockage), 'default')
})

test('an unknown stored theme falls back to Default', () => {
  // Given
  const stockage = { getItem: () => 'sapin', setItem: () => {} }

  // When
  const theme = themeFromStorage(stockage)

  // Then
  assert.equal(theme, 'default')
})

test('an absent storage leaves the panel in Default', () => {
  // Given
  const stockage = undefined

  // When
  const theme = themeFromStorage(stockage)

  // Then
  assert.equal(theme, 'default')
})

test('a failing storage leaves the panel in Default', () => {
  // Given
  const stockage = { getItem: () => { throw new Error('blocked') }, setItem: () => {} }

  // When
  const theme = themeFromStorage(stockage)

  // Then
  assert.equal(theme, 'default')
})

test('changing theme writes missions.theme and counts the gesture', () => {
  // Given
  const writeList = []
  const stockage = { getItem: () => 'manga', setItem: (keyName, fieldValue) => writeList.push([keyName, fieldValue]) }
  const { api, ctx, registered, setters } = load(stockage, [EMPTY_BAR, openView(DASH_MISSIONS)], memorySession())
  api.apply(ctx)
  const select = findAll(renderTree(findAll(registered.main({}), 'ThemeSelect')[0]), 'select')
    .find((node) => node.props['aria-label'] === 'Theme')
  const spy = usageSpy()

  try {
    // When
    select.props.onChange({ target: { value: 'default' } })

    // Then
    assert.deepEqual(writeList, [['missions.theme', 'default']])
    assert.ok(setters.includes('default'), 'the current theme becomes Default again')
    spy.gestureEntry('action.theme', 'default')
  } finally {
    spy.restore()
  }
})

/*
 * Batch archiving: the Done list archives exactly the displayed rows,
 * in two clicks, and one row's refusal does not undo the others. The harness
 * mounts the panel on the Done tab; the button and its note live in
 * `MissionsView`, which holds them from a stateless component above the
 * panelView.
 */
const BATCH_DONE = [
  { key: 'MIS-1', title: 'alpha one', state: 'done', type: 'bug', priority: 'high', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T12:00:00Z' },
  { key: 'MIS-2', title: 'alpha two', state: 'done', type: 'bug', priority: 'normal', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T11:00:00Z' },
  { key: 'MIS-3', title: 'beta three', state: 'done', type: 'story', priority: 'low', project: 'missions', projectName: 'Missions', updatedAt: '2026-11-09T10:00:00Z' },
]

/** The panel on Done: the list, the badge count and the drawer selection. */
function mountDoneBatch(missions, { count = missions.length, selected = null, query = '' } = {}) {
  const view = { loading: false, missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const doneView = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w', count }
  const panelView = [
    EMPTY_BAR, view, 'done', '', EMPTY_BAR.filters, selected, 'default', null,
    EMPTY_BAR, doneView, '', { ...EMPTY_BAR.filters, state: ['done'] },
  ]
  const { api, ctx, registered, setters, queue, resetHooks } = load(undefined, [...panelView])
  api.apply(ctx)
  const renderedView = ({ query: nextQuery = query, missions: nextMissions = missions } = {}) => {
    resetHooks()
    queue.length = 0
    queue.push(...panelView)
    // Done reads its own query and filters: index 10 is `doneQuery`, not the
    // open list's query at index 3. A silent refresh only replaces the read.
    queue[9] = { ...doneView, missions: nextMissions }
    queue[10] = nextQuery
    return findAll(registered.main({}), 'MissionsView')[0]
  }
  const renderedTree = (options) => renderTree(renderedView(options))
  return { setters, renderedTree, renderedView }
}

/** The panel mounted on Done, with the checklist index and the drawer. */
function mountDone({ query = '', filters = {}, checklists = null, selected = null, missions = BATCH_DONE } = {}) {
  const openedNode = { loading: false, missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const close = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w', count: missions.length }
  const stateList = [
    EMPTY_BAR,
    openedNode,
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
    checklists,
    null,
    null,
    // The scan revision and the gesture lock, after the Tasks badge.
    null, 0, false,
  ]
  const harness = load(undefined, stateList, memorySession())
  harness.api.apply(harness.ctx)
  const tree = harness.registered.main({})
  const viewNode = findAll(tree, 'MissionsView')[0]
  assert.ok(viewNode, 'the Done view is mounted')
  return { ...harness, tree, viewNode }
}

/** The batch button, whatever its state, in the list bar. */
function batchButton(tree) {
  return findAll(tree, 'button').find((node) => /missions-batch-btn/.test(node.props.className ?? '')) ?? null
}

/** The last note set by the batch gesture: it travels in the component state. */
function batchNote(setters) {
  return setters
    .filter((value) => value && typeof value === 'object' && 'note' in value)
    .at(-1)?.note ?? null
}

/** A fake `fetch` that answers the batch route and records each request. */
function fakeBatchFetch(answerValue) {
  const recordedCalls = []
  const realValue = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    recordedCalls.push({ url: String(url), body: options.body ? JSON.parse(options.body) : null })
    const givenValue = typeof answerValue === 'function' ? answerValue(String(url), options) : answerValue
    if (givenValue && givenValue.answerValue) {
      return givenValue.answerValue
    }
    return { ok: true, status: 200, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  return { recordedCalls, renderAgain: () => { globalThis.fetch = realValue } }
}

test('the batch button only exists in Done and counts the displayed rows', () => {
  // The open list does not receive the prop: no batch button.
  const openNode = renderTree(mountPanel([EMPTY_BAR, openView(DASH_MISSIONS.filter((mission) => mission.state !== 'done')), 'missions']))
  assert.equal(batchButton(openNode), null, 'the open list does not carry the batch gesture')

  // Done carries it, counted on the tree rows: three done, the
  // query keeps two.
  const { renderedTree } = mountDoneBatch(BATCH_DONE, { query: 'alpha' })
  const renderedButton = batchButton(renderedTree())
  assert.ok(renderedButton, 'Done carries the batch button')
  assert.equal(renderedButton.props['aria-label'], 'Archive 2 missions')
  assert.equal(renderedButton.props.title, 'Archive 2 missions')
  assert.equal(renderedButton.props.disabled, false)

  // Zero rows displayed: the button stays, disabled, and names no row.
  const emptyValue = batchButton(renderedTree({ query: 'zzz' }))
  assert.ok(emptyValue, 'the button stays in the bar')
  assert.equal(emptyValue.props.disabled, true)
  assert.equal(emptyValue.props['aria-label'], 'Archive 0 missions')
  // The tree reuses its `emptyText` under a query with no row: Done
  // therefore inherits its own text, not the generic filter text.
  // Tree behavior, recorded in the sheet, not a regression.
  assert.match(textOf(renderTree({ ...renderedTree({ query: 'zzz' }) })), /No done mission declared on this machine\./)
})

test('the confirmed batch sends only the displayed keys', async () => {
  const fetchLot = fakeBatchFetch(null)
  try {
    const { renderedTree } = mountDoneBatch(BATCH_DONE, { query: 'alpha' })
    const renderedButton = batchButton(renderedTree())
    await renderedButton.props.onClick()
    await renderedButton.props.onClick()

    const sentItems = fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive-batch')
    assert.equal(sentItems.length, 1, 'a single send for the batch')
    assert.deepEqual(sentItems[0].body, { keys: ['MIS-1', 'MIS-2'], projects: { 'MIS-1': 'missions', 'MIS-2': 'missions' } }, 'the sent keys are exactly the visible rows')
  } finally {
    fetchLot.renderAgain()
  }
})

test('two clicks: the first arms without a request, the second sends once', async () => {
  const fetchLot = fakeBatchFetch({
    answerValue: {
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
    const { setters, renderedTree } = mountDoneBatch(BATCH_DONE, { query: 'alpha' })
    const renderedButton = batchButton(renderedTree())

    await renderedButton.props.onClick()
    assert.equal(fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive-batch').length, 0, 'the first click sends nothing')
    const armedFlag = batchNote(setters)
    assert.match(armedFlag.text, /missions\/archives\//, 'the note says where the folders go')
    assert.match(armedFlag.text, /Click again to confirm/)

    // The next render carries the armed state: the label and the tooltip name the
    // confirmation, and the button keeps both keys.
    const confirmedValue = batchButton(renderedTree())
    assert.equal(confirmedValue.props['aria-label'], 'Confirm — archive 2 missions')
    assert.match(confirmedValue.props.className, /missions-batch-btn--armed/)

    // The same node, not a new render: a remounted component starts from a fresh
    // guard, as a React remount does — it is the same gesture that must
    // remember the first click.
    await renderedButton.props.onClick()
    assert.equal(fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive-batch').length, 1, 'the second click sends once')
    assert.match(batchNote(setters).text, /Archived 2 mission folders to missions\/archives\/\./)
  } finally {
    fetchLot.renderAgain()
  }
})

test('a list change between the two clicks re-arms instead of sending', async () => {
  const fetchLot = fakeBatchFetch(null)
  try {
    const { setters, renderedTree } = mountDoneBatch(BATCH_DONE, { query: 'alpha' })
    await batchButton(renderedTree()).props.onClick()
    assert.match(batchNote(setters).text, /This moves 2 mission folders/)

    // The search is emptied: the displayed list goes from two to three rows.
    const nextItem = batchButton(renderedTree({ query: '' }))
    assert.doesNotMatch(nextItem.props.className, /missions-batch-btn--armed/, 'the button is no longer in the confirmation state')
    await nextItem.props.onClick()

    assert.equal(fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive-batch').length, 0, 'no key of the old list is sent')
    assert.match(batchNote(setters).text, /This moves 3 mission folders/, 'the click armed the new list')

    const armedFlag = batchButton(renderedTree({ query: '' }))
    assert.match(armedFlag.props.className, /missions-batch-btn--armed/)
    assert.equal(armedFlag.props['aria-label'], 'Confirm — archive 3 missions')

    // The same guard applies to a silent reread: one more closed row
    // in the Done read changes the displayed list without touching the
    // filters, and the next click arms the new list.
    const closedNode = { ...BATCH_DONE[2], key: 'MIS-4', title: 'delta four' }
    const rafraichi = batchButton(renderedTree({ query: '', missions: [...BATCH_DONE, closedNode] }))
    assert.doesNotMatch(rafraichi.props.className, /missions-batch-btn--armed/)
    await rafraichi.props.onClick()
    assert.equal(fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive-batch').length, 0, 'a silent refresh is never confirmed blindly')
    assert.match(batchNote(setters).text, /This moves 4 mission folders/)
  } finally {
    fetchLot.renderAgain()
  }
})

test('a partial refusal is said and leaves the refused rows in the list', async () => {
  const fetchLot = fakeBatchFetch({
    answerValue: {
      ok: true,
      status: 200,
      json: async () => ({
        archived: [{ key: 'MIS-1', folder: 'MIS-1', archived: 'missions/archives/MIS-1' }],
        refused: [{ key: 'MIS-2', error: 'MIS-2 is not done' }],
      }),
    },
  })
  try {
    const { setters, renderedTree } = mountDoneBatch(BATCH_DONE)
    const renderedButton = batchButton(renderedTree())
    await renderedButton.props.onClick()
    await renderedButton.props.onClick()

    const note = batchNote(setters)
    assert.equal(note.error, true)
    assert.match(note.text, /Archived 1 of 2; 1 refused: MIS-2 \(MIS-2 is not done\)/)

    // Only the archived row leaves the list: the one that refused stays.
    const remainingItems = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [{ key: 'MIS-1' }, { key: 'MIS-2' }, { key: 'MIS-3' }], count: 3 }))
      .filter((next) => next && Array.isArray(next.missions) && next.missions.length === 2)
    assert.ok(remainingItems.length >= 1, 'the removal follows only the archived ones')
    for (const restant of remainingItems) {
      assert.deepEqual(restant.missions.map((mission) => mission.key), ['MIS-2', 'MIS-3'])
    }
  } finally {
    fetchLot.renderAgain()
  }
})

test('a route failure removes no row and leaves the button re-armable', async () => {
  const fetchLot = fakeBatchFetch({ answerValue: { ok: false, status: 502, json: async () => ({ error: 'done missions: token missing' }) } })
  try {
    const { setters, renderedTree } = mountDoneBatch(BATCH_DONE)
    const renderedButton = batchButton(renderedTree())
    await renderedButton.props.onClick()
    await renderedButton.props.onClick()

    const note = batchNote(setters)
    assert.equal(note.error, true)
    assert.match(note.text, /Archive failed: done missions: token missing/)
    const removedValue = setters.filter((value) => typeof value === 'function' && value({ missions: [{ key: 'MIS-1' }] }).missions.length === 0)
    assert.equal(removedValue.length, 0, 'no row is removed')

    // A failure re-arms: the next click asks for confirmation again without sending.
    await batchButton(renderedTree()).props.onClick()
    assert.equal(fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/archive-batch').length, 1)
    assert.match(batchNote(setters).text, /Click again to confirm/)
  } finally {
    fetchLot.renderAgain()
  }
})

test('the batch removes the rows, decrements the count and closes the drawer', async () => {
  const fetchLot = fakeBatchFetch({
    answerValue: {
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
    // The drawer shows a mission of the batch: it must close with it.
    const { setters, renderedTree } = mountDoneBatch(BATCH_DONE, { count: 4, selected: BATCH_DONE[0] })
    const renderedButton = batchButton(renderedTree())
    await renderedButton.props.onClick()
    await renderedButton.props.onClick()

    const reduits = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: BATCH_DONE.map((mission) => ({ key: mission.key })), count: 4 }))
    // Each removal reducer returns the same trimmed list: the view and the drawer
    // read the same archived keys.
    const retraits = reduits.filter((next) => next && Array.isArray(next.missions) && next.missions.length === 1)
    assert.ok(retraits.length >= 2, 'the view and the count follow the two archived ones')
    for (const retrait of retraits) {
      assert.deepEqual(retrait.missions.map((mission) => mission.key), ['MIS-3'], 'the archived rows leave both copies')
    }
    assert.ok(reduits.some((next) => next.count === 2), 'the Done count decreases by the archived number')

    // The drawer open on an archived mission is closed; an updater returns null.
    const closeAction = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], count: 4, key: 'MIS-1' }))
      .some((next) => next === null)
    assert.equal(closeAction, true, 'the drawer closes on the archived mission')

    // A single silent reread of Done, without waiting.
    const relues = fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/list?done=1&refresh=1')
    assert.equal(relues.length, 1)
  } finally {
    fetchLot.renderAgain()
  }
})

test('the batch counts on the confirmed click only, with its key count', async () => {
  const fetchLot = fakeBatchFetch(null)
  try {
    const { renderedTree } = mountDoneBatch(BATCH_DONE, { query: 'alpha' })
    const renderedButton = batchButton(renderedTree())
    await renderedButton.props.onClick()
    const usageArme = fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage')
    assert.equal(usageArme.length, 0, 'arming counts nothing')

    await renderedButton.props.onClick()
    const usage = fetchLot.recordedCalls.filter((recordedCall) => recordedCall.url === 'missions/api/usage')
    assert.equal(usage.length, 1, 'a single usage POST')
    assert.deepEqual(usage[0].body, { element: 'mission.archive.batch', detail: '2' })
  } finally {
    fetchLot.renderAgain()
  }
})

test('the button says its state, its note is a status region, and the send disables it', async () => {
  let resolveBatch
  const batchResponse = new Promise((resolve) => { resolveBatch = resolve })
  const realValue = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url) === 'missions/api/archive-batch') {
      return batchResponse.then(() => ({ ok: true, status: 200, json: async () => ({ archived: [], refused: [] }) }))
    }
    return { ok: true, status: 200, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
  }
  try {
    const { setters, renderedTree } = mountDoneBatch(BATCH_DONE, { query: 'alpha' })
    const renderedButton = batchButton(renderedTree())
    await renderedButton.props.onClick()
    const armedFlag = batchButton(renderedTree())
    // The note is a status region, and the armed button stays active.
    const notes = findAll(renderedTree(), 'p').filter((node) => node.props.role === 'status')
    assert.ok(notes.some((node) => /Click again to confirm/.test(textOf(node))))
    assert.equal(armedFlag.props.disabled, false)

    // The send in progress disables the button and announces it.
    const sendingState = renderedButton.props.onClick()
    const inProgressValue = batchButton(renderedTree())
    assert.equal(inProgressValue.props.disabled, true, 'the button is inactive during the send')
    assert.equal(inProgressValue.props.title, 'Archiving…')
    assert.equal(inProgressValue.props['aria-label'], 'Archiving…')
    assert.equal(inProgressValue.props['aria-busy'], 'true')

    resolveBatch()
    await sendingState
    assert.match(batchNote(setters).text, /Archived 0 mission folders/)
  } finally {
    globalThis.fetch = realValue
  }
})

test('a batch of a single archived one does not close another mission drawer', async () => {
  const fetchLot = fakeBatchFetch({
    answerValue: {
      ok: true,
      status: 200,
      json: async () => ({
        archived: [{ key: 'MIS-1', folder: 'MIS-1', archived: 'missions/archives/MIS-1' }],
        refused: [],
      }),
    },
  })
  try {
    // Given: the drawer shows a mission the batch does not archive.
    const { setters, renderedTree } = mountDoneBatch(BATCH_DONE, { count: 4, selected: BATCH_DONE[2] })
    const renderedButton = batchButton(renderedTree())

    // When: the two clicks of the batch archive a single row.
    await renderedButton.props.onClick()
    await renderedButton.props.onClick()

    // Then: the selection survives the list gesture.
    const closureList = setters
      .filter((value) => typeof value === 'function')
      .map((update) => update({ missions: [], count: 4, key: 'MIS-3' }))
      .filter((next) => next === null)
    assert.equal(closureList.length, 0, 'the drawer keeps a mission outside the batch')
  } finally {
    fetchLot.renderAgain()
  }
})

test('the card and the detail head carry the Local badge, and only for a local one', () => {
  const local = showWorkflows([workflowEntry({ local: true })], { tab: 'infos' })
  const cardNode = findAll(local.rendered, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  const badgeList = findAll(cardNode, 'span').filter((node) => node.props.className === 'wf-pick-local')
  assert.equal(badgeList.length, 1, 'the card carries the badge')
  assert.equal(textOf(badgeList[0]), 'Local')
  const headLine = findAll(local.rendered, 'div').find((node) => node.props.className === 'wf-detail-head')
  assert.ok(headLine, 'the detail head is rendered')
  assert.match(textOf(headLine), /Local/, 'the detail head carries the badge')

  const versionedFlag = showWorkflows([workflowEntry({ local: false })]).rendered
  const versionedCard = findAll(versionedFlag, 'button').find((node) => /missions-card--pick/.test(node.props.className ?? ''))
  assert.equal(findAll(versionedCard, 'span').filter((node) => node.props.className === 'wf-pick-local').length, 0)
  assert.match(rule('.wf-pick-local'), /color: #8250df/, 'the local badge has its hue, distinct from the type')
  assert.match(rule('.wf-pick-summary'), /white-space: pre-line/)
  assert.match(rule('.wf-pick-summary'), /-webkit-line-clamp: 2/)
})

test('Information renders the description as a textarea and versioning as a switch', () => {
  const { rendered, setters } = showWorkflows([workflowEntry({ local: false })], { tab: 'infos' })
  const description = findAll(rendered, 'textarea')[0]
  assert.ok(description, 'the description is a textarea')
  assert.ok(Number(description.props.rows) >= 3)
  assert.equal(description.props.maxLength, 280)

  const versionedFlag = findAll(rendered, 'button').find((node) => node.props.role === 'switch')
  assert.ok(versionedFlag, 'the switch is in Information')
  assert.equal(versionedFlag.props['aria-checked'], 'true', 'versioned by default')

  const beforeCall = setters.length
  versionedFlag.props.onClick()
  const updateList = setters.slice(beforeCall).filter((value) => typeof value === 'function')
  assert.ok(updateList.length, 'the switch marks the draft')
  const toggleState = updateList[0](modelOf(workflowEntry({ local: false })))
  assert.equal(toggleState.local, true, 'unchecking stores locally')
  assert.notDeepEqual(toggleState, modelOf(workflowEntry({ local: false })), 'the draft becomes dirty')

  const local = showWorkflows([workflowEntry({ local: true })], { tab: 'infos' }).rendered
  const switchLocal = findAll(local, 'button').find((node) => node.props.role === 'switch')
  assert.equal(switchLocal.props['aria-checked'], 'false', 'a local one is not checked versioned')
})

// ---------------------------------------------------------------------------
// The Missions tab tree: twelve missions, one epic and one checklist.
// ---------------------------------------------------------------------------

const EPIC_TREE = { ...MISSION, key: 'MIS-2', title: 'Workflows skeleton', type: 'epic', state: 'in-progress', epic: null }
const BATCH_TREE = ['MIS-201', 'MIS-202', 'MIS-203', 'MIS-204'].map((key, index) => ({
  ...MISSION,
  key,
  title: `Lot step ${index + 1}`,
  epic: 'MIS-2',
  state: ['in-progress', 'in-review', 'ready', 'in-progress'][index],
}))
const TREE_CHECK = { ...MISSION, key: 'MIS-206', title: 'Tab restore after reload', epic: null, state: 'in-review' }
const TREE_REST = [
  ['MIS-205', 'Mission list keyboard'],
  ['MIS-207', 'Cold checkout'],
  ['MIS-208', 'Usage ledger'],
  ['MIS-209', 'Repository scan'],
  ['MIS-210', 'Playbook reader'],
  ['MIS-211', 'Card extraction'],
].map(([key, title]) => ({ ...MISSION, key, title, epic: null }))
const MISSIONS_TREE = [EPIC_TREE, ...BATCH_TREE, TREE_CHECK, ...TREE_REST]
const CHECKLIST_TREE = {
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
 * The panel mounted on the Missions tab, with its eighteen states then the two
 * view hooks: the cursor and the preview. `nodeItem` returns the unresolved tree,
 * to replay it with another query or another cursor without remounting the
 * panel; `renderedTree` resolves it.
 */
function mountTree({ query = '', filters = {}, checklists = CHECKLIST_TREE, missions = MISSIONS_TREE } = {}) {
  const view = { loading: false, missions, errors: [], workspaceId: 'w', workspaceRoot: '/w' }
  const emptyValue = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
  const stateList = [
    EMPTY_BAR,
    view,
    'missions',
    query,
    { ...EMPTY_BAR.filters, ...filters },
    null,
    'default',
    null,
    EMPTY_BAR,
    emptyValue,
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    null,
    'usage',
    checklists,
    // The tooltip layer, off at rest.
    null,
    // The tree cursor, the view's only state.
    null,
    // The scan revision and the gesture lock, after the Tasks badge.
    null, 0, false,
  ]
  const harness = load(undefined, stateList, memorySession())
  harness.api.apply(harness.ctx)
  const tree = harness.registered.main({})
  const viewNode = findAll(tree, 'MissionsView')[0]
  assert.ok(viewNode, 'the Missions view is mounted')

  const nodeItem = (patch = {}, panelViewPatch = {}) => {
    const rawValue = viewNode.fn({ ...viewNode.props, ...panelViewPatch })
    const wb = findAll(rawValue, 'Workbench')[0]
    assert.ok(wb, "the tree is mounted")
    // The cursor and the sheet are states: without a patch, the render starts from
    // rest, which keeps a test independent from the previous render.
    return { ...wb, props: { ...wb.props, cursor: null, drawerOpen: false, ...patch } }
  }
  const renderedTree = (patch = {}, panelViewPatch = {}) => renderTree(nodeItem(patch, panelViewPatch))
  return { ...harness, tree, viewNode, nodeItem, renderedTree }
}

// The state band: the name and the number of each segment, in rendered order.
function bandOf(renderedView) {
  return findAll(renderedView, 'button')
    .filter((node) => node.props.className === 'missions-band-seg')
    .map((node) => {
      const spans = findAll(node, 'span')
      return [textOf(spans[0]), textOf(spans[1])]
    })
}

test('the two tabs mount the same generic tree, never a card', () => {
  // A single Workbench in the source, mounted once: the component is
  // generic, it serves Missions and Done, and the mission card no longer exists.
  assert.equal((SOURCE.match(/function Workbench\(/g) ?? []).length, 1)
  assert.equal((SOURCE.match(/h\(Workbench, \{/g) ?? []).length, 1)
  assert.doesNotMatch(SOURCE, /MissionCard/, 'the mission card left the bundle')
  assert.doesNotMatch(SOURCE, /missions-card--mission/, 'its shell too')

  const { renderedTree } = mountTree()
  const renderedView = renderedTree()

  // No card comes to double the tree: the mission card no longer exists.
  assert.deepEqual(findAll(renderedView, 'MissionCard'), [])
  assert.deepEqual(findAll(renderedView, 'Card'), [])
  const cardNodes = findAll(renderedView, 'div').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-card'))
  assert.deepEqual(cardNodes, [])

  // A single level: twelve missions flat, no group header.
  const rowsList = findAll(renderedView, 'div').filter((node) => node.props.role === 'treeitem')
  assert.equal(rowsList.length, 12, 'the twelve missions are in the list')
  assert.ok(rowsList.every((node) => node.props['aria-level'] === 1), 'each row is a top-level element')
  assert.deepEqual(
    findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-wb-group'),
    [],
    'no more group: the epic is a reference, not a section',
  )
  assert.equal(findAll(renderedView, 'button').filter((node) => node.props['data-view'] !== undefined).length, 0)

  // Done mounts the same tree, flat, with its three closed rows.
  const done = renderTree(mountDone().viewNode)
  const doneRows = findAll(done, 'div').filter((node) => node.props.role === 'treeitem')
  assert.equal(doneRows.length, 3, 'the three closed ones are in the Done tree')
  assert.ok(doneRows.every((node) => node.props['aria-level'] === 1), 'Done does not group either')
  assert.deepEqual(
    findAll(done, 'div').filter((node) => String(node.props.className ?? '').split(' ').includes('missions-card')),
    [],
    'no card in Done',
  )
})

test('the flat list only reads the rows given to it', () => {
  const { nodeItem } = mountTree()
  const rang = { type: 'span', fn: null, props: { className: 'spec-row' }, children: ['A custom row'] }
  const renderedView = renderTree(nodeItem({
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

  // No mission field is read: the row is that of the provided render, as
  // which one, and the list fabricates no header.
  assert.match(textOf(renderedView), /A custom row/)
  assert.doesNotMatch(textOf(renderedView), /MIS-/)
  assert.deepEqual(findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-wb-group'), [])
})

test('the field is the tree bar and its count names a family, never a total', () => {
  const { renderedTree } = mountTree({ query: '206' })
  const renderedView = renderedTree()

  const fieldInput = findAll(renderedView, 'input').find((node) => node.props.type === 'search')
  assert.ok(fieldInput, 'the tree field is rendered')
  const columnNode = findAll(renderedView, 'div').find((node) => node.props.className === 'missions-wb-column')
  assert.ok(columnNode, "the tree column is rendered")
  assert.ok(findAll(columnNode, 'input').includes(fieldInput), 'the field lives in the tree column')

  // The old list bar no longer doubles the field.
  assert.deepEqual(findAll(renderedView, 'label').filter((node) => node.props.className === 'missions-search'), [])
  assert.equal(textOf(findAll(renderedView, 'span').find((node) => node.props.className === 'missions-wb-kbd')), '⌘K')

  // One family, one count: the key answers, the count says “1 of 12”.
  const countNumber = findAll(renderedView, 'span').find((node) => node.props.className === 'missions-wb-count')
  assert.equal(textOf(countNumber), '1 of 12 · esc')

  // Escape empties the query without leaving the tree or opening anything.
  const clearValue = []
  const openedRows = []
  const emptyValue = renderedTree({ query: 'abc', onQuery: (value) => clearValue.push(value) }, { onSelect: (...args) => openedRows.push(args) })
  emptyValue.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(clearValue, [''])
  assert.deepEqual(openedRows, [])
})

test('⌘K focuses the field, the key alone takes nothing', () => {
  // Given: the tree mounted, its shortcut effect collected.
  const { renderedTree, effects } = mountTree()
  renderedTree()
  const listenerList = new Map()
  const fakeDocument = {
    addEventListener: (type, callback) => { listenerList.set(type, callback) },
    removeEventListener: (type) => { listenerList.delete(type) },
  }
  const realDocument = globalThis.document
  globalThis.document = fakeDocument
  try {
    const raccourcis = effects.filter((effect) => /addEventListener\('keydown'/.test(String(effect.fn)) && /toLowerCase\(\) !== 'k'/.test(String(effect.fn)))
    assert.equal(raccourcis.length, 1, 'a single effect arms ⌘K')

    // When: the effect arms, as on mounting the component.
    const removeValue = raccourcis[0].fn()
    assert.equal(typeof removeValue, 'function', 'the shortcut returns its unsubscribe')
    const keyValue = listenerList.get('keydown')
    assert.ok(keyValue, 'the shortcut listens on the document')

    // Then: with a modifier, the key is taken from the page...
    let preventValue = 0
    keyValue({ key: 'k', metaKey: true, preventDefault: () => { preventValue += 1 } })
    assert.equal(preventValue, 1, '⌘K takes the key')
    keyValue({ key: 'K', ctrlKey: true, preventDefault: () => { preventValue += 1 } })
    assert.equal(preventValue, 2, 'Ctrl+K takes the key, whatever the case')
    // ...without a modifier or on another key, it stays with the page.
    keyValue({ key: 'k', preventDefault: () => { preventValue += 1 } })
    assert.equal(preventValue, 2, 'the key alone takes nothing')
    keyValue({ key: 'j', metaKey: true, preventDefault: () => { preventValue += 1 } })
    assert.equal(preventValue, 2, 'another modified key takes nothing')
    removeValue()
    assert.equal(listenerList.has('keydown'), false, 'the shortcut does not survive the component')
  } finally {
    if (realDocument === undefined) delete globalThis.document
    else globalThis.document = realDocument
  }
})

test('the active row is announced by the focused field, not by the tree', () => {
  // Given: the cursor set on a mission, as the keyboard moves it.
  const { renderedTree } = mountTree()

  // When: the tree is rendered.
  const renderedView = renderedTree({ cursor: 'mission:MIS-206' })

  // Then: the field carries the reference of the active row, toward a node that
  // exists; the tree container itself no longer carries it.
  const fieldInput = findAll(renderedView, 'input').find((node) => node.props.type === 'search')
  assert.equal(fieldInput.props['aria-activedescendant'], 'missions-wb-mission-MIS-206')
  const treeDiv = findAll(renderedView, 'div').find((node) => node.props.role === 'tree')
  assert.ok(treeDiv, 'the tree is rendered')
  assert.equal(treeDiv.props['aria-activedescendant'], undefined, "the tree does not carry the announcement")
  const rowNode = findAll(renderedView, 'div').find((node) => node.props.id === fieldInput.props['aria-activedescendant'])
  assert.ok(rowNode, 'the reference designates a rendered row')
  assert.equal(rowNode.props.role, 'treeitem', 'the announced row is a tree element')

  // Without a cursor, no row is announced.
  const repos = findAll(renderedTree({ cursor: null }), 'input').find((node) => node.props.type === 'search')
  assert.equal(repos.props['aria-activedescendant'], undefined)
})

test('a key or a checklist row finds its mission, two anchors at most', () => {
  const { renderedTree } = mountTree()

  // “206”: the key without its prefix, and nothing else.
  const keyName = renderedTree({ query: '206' })
  const keyRows = findAll(keyName, 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(keyRows.length, 1)
  assert.match(textOf(keyRows[0]), /MIS-206/)

  // “session”: the checklist row carries the mission, with its anchor and its
  // counts. Three rows answer, two are shown, the third is “+1”.
  const session = renderedTree({ query: 'session' })
  const rowNode = findAll(session, 'div').find((node) => node.props.className === 'missions-tree-row')
  assert.ok(rowNode, 'the mission of the found row is in the tree')
  assert.match(textOf(rowNode), /MIS-206/)
  const ancres = findAll(rowNode, 'div').filter((node) => node.props.className === 'missions-tree-anchor')
  assert.equal(ancres.length, 2)
  assert.match(textOf(ancres[0]), /The session key still restores the tab/)
  assert.match(textOf(rowNode), /checklist 3 \/ 5/)
  assert.match(textOf(findAll(rowNode, 'div').find((node) => node.props.className === 'missions-tree-overflow')), /\+2/)
})

test('a query no longer makes an epic a result: the list stays flat', () => {
  const { renderedTree } = mountTree({ query: 'workflows' })
  const renderedView = renderedTree()

  // “workflows” only answers through the epic mission title: no
  // group, no batch entry, no epic count.
  const rowsList = findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(rowsList.length, 1, 'a single mission answers')
  assert.match(textOf(rowsList[0]), /MIS-2/)
  assert.deepEqual(
    findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-wb-group'),
    [],
    'no batch group is rendered',
  )
  const countNumber = findAll(renderedView, 'span').find((node) => node.props.className === 'missions-wb-count')
  assert.equal(textOf(countNumber), '1 of 12 · esc')
})

test('the epic column shows the short key, or an empty cell', () => {
  // Given the batch missions under the epic as the trackers compose it,
  // and an epic whose key is not itself in the list (the Jira case).
  const composees = [
    ...MISSIONS_TREE.map((mission) => (
      mission.epic === 'MIS-2' ? { ...mission, epic: 'MIS-2 · Workflows skeleton' } : mission
    )),
    { ...MISSION, key: 'MIS-212', title: 'Theme checklist', epic: 'MIS-6 · Theme v1' },
  ]
  const { renderedTree } = mountTree({ missions: composees })

  // When the list is rendered.
  const renderedView = renderedTree()
  const rowNode = (keyName) => findAll(renderedView, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(keyName))
  const ref = (keyName) => findAll(rowNode(keyName), 'span').find((span) => span.props.className === 'missions-tree-epic-ref')

  // Then the column keeps only the short key: the title stays in the group,
  // and the cursor already announces this key.
  assert.equal(textOf(ref('MIS-201')), 'MIS-2')
  assert.equal(textOf(ref('MIS-212')), 'MIS-6')
  assert.doesNotMatch(textOf(rowNode('MIS-201')), /Workflows skeleton/)

  // Then a mission without an epic keeps its cell, empty: the column does not shift
  // from one row to the next.
  assert.ok(ref('MIS-205'), 'the cell exists even when empty')
  assert.equal(textOf(ref('MIS-205')), '')

  // Then the key keeps its tertiary hue, its mono font and its fixed width.
  const columnNode = rule('.missions-tree-epic-ref')
  assert.match(columnNode, /width: 52px/)
  assert.match(columnNode, /color: var\(--dsw-alias-label-tertiary/)
  assert.match(columnNode, /font-family: var\(--dsw-font-mono/)
  assert.match(columnNode, /text-overflow: ellipsis/)
})

test('an epic value without a separator shows once, with no invented key', () => {
  // Given the batch stored under an epic value without a separator (Jira without summary).
  const simples = MISSIONS_TREE.map((mission) => (
    mission.epic === 'MIS-2' ? { ...mission, epic: 'SO-483' } : mission
  ))
  const { renderedTree } = mountTree({ missions: simples })

  // When the list is rendered.
  const renderedView = renderedTree()
  const rowNode = findAll(renderedView, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('SO-483'))
  assert.ok(rowNode, 'the batch mission is rendered')

  // Then the value appears once only: neither title nor key twice.
  assert.equal(textOf(rowNode).split('SO-483').length - 1, 1)
})

test('a row says its points, and nothing when the mission carries none', () => {
  // Given three missions: five points, one point, no point.
  const itemList = [
    { ...MISSION, key: 'MIS-401', title: 'Five points', points: 5 },
    { ...MISSION, key: 'MIS-402', title: 'One point', points: 1 },
    { ...MISSION, key: 'MIS-403', title: 'No points', points: null },
  ]
  const { renderedTree } = mountTree({ missions: itemList })

  // When the flat list is rendered.
  const renderedView = renderedTree()
  const rowNode = (keyName) => findAll(renderedView, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(keyName))
  const suffixText = (keyName) => findAll(rowNode(keyName), 'span').find((span) => span.props.className === 'missions-tree-points')

  // Then the points read as text, in the plural of the Done row.
  assert.equal(textOf(suffixText('MIS-401')), '5 pts')
  assert.equal(textOf(suffixText('MIS-402')), '1 pt')
  assert.equal(textOf(rowNode('MIS-401')).split(' pts').length - 1, 1, 'the suffix is not doubled')

  // Then a mission without points carries no suffix: neither “null pts”,
  // ni « 0 pts ».
  assert.equal(suffixText('MIS-403'), undefined, 'no points node without points')
  assert.doesNotMatch(textOf(rowNode('MIS-403')), /\d+ pt/)
})

test('the row reads its points between the priority and the key', () => {
  // Given two missions of the tab, one with five points, the other with none.
  const itemList = [
    { ...MISSION, key: 'MIS-431', title: 'Five points', points: 5 },
    { ...MISSION, key: 'MIS-432', title: 'No points', points: null },
  ]
  const { renderedTree } = mountTree({ missions: itemList })

  // When the flat list is rendered.
  const renderedView = renderedTree()
  const rankList = (keyName) => findAll(renderedView, 'div')
    .find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(keyName))
    .children.map((node) => node?.props?.className)

  // Then the points read between the priority and the key, in the order the
  // list sorts.
  const withPoints = rankList('MIS-431')
  assert.ok(withPoints.indexOf('missions-tree-prio') < withPoints.indexOf('missions-tree-points'), 'the priority precedes the points')
  assert.ok(withPoints.indexOf('missions-tree-points') < withPoints.indexOf('missions-tree-key'), 'the points precede the key')
  assert.deepEqual(withPoints.slice(0, 3), ['missions-tree-prio', 'missions-tree-points', 'missions-tree-key'])

  // Then without points, the key follows the priority: no empty cell
  // interleaves.
  const withoutPoints = rankList('MIS-432')
  assert.deepEqual(withoutPoints.slice(0, 2), ['missions-tree-prio', 'missions-tree-key'])
  assert.equal(withoutPoints.includes('missions-tree-points'), false, 'no points node without points')
})

test('the pinned and blocked row keeps the order of its cells', () => {
  // Given a mission of the tab, pinned, blocked and carrying points.
  const itemList = [{ ...MISSION, key: 'MIS-441', title: 'Pinned', pinned: true, blocked: true, points: 3 }]
  const { renderedTree } = mountTree({ missions: itemList })

  // When the row is rendered.
  const rowNode = findAll(renderedTree(), 'div').find((node) => node.props.className === 'missions-tree-row')
  assert.ok(rowNode, 'the row is rendered')

  // Then the cell order stays priority, pin, points, key, epic, title,
  // blocked, age: the pin stays a local preference, stuck to the priority.
  assert.deepEqual(rowNode.children.map((node) => node?.props?.className), [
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

test('the row priority reaches the screen reader', () => {
  // Given two missions of the tab, one high priority, the other with no
  // known priority.
  const itemList = [
    { ...MISSION, key: 'MIS-411', title: 'High priority', priority: 'high' },
    { ...MISSION, key: 'MIS-412', title: 'No priority', priority: null },
  ]
  const { renderedTree } = mountTree({ missions: itemList })

  // When the flat list is rendered.
  const renderedView = renderedTree()
  const rowNode = (keyName) => findAll(renderedView, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes(keyName))
  const containerNode = (keyName) => findAll(rowNode(keyName), 'span').find((span) => span.props.className === 'missions-tree-prio')
  const repere = (keyName) => findAll(rowNode(keyName), 'span').find((span) => span.props.className === 'missions-prio')

  // Then the marker container no longer hides the level from the screen reader.
  assert.equal(containerNode('MIS-411').props['aria-hidden'], undefined, 'the level is no longer hidden')
  assert.equal(containerNode('MIS-412').props['aria-hidden'], undefined)

  // Then the marker carries its name and its tooltip, as on the card.
  assert.equal(repere('MIS-411').props.role, 'img')
  assert.equal(repere('MIS-411').props['aria-label'], 'Priority: High')
  assert.equal(repere('MIS-411').props.title, 'Priority: High')
  assert.equal(repere('MIS-412').props['aria-label'], 'No priority')
  assert.equal(repere('MIS-412').props.title, 'No priority')
})

test('a pinned mission carries its pin and goes first, under a query too', () => {
  // Given three missions, one pinned and with reversed priorities.
  const itemList = [
    { ...MISSION, key: 'MIS-301', title: 'Alpha one', priority: 'low', pinned: true },
    { ...MISSION, key: 'MIS-302', title: 'Bravo', priority: 'normal', pinned: false },
    { ...MISSION, key: 'MIS-303', title: 'Alpha two', priority: 'urgent', pinned: false },
  ]
  const { renderedTree } = mountTree({ missions: itemList })
  const keyList = (renderedView) => findAll(renderedView, 'div')
    .filter((node) => node.props.className === 'missions-tree-row')
    .map((node) => textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-tree-key')))

  // Then the pin goes before the urgency of the sort.
  assert.deepEqual(keyList(renderedTree()), ['MIS-301', 'MIS-303', 'MIS-302'])

  // Then under a query that finds the pin and another mission, the pin
  // stays ahead: the order is applied to the found rows, not only at rest.
  assert.deepEqual(keyList(renderedTree({ query: 'alpha' })), ['MIS-301', 'MIS-303'])

  // Then only the pinned row carries the pin, decorative and not clickable.
  const rowNode = findAll(renderedTree(), 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('MIS-301'))
  const pin = findAll(rowNode, 'svg').find((node) => node.props.className === 'missions-tree-pin')
  assert.ok(pin, 'the pinned row carries its pin')
  assert.equal(pin.props['aria-label'], 'Pinned')
  assert.equal(pin.props.focusable, 'false')
  assert.equal(pin.props.onClick, undefined, 'the pin does not take the row click')
  const otherNode = findAll(renderedTree(), 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('MIS-303'))
  assert.deepEqual(findAll(otherNode, 'svg').filter((node) => node.props.className === 'missions-tree-pin'), [])
})

test('the footer counts the open missions, without a group note', () => {
  const { renderedTree } = mountTree()
  const footerNode = findAll(renderedTree(), 'div').find((node) => node.props.className === 'missions-wb-foot')
  assert.ok(footerNode, 'the footer is rendered')
  assert.match(textOf(footerNode), /12 open/)
  assert.doesNotMatch(textOf(footerNode), /Group by Epic/)
})

test('the arrows move the highlight without opening, Enter opens', () => {
  const { nodeItem, renderedTree } = mountTree()
  const moveList = []
  const noteFlag = (entry) => moveList.push(entry.id)
  const openedRows = []
  const noteOpen = (...args) => openedRows.push(args)

  const repos = renderTree(nodeItem({ onCursor: noteFlag, onActivate: noteOpen }))
  repos.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.deepEqual(moveList, ['mission:MIS-2'], 'the flat list starts with the first mission')

  const nextItem = renderTree(nodeItem({ cursor: 'mission:MIS-2', onCursor: noteFlag, onActivate: noteOpen }))
  nextItem.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.equal(moveList[1], 'mission:MIS-201')

  const returnValue = renderTree(nodeItem({ cursor: 'mission:MIS-201', onCursor: noteFlag, onActivate: noteOpen }))
  returnValue.props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
  assert.equal(moveList[2], 'mission:MIS-2')
  // No arrow sets the old batch cursor: it no longer exists.
  assert.ok(moveList.every((id) => id.startsWith('mission:') || id.startsWith('action:')))

  // The arrows do not raise the sheet: they move the highlight alone.
  assert.deepEqual(openedRows, [], 'highlighting does not open')

  // Enter, for its part, opens the highlighted mission, from the row.
  const entryList = []
  const entryTree = renderedTree({ cursor: 'mission:MIS-201' }, { onSelect: (mission, from) => entryList.push([mission.key, from]) })
  entryTree.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(entryList, [['MIS-201', 'row']])
})

test('a click on a row opens it and highlights it', () => {
  // Given the tree mounted, the panel opening spied.
  const { renderedTree, setters } = mountTree()
  const openedRows = []
  const renderedView = renderedTree({}, { onSelect: (mission, from) => openedRows.push([mission.key, from]) })
  const rowNode = findAll(renderedView, 'div').find((node) => node.props.className === 'missions-tree-row' && textOf(node).includes('MIS-206'))
  assert.ok(rowNode, 'the mission row is rendered')

  // When the click falls on the row.
  rowNode.props.onClick()

  // Then the cursor follows the click and the sheet opens on the mission of the row:
  // the click opens, it no longer retains the gesture for the preview.
  assert.equal(setters[0], 'mission:MIS-206', 'the click moves the highlight')
  assert.equal(setters.length, 1, 'the click no longer sets a preview')
  assert.deepEqual(openedRows, [['MIS-206', 'row']], 'the click raises the brief')
})

test('the actions come before the missions and trigger from the keyboard', () => {
  const { renderedTree, nodeItem } = mountTree()

  const declare = renderedTree({ query: 'declare' })
  const actions = findAll(declare, 'button').filter((node) => node.props.className === 'missions-wb-action')
  assert.deepEqual(actions.map(textOf), ['Declare a mission', 'Declare from a tracker key'])

  // They are rendered before the missions, and no mission answers.
  // “key” finds the two actions and one checklist row: the two blocks
  // are rendered, the actions first.
  const twoPanels = renderedTree({ query: 'key' })
  const blockList = findAll(twoPanels, 'div').filter((node) => ['missions-wb-actions', 'missions-wb-rows missions-wb-rows--flat'].includes(node.props.className))
  assert.equal(blockList[0].props.className, 'missions-wb-actions', 'the actions come before the list')
  assert.equal(blockList[1].props.className, 'missions-wb-rows missions-wb-rows--flat', 'the list follows, flat')
  assert.ok(findAll(blockList[1], 'div').some((node) => node.props.className === 'missions-tree-row'), 'the list carries its rows')
  assert.deepEqual(findAll(declare, 'div').filter((node) => node.props.className === 'missions-wb-group'), [],
    'no more group: the list is flat even when an action answers')
  assert.equal(findAll(declare, 'div').filter((node) => node.props.className === 'missions-tree-row').length, 0)
  assert.equal(
    textOf(findAll(declare, 'span').find((node) => node.props.className === 'missions-wb-count')),
    '0 of 12 · 2 actions · esc',
  )

  // An action only shows if it matches: the query of an epic does not
  // offers none, and neither does rest.
  assert.equal(findAll(renderedTree({ query: 'workflows' }), 'button').filter((node) => node.props.className === 'missions-wb-action').length, 0)
  assert.equal(findAll(renderedTree(), 'button').filter((node) => node.props.className === 'missions-wb-action').length, 0)

  // The highlight goes down to the actions, and Enter triggers the one
  // highlighted: no sheet comes in between.
  const captures = []
  const onActions = renderTree(nodeItem({ query: 'declare', onCursor: (entry) => captures.push(entry) }))
  onActions.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  assert.equal(captures[0].kind, 'action')

  const triggeredList = []
  const onAction = renderTree(nodeItem({
    query: 'declare',
    cursor: 'action:declare-mission',
    onAction: (action, entry) => triggeredList.push([action.id, entry.kind]),
  }))
  assert.equal(findAll(onAction, 'aside').length, 0, 'no drawer holds the place')
  onAction.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(triggeredList, [['declare-mission', 'action']])
})

test('at rest, the band counts the portfolio missions', () => {
  // Given the twelve-mission fixture, one ready and two in review.
  const { renderedTree } = mountTree()

  // When the view renders the band, with no query or filter.
  const bande = bandOf(renderedTree())

  // Then the three workflow states keep their order and their counts.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '9'],
    ['in review', '2'],
  ])
})

test('a query by title reduces the band to the count it shows', () => {
  // Given the twelve-mission fixture.
  const { renderedTree } = mountTree()

  // When the query only keeps “Workflows skeleton”.
  const bande = bandOf(renderedTree({}, { query: 'workflows' }))

  // Then only the in-progress mission enters the band, the others at zero.
  assert.deepEqual(bande, [
    ['ready', '0'],
    ['in progress', '1'],
    ['in review', '0'],
  ])
})

test('a mission found by its checklist counts in the band', () => {
  // Given the fixture whose MIS-206 checklist carries “session key”.
  const { renderedTree } = mountTree()

  // When the query only matches this checklist row.
  const bande = bandOf(renderedTree({}, { query: 'session' }))

  // Then its mission, in review, enters the band.
  assert.deepEqual(bande, [
    ['ready', '0'],
    ['in progress', '0'],
    ['in review', '1'],
  ])
})

test('an epic filter reduces the band to the missions it shows', () => {
  // Given the fixture and the four batches that carry the MIS-2 epic.
  const { renderedTree } = mountTree()

  // When the view renders the band under the MIS-2 epic filter.
  const bande = bandOf(renderedTree({}, { filters: { epic: 'MIS-2' } }))

  // Then the band sums the four missions of the batch, not the epic that carries them.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '2'],
    ['in review', '1'],
  ])
})

test('a state the filters exclude stays displayed at zero', () => {
  // Given the fixture and the “epic” type filter.
  const { renderedTree } = mountTree()

  // When the view renders the band under that filter.
  const bande = bandOf(renderedTree({}, { filters: { type: 'epic' } }))

  // Then the three segments keep their name and their order, the epic counted alone.
  assert.deepEqual(bande, [
    ['ready', '0'],
    ['in progress', '1'],
    ['in review', '0'],
  ])
})

test('selecting states leaves the band counts intact', () => {
  // Given the fixture, mounted with two selected states.
  const { renderedTree } = mountTree({ filters: { state: ['ready', 'in-review'] } })

  // When the view renders the band under that selection.
  const bande = bandOf(renderedTree())

  // Then its segments count the portfolio, and Clear finds rest again.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '9'],
    ['in review', '2'],
  ])
  assert.deepEqual(bandOf(renderedTree({}, { filters: EMPTY_BAR.filters })), bandOf(renderedTree()))
})

test('a mission whose state is not from the workflow counts in “unknown state”', () => {
  // Given the fixture plus a mission the tracker could not classify.
  const inconnue = { ...EPIC_TREE, key: 'MIS-999', title: 'Unknown state', state: null }
  const { renderedTree } = mountTree({ missions: [...MISSIONS_TREE, inconnue] })

  // When the view renders the band.
  const bande = bandOf(renderedTree())

  // Then its segment counts it, as the list shows it.
  assert.deepEqual(bande, [
    ['ready', '1'],
    ['in progress', '9'],
    ['in review', '2'],
    ['unknown state', '1'],
  ])
})

test('the tree fits the width and its titles are ellipsized', () => {
  const columnNode = rule('.missions-wb-column')
  assert.match(columnNode, /min-width: 0/)

  // The tree indent is 12 px, a title row does not wrap.
  assert.match(rule('.missions-tree-row'), /margin-left: 12px/)
  const titleText = rule('.missions-tree-title')
  assert.match(titleText, /text-overflow: ellipsis/)
  assert.match(titleText, /white-space: nowrap/)

  // The paper skin stays readable: the epic reference takes the theme hue.
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-tree-epic-ref,/)
  // No rule names the old epic anymore.
  assert.doesNotMatch(SOURCE, /\.missions-tree-epic-name/)
  assert.doesNotMatch(SOURCE, /\.missions-tree-epic \{/)
})

test('at rest, the workbench grid has only one column', () => {
  // Given the workbench grid and the Missions tab mounted at rest.
  const gridValue = rule('.missions-workbench')
  const { renderedTree } = mountTree()
  const renderedView = renderedTree()

  // Then a single track, full width: the workbench carries no right
  // half, its drawer lives beside it, in the panel (MIS-11).
  assert.match(gridValue, /grid-template-columns: minmax\(0, 1fr\)/)
  assert.doesNotMatch(gridValue, /minmax\(340px, 1fr\)/, 'the list no longer shares the width')
  assert.doesNotMatch(SOURCE, /data-preview/, 'no more two-column grid depending on the preview')
  assert.doesNotMatch(SOURCE, /data-drawer/, 'the workbench no longer folds on opening a sheet')

  // Then the tree has neither sheet nor preview: no aside mounted.
  assert.equal(findAll(renderedView, 'aside').length, 0)
  assert.equal(findAll(renderedView, 'MissionDrawer').length, 0)

  // Then no more toggle under 900 px: one column is already the only case.
  assert.doesNotMatch(SOURCE, /@media \(max-width: 900px\) \{\s*\n\s*\.missions-workbench/)
  assert.doesNotMatch(SOURCE, /@media \(max-width: 900px\) \{\s*\n\s*\.missions-panel\[data-skin="paper"\] \.missions-wb-column/)
})

test('the filters live in the column, under the field and above the band', () => {
  const { viewNode } = mountTree()
  const renderedView = renderTree(viewNode)

  const columnNode = findAll(renderedView, 'div').find((node) => node.props.className === 'missions-wb-column')
  assert.ok(columnNode, 'the column is rendered')
  const filtres = findAll(columnNode, 'div').find((node) => node.props.className === 'missions-wb-filters')
  assert.ok(filtres, 'the filter bar is in the column')
  const rang = (cssClass) => columnNode.children.findIndex((node) => node?.props?.className === cssClass)
  assert.ok(rang('missions-wb-field') < rang('missions-wb-filters'), 'the filters pass under the field')
  assert.ok(rang('missions-wb-filters') < rang('missions-band'), 'the filters pass above the band')

  // The same filters, same labels: the top bar keeps none of them.
  const labelList = findAll(filtres, 'span')
    .filter((node) => node.props.className === 'missions-select-label')
    .map(textOf)
  assert.deepEqual(labelList, ['Type', 'Epic', 'Repository', 'Priority'])
  // The order is fixed: no more sort select in the bar.
  assert.deepEqual(findAll(filtres, 'select'), [], 'the bar no longer carries a sort select')
  assert.doesNotMatch(textOf(filtres), /Sort/)
  assert.match(textOf(filtres), /Priority/)
  assert.match(textOf(filtres), /Missing/)

  const toolbar = findAll(renderedView, 'div').find((node) => node.props.className === 'missions-toolbar')
  assert.ok(toolbar, 'the top bar remains')
  assert.match(textOf(toolbar), /Outline/)
  assert.ok(findAll(toolbar, 'button').some((node) => node.props['aria-label'] === 'Refresh'), 'Refresh stays above')
  assert.equal(findAll(toolbar, 'div').filter((node) => node.props.className === 'missions-filters').length, 0)
  assert.deepEqual(findAll(toolbar, 'select'), [], 'no filter stays above the workbench')
})

test('the mission rows are aired and separated by a rule', () => {
  const rowNode = rule('.missions-tree-row')
  assert.match(rowNode, /min-height: 38px/)
  assert.match(rowNode, /box-sizing: border-box/)
  // The rule separates two neighboring rows: neither before the first nor after the last.
  assert.match(SOURCE, /\.missions-wb-row \+ \.missions-wb-row > \.missions-tree-row \{ border-top: 1px solid/)

  const { renderedTree } = mountTree()
  const groupNode = findAll(renderedTree(), 'div').find((node) => /missions-wb-rows/.test(String(node.props.className ?? '')) && node.children.length > 1)
  assert.ok(groupNode, 'a group carries at least two missions')
  assert.ok(groupNode.children.every((node) => node?.props?.className === 'missions-wb-row'), 'each rank is a neighboring row')
})

test('the row keeps its height and its titles once the points are added', () => {
  // Then the points class follows the age invoice: discreet, tabular,
  // unbreakable, and no bigger than it.
  const points = rule('.missions-tree-points')
  assert.match(points, /flex: none/)
  assert.match(points, /font-variant-numeric: tabular-nums/)
  assert.match(points, /white-space: nowrap/)
  assert.match(points, /font-size: 9\.5px/)

  // Then under 900 px, the text tightens instead of pushing the title.
  const compact = SOURCE.slice(SOURCE.indexOf('@media (max-width: 900px)'))
  assert.match(compact.slice(0, compact.indexOf('\n}')), /\.missions-tree-points \{ font-size: 9px; \}/)

  // Then the paper skin names the same hue as the age.
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-tree-points/)

  // Then the row keeps its 38 px, and its title its ellipsis.
  assert.match(rule('.missions-tree-row'), /min-height: 38px/)
  assert.match(rule('.missions-tree-title'), /min-width: 0/)
  assert.match(rule('.missions-tree-title'), /text-overflow: ellipsis/)

  // Then in the row, the points come before the age, once only.
  const { renderedTree } = mountTree({ missions: [{ ...MISSION, key: 'MIS-421', title: 'Dense row', points: 3 }] })
  const rowNode = findAll(renderedTree(), 'div').find((node) => node.props.className === 'missions-tree-row')
  const rankList = rowNode.children.map((node) => node?.props?.className)
  assert.equal(rankList.filter((cssClass) => cssClass === 'missions-tree-points').length, 1)
  assert.ok(rankList.indexOf('missions-tree-points') < rankList.indexOf('missions-tree-age'), 'the points come before the age')
})

test('pinned missions keep the top of the list when it scrolls', () => {
  // The sheet: the block sticks to the top of the scrolling area, and the skin
  // paper gives it its opaque page to cover the ranks passing underneath.
  const stickyValue = rule('.missions-wb-pins')
  assert.match(stickyValue, /position: sticky/)
  assert.match(stickyValue, /top: 0/)
  assert.match(stickyValue, /z-index: 2/)
  // The band detaches from the rest of the list: it carries its own air under
  // the pinned ones, a stronger rule than the rank separators and a
  // soft shadow, instead of blending into the first row below.
  assert.match(stickyValue, /padding-bottom: 8px/, 'the band keeps its air under the pinned ones')
  assert.match(stickyValue, /border-bottom: 1px solid var\(--dsw-alias-border-l2/, 'a stronger rule closes the band')
  assert.match(stickyValue, /box-shadow: 0 8px 10px -10px/, 'the band lifts off the list')
  assert.doesNotMatch(SOURCE, /\.missions-wb-pins \.missions-tree-row:last-child/, 'the band no longer blends into the rank separators')
  assert.match(SOURCE, /\.missions-panel\[data-skin="paper"\] \.missions-wb-pins \{ background: var\(--skin-page\); border-bottom: 1\.5px solid var\(--skin-ink\); box-shadow: none; \}/)

  // The scrolling area has no air at the top: that air (2 px) is a margin
  // outside the scroll, otherwise the ranks pass into the band above
  // the sticky band.
  const zone = rule('.missions-wb-tree')
  assert.match(zone, /margin-top: 2px/, 'the top air stays outside the scrolling area')
  assert.match(zone, /padding: 0 6px 10px/, 'the scrolling area starts flush with the block')
  assert.doesNotMatch(zone, /padding: 2px/, 'no rank scrolls above the band')

  // Without a pin, no block: the list stays a single column of ranks.
  const withoutValue = mountTree()
  assert.deepEqual(
    findAll(withoutValue.renderedTree(), 'div').filter((node) => node.props.className === 'missions-wb-pins'),
    [],
    'no sticky block without a pin',
  )

  // With a pin, the block opens the list and carries only it.
  const missions = [{ ...MISSION, key: 'MIS-1', title: 'Pinned ticket', pinned: true }, ...TREE_REST]
  const { renderedTree } = mountTree({ missions })
  const renderedView = renderedTree()
  const blockList = findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-wb-pins')
  assert.equal(blockList.length, 1, 'a single sticky block')
  const insideValue = findAll(blockList[0], 'div').filter((node) => node.props.className === 'missions-tree-row')
  assert.equal(insideValue.length, 1, 'the block carries only the pinned ones')
  assert.match(textOf(insideValue[0]), /MIS-1/)
  assert.equal(insideValue[0].props.role, 'treeitem', 'the row stays a list element')
  const itemList = findAll(renderedView, 'div').find((node) => String(node.props.className ?? '').includes('missions-wb-rows--flat'))
  assert.ok(itemList, 'the flat list is rendered')
  assert.equal(itemList.children[0].props.className, 'missions-wb-pins', 'the block comes before the other ranks')
})

test('opening a mission mounts its sheet in the tab drawer, without a second panel', () => {
  // Given the Missions tab mounted on a chosen mission.
  const { tree } = mountDrawer(TREE_CHECK)

  // Then the sheet is a single aside, of the Done drawer family: the same
  // component, the same width, and no more inline render in the tree.
  const asides = findAll(tree, 'aside')
  assert.equal(asides.length, 1, 'a single detail drawer')
  const sheetValue = asides[0]
  assert.match(sheetValue.props.className, /(^|\s)missions-drawer(\s|$)/)
  assert.equal(sheetValue.props['aria-label'], `Mission ${TREE_CHECK.key}`)
  assert.equal(sheetValue.props['data-inline'], undefined, 'the sheet is no longer rendered in the tree')

  // Then it carries the whole sheet: its tabs, its title, its gestures.
  assert.equal(findAll(sheetValue, 'div').filter((node) => node.props.className === 'missions-drawer-tabs').length, 1)
  assert.equal(findAll(sheetValue, 'h2').length, 1)
  assert.equal(textOf(findAll(sheetValue, 'h2')[0]), TREE_CHECK.title)

  // Then the tree, for its part, keeps its column and its rows, with no right half.
  const { workbench } = mountDrawer(TREE_CHECK)
  const columnNode = findAll(workbench, 'div').find((node) => node.props.className === 'missions-wb-column')
  assert.ok(columnNode, 'the tree column stays')
  assert.equal(findAll(columnNode, 'div').filter((node) => node.props.className === 'missions-tree-row').length > 0, true)
  assert.equal(findAll(workbench, 'aside').length, 0, 'the tree renders no drawer')
})

test('at rest, the Missions tab mounts its list and its empty drawer', () => {
  // Given the Missions tab mounted without a selection.
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS), 'missions'])

  // Then the list alone carries rows, the sheet does not mount, and
  // the empty drawer takes back the place of the Done drawer (MIS-11).
  assert.equal(findAll(tree, 'MissionDrawer').length, 0)
  const asides = findAll(tree, 'aside')
  assert.equal(asides.length, 1)
  assert.equal(asides[0].props.className, 'missions-drawer missions-drawer--empty')
  assert.equal(textOf(asides[0]), 'Select a mission to see its details and act on it.')
  const remainderList = findAll(tree, 'div').filter((node) => /missions-wb-preview/.test(String(node.props.className ?? '')))
  assert.deepEqual(remainderList, [])

  // Then the body comes before the drawer, and keeps the remaining width.
  const contentText = findAll(tree, 'div').find((node) => node.props.className === 'missions-content')
  const childNodes = contentText.children.filter((childNode) => childNode !== null && childNode !== undefined)
  assert.equal(childNodes.length, 2)
  assert.equal(childNodes[0].props.className, 'missions-body')
  assert.equal(childNodes[1].props.className, 'missions-drawer missions-drawer--empty')

  // Then the tree renders its rows in a single-track grid.
  const renderedView = renderTree(findAll(tree, 'MissionsView')[0])
  assert.ok(findAll(renderedView, 'div').filter((node) => node.props.className === 'missions-tree-row').length > 0)
  assert.match(rule('.missions-workbench'), /grid-template-columns: minmax\(0, 1fr\)/)
})

test('the sheet keeps the Done drawer width, 380 px and 404 px on paper', () => {
  // Given the detail drawer and the Done one: one and the same class.
  const drawerView = rule('.missions-drawer')

  // Then the sheet takes the drawer width, not half the tab.
  assert.match(drawerView, /flex: none/)
  assert.match(drawerView, /width: 380px/)
  assert.match(drawerView, /max-width: 46%/)
  assert.doesNotMatch(drawerView, /width: 50%/, 'the sheet does not take half')

  // Then the paper skin widens both drawers in the same way.
  assert.match(
    SOURCE,
    /\.missions-panel\[data-skin="paper"\] \.missions-drawer \{ position: relative; width: 404px; max-width: 46%;/,
  )

  // Then drawer closed, the same width remains for it and the body takes the rest:
  // the empty drawer takes back the sheet place (MIS-11).
  assert.match(rule('.missions-content'), /display: flex/)
  assert.match(rule('.missions-body'), /flex: 1/)
  assert.match(rule('.missions-body'), /min-width: 0/)
  assert.match(rule('.missions-drawer--empty'), /justify-content: center/)
  assert.match(rule('.missions-drawer--empty'), /border-left: 1px dashed/)
})

test('the sheet closes via its cross, and Escape does not empty the query while it is open', () => {
  // Given the drawer mounted by the panel, with the cross spied.
  const closureList = []
  const { tree } = mountDrawer(TREE_CHECK, { onClose: () => closureList.push('close') })
  const croix = findAll(tree, 'button').find((node) => node.props.className === 'missions-drawer-close')
  assert.ok(croix, 'the drawer cross is mounted')

  // When the cross is clicked.
  croix.props.onClick()

  // Then the drawer asks for its close, the sheet does not close itself.
  assert.deepEqual(closureList, ['close'])

  // Then Escape first hands the close to the drawer: the query stays set.
  const { renderedTree } = mountTree()
  const clearValue = []
  const openedNode = renderedTree({ query: '20', onQuery: (value) => clearValue.push(value), drawerOpen: true })
  openedNode.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(clearValue, [], 'Escape is for the drawer, not the field')

  // Then the drawer closed, the same Escape empties the query and the list resumes the
  // width: no more aside.
  const closedValue = renderedTree({ query: '20', onQuery: (value) => clearValue.push(value), drawerOpen: false })
  closedValue.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(clearValue, [''])
  assert.equal(findAll(closedValue, 'aside').length, 0)
})

/**
 * The creation drawer, mounted as the panel mounts it: the Missions tab
 * open and `creating` true. The panel consumes its twenty states, the drawer its
 * own — the same order on each render, so the setters fall back correctly.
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
  title: 'Create a mission',
  state: 'to-refine',
  type: 'story',
  priority: 'high',
  updatedAt: '2026-11-14T10:00:00Z',
}

function creationStates({ title = '', description = '', epic = '', options = CREATE_OPTIONS } = {}) {
  const emptyValue = { loading: false, missions: [], errors: [], workspaceId: null, workspaceRoot: null, count: null }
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
    emptyValue,
    '',
    { ...EMPTY_BAR.filters, state: ['done'] },
    null,
    'usage',
    null,
    true,
    // The tooltip layer, off at rest, then the Tasks badge.
    null,
    null,
    // The scan revision and the gesture lock, after the Tasks badge.
    0, false,
    // The drawer: options read, board and repository chosen, then the form.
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

function mountCreation(reglages = {}) {
  const stateList = creationStates(reglages)
  const loadedState = load(undefined, [...stateList])
  loadedState.api.apply(loadedState.ctx)
  const mountPanel = () => {
    const renderedView = loadedState.registered.main({})
    const nodeItem = findAll(renderedView, 'MissionCreateDrawer')[0]
    assert.ok(nodeItem, 'the panel mounts the creation drawer')
    return nodeItem
  }
  const node = mountPanel()
  const close = []
  const created = []
  const inner = renderTree({ ...node, props: {
    ...node.props,
    onClose: () => close.push('close'),
    // The panel's real callback follows: it is what rereads the list.
    onCreated: (value) => { created.push(value); node.props.onCreated(value) },
  } })
  const rerender = () => {
    loadedState.resetHooks()
    loadedState.queue.length = 0
    loadedState.queue.push(...stateList)
    return renderTree(mountPanel())
  }
  return { ...loadedState, node, inner, close, created, rerender, stateList }
}

test('the “Create a mission” button lives in the Missions bar only', () => {
  const { api, ctx, registered } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'missions'])
  api.apply(ctx)
  const viewNode = findAll(registered.main({}), 'MissionsView')[0]
  assert.ok(viewNode, 'the Missions view is mounted')

  const clickValue = []
  const withValue = renderTree({ ...viewNode, props: { ...viewNode.props, onNew: () => clickValue.push('new') } })
  const renderedButton = findAll(withValue, 'button').find((node) => node.props['aria-label'] === 'Create a mission')
  assert.ok(renderedButton, 'the button carries its accessible name')
  assert.equal(renderedButton.props['data-tip'], 'Create a mission')
  assert.equal(renderedButton.props.disabled, undefined)
  renderedButton.props.onClick()
  assert.deepEqual(clickValue, ['new'])

  // Done does not pass the prop: no view creates a mission by accident.
  const withoutValue = renderTree({ ...viewNode, props: { ...viewNode.props, onNew: null } })
  assert.equal(findAll(withoutValue, 'button').some((node) => node.props['aria-label'] === 'Create a mission'), false)
  assert.equal((SOURCE.match(/onNew: /g) ?? []).length, 1, 'a single tab passes the gesture')
})

test('the drawer shows the seven fields and the two server rows', () => {
  const { inner, close, effects } = mountCreation()
  const labels = findAll(inner, 'label')
    .filter((node) => node.props.className === 'wf-field')
    .map((node) => textOf(node.children[0]))
  assert.deepEqual(labels, ['Project', 'Repository', 'Title', 'Description', 'Type', 'Priority', 'Epic'])
  const textValue = textOf(inner)
  assert.match(textValue, /Status/)
  assert.match(textValue, /to-refine/)
  assert.match(textValue, /Assigned to me/)
  assert.match(textValue, /No epic/)
  assert.match(textValue, /MIS-1 · Fondations/)

  const create = findAll(inner, 'button').find((node) => textOf(node) === 'Create')
  assert.equal(create.props.disabled, true, 'empty title: Create is disabled')
  // Even forced, the empty form does not leave: no POST is emitted.
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => { recordedCalls.push(String(url)); throw new Error('unexpected fetch') }
  try {
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.deepEqual(recordedCalls, [])
  } finally {
    globalThis.fetch = realFetch
  }
  const cancelAction = findAll(inner, 'button').find((node) => textOf(node) === 'Cancel')
  cancelAction.props.onClick()
  assert.deepEqual(close, ['close'])

  // Escape closes: the drawer effect listens for the key.
  const realDocument = globalThis.document
  const listeners = {}
  globalThis.document = { addEventListener: (name, fn) => { listeners[name] = fn }, removeEventListener: () => {} }
  try {
    const escape = effects.find((effect) => String(effect.fn).includes("'Escape'") && /onClose/.test(String(effect.fn)))
    assert.ok(escape, 'the drawer listens for Escape')
    escape.fn()
    listeners.keydown({ key: 'Escape' })
    assert.deepEqual(close, ['close', 'close'])
  } finally {
    globalThis.document = realDocument
  }
})

test('changing board reloads its lists and sets the epic back to “No epic”', () => {
  const { inner, setters, rerender } = mountCreation({ epic: '1' })

  const board = findAll(inner, 'select').find((node) => node.props['aria-label'] === 'Project')
  board.props.onChange({ target: { value: 'leg' } })
  assert.ok(setters.includes('leg'), 'the chosen board is set')
  assert.ok(setters.includes(''), 'the epic returns to “No epic”')

  const afterCall = rerender()
  const boardApres = findAll(afterCall, 'select').find((node) => node.props['aria-label'] === 'Project')
  assert.equal(boardApres.props.value, 'leg')
  const epicApres = findAll(afterCall, 'select').find((node) => node.props['aria-label'] === 'Epic')
  assert.equal(epicApres.props.value, '')
  // The epics effect only leaves once a board is chosen, and names it.
  assert.match(SOURCE, /if \(!trackerId\) return undefined/)
  assert.match(SOURCE, /CREATE_EPICS_URL\}\?tracker=\$\{encodeURIComponent\(trackerId\)\}/)
})

test('creating sends the canonical once, then rereads the list and opens the row', async () => {
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const targetNode = String(url)
    recordedCalls.push({ url: targetNode, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (targetNode === 'missions/api/create') {
      return { ok: true, status: 201, json: async () => CREATE_MISSION }
    }
    if (targetNode === 'missions/api/list?refresh=1') {
      return { ok: true, json: async () => ({ missions: [CREATE_MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    throw new Error(`unexpected recordedCall: ${targetNode}`)
  }
  try {
    const { inner, setters, created } = mountCreation({ title: 'Create a mission', description: 'The form.', epic: '1' })
    const form = findAll(inner, 'form')[0]
    form.props.onSubmit({ preventDefault() {} })
    form.props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))

    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.method === 'POST').length, 1, 'a double click creates only one mission')
    assert.deepEqual(recordedCalls[0], {
      url: 'missions/api/create',
      method: 'POST',
      body: { tracker: 'mis', project: 'missions', title: 'Create a mission', description: 'The form.', type: 'story', priority: 'normal', epic: '1' },
    })
    assert.equal(recordedCalls[1].url, 'missions/api/list?refresh=1', 'the list is reread before any detail')
    assert.deepEqual(created, [CREATE_MISSION])
    assert.deepEqual(setters.at(-1), CREATE_MISSION, 'the created mission is selected by its key')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a refusal shows its message, keeps the input and opens no drawer', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({ error: 'GitHub: validation failed' }) })
  try {
    const { inner, setters, created, rerender } = mountCreation({ title: 'Create a mission' })
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))

    assert.deepEqual(created, [])
    assert.ok(setters.includes('GitHub: validation failed'))
    const afterCall = rerender()
    assert.match(textOf(afterCall), /GitHub: validation failed/)
    assert.equal(findAll(afterCall, 'input').find((node) => node.props['aria-label'] === 'Title').props.value, 'Create a mission')
    assert.equal(findAll(afterCall, 'button').find((node) => textOf(node) === 'Create').props.disabled, false)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a creation warning reads, then the row opens on closing', async () => {
  const warningValue = 'the issue was created, but its mission folder could not be written: EACCES'
  const recordedCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const targetNode = String(url)
    recordedCalls.push({ url: targetNode, method: init.method ?? 'GET' })
    if (targetNode === 'missions/api/create') {
      return { ok: true, status: 201, json: async () => ({ ...CREATE_MISSION, warning: warningValue }) }
    }
    if (targetNode === 'missions/api/list?refresh=1') {
      return { ok: true, json: async () => ({ missions: [CREATE_MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    throw new Error(`unexpected recordedCall: ${targetNode}`)
  }
  try {
    // Given the drawer mounted, whose creation answers 201 with a warning.
    const mountedView = mountCreation({ title: 'Create a mission' })
    findAll(mountedView.inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))

    // Then no row opens, and the warning is the drawer state.
    assert.deepEqual(mountedView.created, [], 'no row open while the warning is displayed')
    const stateName = mountedView.setters.filter((value) => value && typeof value === 'object' && 'warning' in value).at(-1)
    assert.match(stateName.warning, new RegExp(warningValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

    // Then the rendered form freezes and says what was not written.
    const stateList = mountedView.stateList
    stateList[stateList.length - 1] = stateName
    mountedView.resetHooks()
    mountedView.queue.length = 0
    mountedView.queue.push(...stateList)
    const afterCall = renderTree(findAll(mountedView.registered.main({}), 'MissionCreateDrawer')[0])
    assert.match(textOf(afterCall), /its mission folder could not be written/)
    assert.equal(findAll(afterCall, 'button').some((node) => textOf(node) === 'Create'), false, 'the form can no longer be replayed')
    assert.equal(findAll(afterCall, 'input').find((node) => node.props['aria-label'] === 'Title').props.disabled, true)

    // When on closedNode.
    findAll(afterCall, 'button').find((node) => textOf(node) === 'Close').props.onClick()
    await new Promise((done) => setTimeout(done, 10))

    // Then the created row is reread, without replaying the creation.
    assert.equal(recordedCalls.filter((recordedCall) => recordedCall.method === 'POST').length, 1, 'a single creation POST')
    assert.ok(recordedCalls.some((recordedCall) => recordedCall.url === 'missions/api/list?refresh=1'), 'the list is reread on closing')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a stale list answer does not remove the created row', async () => {
  const realFetch = globalThis.fetch
  let releaseHandler = null
  const retenue = new Promise((resolve) => { releaseHandler = resolve })
  let lectures = 0
  globalThis.fetch = async (url, init = {}) => {
    const targetNode = String(url)
    if (targetNode === 'missions/api/done/count') return { ok: true, json: async () => ({ count: 0, errors: [] }) }
    if (targetNode === 'missions/api/repositories/count') return { ok: true, json: async () => ({ count: 0 }) }
    if (targetNode === 'missions/api/create') return { ok: true, status: 201, json: async () => CREATE_MISSION }
    if (targetNode === 'missions/api/list' || targetNode === 'missions/api/list?refresh=1') {
      lectures += 1
      // The first read, the mount one, stays in flight: it answers the
      // page before the creation when the test releases it.
      if (lectures === 1) {
        await retenue
        return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
      }
      return { ok: true, json: async () => ({ missions: [CREATE_MISSION], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
    throw new Error(`unexpected recordedCall: ${targetNode}`)
  }
  try {
    // Given a mounted panel whose list read is held
    const { inner, setters, effects, created } = mountCreation({ title: 'Create a mission' })
    const mountedView = effects.find((effect) => String(effect.fn).includes('loadDoneCount()') && String(effect.fn).includes('loadRepositoryCount()'))
    mountedView.fn()
    await new Promise((done) => setTimeout(done, 0))
    assert.equal(lectures, 1, 'the mount read is in flight')

    // When the creation answers, then the refreshed list carries the key
    findAll(inner, 'form')[0].props.onSubmit({ preventDefault() {} })
    await new Promise((done) => setTimeout(done, 10))
    assert.deepEqual(created, [CREATE_MISSION])

    // Then the stale answer arrives without removing the row, and the drawer stays
    // open: the fresh read keeps control of the view.
    releaseHandler()
    await new Promise((done) => setTimeout(done, 10))
    const viewNode = publishedViews(setters, viewWithoutAnswer()).at(-1)
    assert.deepEqual(viewNode.missions.map((mission) => mission.key), ['MIS-42'])
    assert.deepEqual(setters.at(-1), CREATE_MISSION, 'the drawer stays open on the created row')
  } finally {
    globalThis.fetch = realFetch
  }
})

/* Tooltips: one layer in the panel, one `data-tip` per mute gesture, no title. */

/** A fake trigger: the harness has no DOM, the layer only reads
 * `closest`, `getAttribute`, `matches`, `isConnected` and the rectangle. */
function fakeTrigger({
  nameValue = 'Refresh',
  rect = { top: 120, left: 40, width: 34, height: 34 },
  focusMatches = () => true,
  ...over
} = {}) {
  const triggerNode = {
    getAttribute: (attribut) => (attribut === 'data-tip' ? nameValue : null),
    getBoundingClientRect: () => ({ ...rect }),
    matches: () => true,
    isConnected: true,
    contains: (nodeItem) => nodeItem === triggerNode,
    ...over,
  }
  return {
    triggerNode,
    targetNode: {
      closest: (selectorNode) => (selectorNode === '[data-tip]' ? triggerNode : null),
      matches: focusMatches,
    },
  }
}

/** The panel mounted on the list, ready to receive its events. */
function panelForTooltip() {
  const loadedState = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'missions', '', { ...EMPTY_BAR.filters }])
  loadedState.api.apply(loadedState.ctx)
  return { ...loadedState, panelView: loadedState.registered.main({}) }
}

test('a single tooltip, mounted at the panel root and off at rest', () => {
  // Given the panel mounted on the list, nothing hovered
  const tree = mountPanel([EMPTY_BAR, openView(DASH_MISSIONS), 'missions', '', { ...EMPTY_BAR.filters }])

  // When the tooltip layer is searched
  const couches = findAll(tree, 'div').filter((node) => node.props.role === 'tooltip')
  const panelView = findAll(tree, 'div').find((node) => node.props.className === 'missions-panel')

  // Then a single one, child of the root, and invisible
  assert.equal(couches.length, 1, 'a single layer, always the same')
  assert.ok(panelView.children.includes(couches[0]), 'the layer is a child of the panel root')
  assert.equal(couches[0].props['data-shown'], 'false', 'no tooltip at rest')
  assert.equal(couches[0].props['aria-hidden'], 'true')
  assert.equal(textOf(couches[0]), '')
  // No portal: the layer stays in the component that declares it.
  assert.doesNotMatch(SOURCE, /createPortal/)
  assert.doesNotMatch(SOURCE, /document\.body/)
  assert.doesNotMatch(SOURCE, /@deepseek-ai\/dsh-client-ui-primitives/)
})

test('each single-icon button, in every drawer, is named by a data-tip', () => {
  // Given the eight trees that carry a button with no visible text
  const arbres = [
    mountPanel([EMPTY_BAR, openView(DASH_MISSIONS), 'missions', '', { ...EMPTY_BAR.filters }]),
    mountDrawer({ ...MISSION, state: 'in-review', translations: TRANSLATIONS, updatedAt: MISSION.updated }).tree,
    mountDrawer({ ...MISSION, url: null, updatedAt: MISSION.updated }).tree,
    mountClosureDrawer().tree,
    mountArchiveDrawer().tree,
    mountCreation({}).inner,
    showRepositories(scanReady(REPO_SCAN), null, memorySession(WORKTREES_SHOWN)).inner,
    repositoryDrawer(REPO_SCAN.repositories[1]).inner,
  ]

  // When each mute button is walked
  let muets = 0
  for (const renderedTree of arbres) {
    for (const renderedButton of findAll(renderedTree, 'button')) {
      if (textOf(renderedButton).trim() !== '') continue
      muets += 1
      // Then it is named by the tooltip, never by the native title
      assert.equal(renderedButton.props.title, undefined, `${gestureName(renderedButton)} no longer carries a native title`)
      const nameValue = tooltipOf(renderedTree, renderedButton)
      assert.equal(typeof nameValue, 'string', `${gestureName(renderedButton)} carries a tooltip`)
      assert.notEqual(nameValue.trim(), '')
    }
  }
  assert.ok(muets >= 5, 'the inventory mounts the remaining mute gestures')
})

test('the workflow editor names its two single-icon buttons', () => {
  // Given the editor open on the graph, one arc per line
  const graphNode = showWorkflows([workflowEntry()], { tab: 'graph' }).rendered

  // When the gesture that removes an arc is read
  const removeValue = findAll(graphNode, 'button').find((node) => node.props.className === 'wf-arc-del')

  // Then it carries its accessible name and its tooltip, without a title
  assert.ok(removeValue, 'the graph renders the arc removal')
  assert.equal(gestureName(removeValue), 'Delete the arc')
  assert.equal(tooltipOf(graphNode, removeValue), 'Delete the arc')
  assert.equal(removeValue.props.title, undefined, 'no more native title')

  // Given the creation open on its form
  const creation = showWorkflows([workflowEntry()], { tab: 'infos', creating: true }).rendered

  // When the drawer cross is read
  const closeControl = findAll(creation, 'button').find((node) => node.props.className === 'missions-drawer-close')

  // Then it says what it closes, and nothing else
  assert.ok(closeControl, 'the creation renders its cross')
  assert.equal(gestureName(closeControl), 'Close the creation')
  assert.equal(tooltipOf(creation, closeControl), 'Close the creation')
  assert.equal(closeControl.props.title, undefined, 'no more native title')
})

test('should say why a mission gesture is disarmed, on its title and its note', () => {
  // Given a mission without a branch: the session is disabled.
  const withoutBranch = mountDrawer({ ...MISSION, branch: null, base: null, updatedAt: MISSION.updated }).tree
  const session = sessionButton(withoutBranch)

  // Then the reason is written on the button, and the note stays the lock's.
  assert.ok(session)
  assert.equal(session.props.disabled, true)
  assert.equal(session.props.title, 'branch is not declared, set it below or in the mission folder')
  assert.equal(session.props['aria-describedby'], 'missions-session-blocked')
  assert.equal(gestureName(session), 'Start a session — execution', 'the accessible name does not move')

  // A mission without a tracker link simply has no tracker item in More.
  const withoutTracker = mountDrawer({ ...MISSION, url: null, updatedAt: MISSION.updated })
  const labels = moreItemsOf(withoutTracker).map((node) => textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label')))
  assert.equal(labels.includes('Open on the tracker'), false)
})

test('should say why a worktree action is closed, on its title', () => {
  // Given a worktree on main: its push is refused, with the reason on the title.
  const scan = {
    ...REPO_SCAN,
    repositories: [
      REPO_SCAN.repositories[0],
      { ...REPO_SCAN.repositories[2], name: 'on-main', branch: 'main', upstream: 'origin/main' },
    ],
  }
  const renderedView = repositoryDrawer(scan.repositories[1])
  const push = drawerButton(renderedView.inner, 'Push')
  assert.ok(push)
  assert.equal(push.props.disabled, true)
  assert.match(push.props.title, /main is never pushed/)

  // And a repository still loading keeps Squash visible, with its reason.
  const loadingState = squashDrawer(REPO_SCAN.repositories[1], { detail: { loading: true, data: null, error: null } }).inner
  const squash = squashButton(loadingState)
  assert.equal(squash.props.disabled, true)
  assert.match(textOf(squash), /Reading the repository…/)
})

test('the panel root arms the hover', async () => {
  // Given the panel mounted on the list
  const { panelView, setters } = panelForTooltip()

  // Then the pointer listeners are set on the root, not on each button
  for (const nameValue of ['onPointerOver', 'onPointerOut', 'onPointerDown']) {
    assert.equal(typeof panelView.props[nameValue], 'function', `the root listens for ${nameValue}`)
  }

  const { triggerNode, targetNode } = fakeTrigger()

  // When the pointer enters the trigger
  panelView.props.onPointerOver({ target: targetNode })

  // Then the tooltip waits for its delay, then reads the trigger name
  assert.equal(setters.length, 0, 'the hover does not open at once')
  await new Promise((done) => setTimeout(done, 160))
  assert.equal(setters.at(-1).text, 'Refresh', 'the hover opens the tooltip')
  assert.deepEqual(setters.at(-1).trigger, { top: 120, left: 40, width: 34, height: 34 })

  // When the pointer moves inside the trigger
  panelView.props.onPointerOut({ target: targetNode, relatedTarget: triggerNode })
  // Then the bubble stays
  assert.equal(setters.at(-1).text, 'Refresh', 'a movement inside the trigger does not close it')

  // When the pointer leaves toward the outside
  panelView.props.onPointerOut({ target: targetNode, relatedTarget: null })
  // Then the bubble closes
  assert.equal(setters.at(-1), null, 'leaving closes')

  // When a click falls on the root, bubble open
  panelView.props.onPointerOver({ target: targetNode })
  await new Promise((done) => setTimeout(done, 160))
  panelView.props.onPointerDown()
  // Then the click closes before the gesture moves the panel
  assert.equal(setters.at(-1), null, 'a click closes')

  // When the pointer enters a zone without a gesture, bubble open
  panelView.props.onPointerOver({ target: targetNode })
  panelView.props.onPointerOver({ target: { closest: () => null } })
  // Then the bubble does not survive outside its trigger
  assert.equal(setters.at(-1), null, 'outside any gesture, the bubble closes')
})

test('the panel root arms focus and Escape', () => {
  // Given the panel mounted and a trigger reached from the keyboard
  const { panelView, setters, effects } = panelForTooltip()

  // Then the focus listeners are set on the root
  for (const nameValue of ['onFocusIn', 'onFocusOut']) {
    assert.equal(typeof panelView.props[nameValue], 'function', `the root listens for ${nameValue}`)
  }

  const { targetNode } = fakeTrigger()

  // When the focus arrives from the keyboard
  panelView.props.onFocusIn({ target: targetNode })
  // Then the tooltip opens without waiting
  assert.equal(setters.at(-1).text, 'Refresh', 'focus opens without delay')

  // When the focus leaves the root
  panelView.props.onFocusOut({ target: targetNode, relatedTarget: null })
  // Then the bubble closes
  assert.equal(setters.at(-1), null)

  // When a click focuses a button, which is then not `:focus-visible`
  const souris = fakeTrigger({ focusMatches: () => false })
  panelView.props.onFocusIn({ target: souris.targetNode })
  // Then nothing opens: the click does not call a tooltip
  assert.equal(setters.at(-1), null, 'the focus of a click opens nothing')

  // When keyboard focus enters a wrapped button: the container that
  // carrying `data-tip` is a `span` that never matches `:focus-visible`, but
  // it is the focused button that decides
  const wrapper = fakeTrigger({ matches: () => false, focusMatches: () => true })
  panelView.props.onFocusIn({ target: wrapper.targetNode })
  // Then the tooltip opens anyway
  assert.equal(setters.at(-1).text, 'Refresh', 'the focused button decides, not the container')

  // When Escape falls on the document, bubble open from the keyboard
  assert.match(SOURCE, /const TIP_DELAY = 120/)
  const listenerList = new Map()
  const realDocument = globalThis.document
  globalThis.document = {
    addEventListener: (type, callback) => { listenerList.set(type, callback) },
    removeEventListener: (type) => { listenerList.delete(type) },
  }
  try {
    const keyValue = effects.find((effect) => /addEventListener\('keydown'/.test(String(effect.fn)) && /dropTip/.test(String(effect.fn)))
    assert.ok(keyValue, 'Escape is armed for the layer')
    panelView.props.onFocusIn({ target: targetNode })
    const removeValue = keyValue.fn()
    listenerList.get('keydown')({ key: 'Escape' })
    // Then the key closes without moving the focus
    assert.equal(setters.at(-1), null, 'Escape closes')
    removeValue()
    assert.equal(listenerList.has('keydown'), false, 'the key does not survive the panel')
  } finally {
    globalThis.document = realDocument
  }
})

test('a removed trigger opens no tooltip', async () => {
  // Given a trigger the hover left, then that the panel unmounted
  const { panelView, setters } = panelForTooltip()
  const { targetNode } = fakeTrigger({ isConnected: false })

  // When the pointer enters then waits for the delay
  panelView.props.onPointerOver({ target: targetNode })
  await new Promise((done) => setTimeout(done, 160))

  // Then nothing opens: a detached node has no box to land in
  assert.equal(setters.length, 0, 'a detached trigger opens nothing')
})

test('the layer sets itself from the trigger rectangle, never by guesswork', () => {
  // Given the delivered bundle
  // When the placement effect is read
  // Then it goes through the pure function, with the measured panel boxes and
  // layer, and the layer stays inert under the pointer
  assert.match(SOURCE, /const placed = placeTooltip\(tip\.trigger, panel\.getBoundingClientRect\(\), layer\.getBoundingClientRect\(\), TIP_GAP\)/)
  assert.match(rule('.missions-tip'), /pointer-events: none/)
})

test('the layer has its rule in both themes, with no hard-coded color', () => {
  // Given the bundle rules
  // When the layer rule is read
  // Then it positions itself absolutely, above the content, and does not take the pointer
  const base = rule('.missions-tip')
  assert.match(base, /position: absolute/)
  assert.match(base, /z-index: 40/)
  assert.match(rule('.missions-tip[data-shown="true"]'), /opacity: 1/)
  assert.match(rule('.missions-tip-anchor'), /display: inline-flex/)
  // The face rendered by `placeTooltip` is consumed by the stylesheet.
  assert.match(rule('.missions-tip[data-side="top"]'), /transform-origin: 50% 100%/)
  assert.match(rule('.missions-tip[data-side="bottom"]'), /transform-origin: 50% 0/)
  // No hard-coded color: both themes go through their variables.
  assert.doesNotMatch(base, /#[0-9a-fA-F]{3,6}\b/)
  assert.match(base, /var\(--dsw-alias-border-l2/)
  const paperSkin = rule('.missions-panel[data-skin="paper"] .missions-tip')
  assert.match(paperSkin, /border: 1\.5px solid var\(--skin-ink\)/)
  assert.match(paperSkin, /background: var\(--skin-page-2\)/)
  // The dark theme rewrites only the shadow.
  assert.match(SOURCE, /:root\[data-ds-dark-theme\] \.missions-tip,\s+body\[data-ds-dark-theme\] \.missions-tip \{/)
  // Transitions are cut for those who refuse them.
  assert.match(SOURCE, /@media \(prefers-reduced-motion: reduce\) \{\s*\.missions-tip \{ transition: none; \}/)
})

test('the paper skin draws the switch badge as a four-blade shuriken', () => {
  // Given the paper rules of the badge and its hole
  const badgeNode = skinRule('.missions-panel[data-skin="paper"] .missions-switch-thumb')
  const trou = skinRule('.missions-panel[data-skin="paper"] .missions-switch-thumb::after')

  // When the shape and the hole are read
  // Then the badge is the four-blade star of the mockup, in ink
  assert.match(badgeNode, /clip-path: polygon\(50% 0%, 72\.6% 27\.4%, 100% 50%, 72\.6% 72\.6%, 50% 100%, 27\.4% 72\.6%, 0% 50%, 27\.4% 27\.4%\)/)
  assert.match(badgeNode, /background: var\(--skin-ink\)/)
  // The 12 px round and its shadow left the badge: the shape carries the meaning
  assert.match(badgeNode, /border-radius: 0/)
  assert.match(badgeNode, /box-shadow: none/)
  // The center hole is a 4 px round, painted by a centered pseudo-element
  assert.match(trou, /width: 4px/)
  assert.match(trou, /height: 4px/)
  assert.match(trou, /border-radius: 50%/)
  assert.match(trou, /inset: 0/)
  assert.match(trou, /margin: auto/)
})

test('the paper switch paints only with the theme tokens', () => {
  // Given each paper rule that touches the switch
  const selectorNodes = [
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

  // When the bodies of these rules are read
  const bodyValue = selectorNodes.map((selectorNode) => skinRule(selectorNode))

  // Then none carries a hard-coded color: neither hexadecimal nor function
  for (const [index, textValue] of bodyValue.entries()) {
    assert.doesNotMatch(textValue, /#[0-9a-fA-F]{3,8}\b/, `hard-coded color in ${selectorNodes[index]}`)
    assert.doesNotMatch(textValue, /\b(?:rgb|rgba|hsl|hsla)\(/, `hard-coded color in ${selectorNodes[index]}`)
  }
  // and each hue set comes from a `--skin-` token of the theme
  for (const [index, textValue] of bodyValue.entries()) {
    for (const [, fieldValue] of textValue.matchAll(/(?:background|border|border-color|color):\s*([^;]+);/g)) {
      assert.match(fieldValue, /var\(--skin-/, `hue outside tokens in ${selectorNodes[index]}`)
    }
  }
})

test('only the Blocked drawer keeps the danger red on the switch', () => {
  // Given the ordinary active state rule and the blocked drawer one
  const activeItem = skinRule('.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-track')
  const blockedValue = skinRule('.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-track')
  const trou = skinRule('.missions-panel[data-skin="paper"] .missions-blocked .missions-switch[aria-checked="true"] .missions-switch-thumb::after')
  const badgeNode = skinRule('.missions-panel[data-skin="paper"] .missions-switch[aria-checked="true"] .missions-switch-thumb')

  // When their declarations are read
  // Then ordinary activation takes the orange accent and the ink border
  assert.match(activeItem, /background: var\(--skin-accent\)/)
  assert.match(activeItem, /border-color: var\(--skin-ink\)/)
  // and the blocked drawer keeps the red, badge hole included
  assert.match(blockedValue, /background: var\(--skin-danger\)/)
  assert.match(blockedValue, /border-color: var\(--skin-danger-strong\)/)
  assert.match(trou, /background: var\(--skin-danger\)/)
  // The active badge stays in accent ink: it contrasts on both
  // active tracks, orange as red, in both themes.
  assert.match(badgeNode, /background: var\(--skin-accent-ink\)/)
})

test('the switch keeps its markup: a named button, a track and a badge', () => {
  // Given the base Switch component
  const startValue = SOURCE.indexOf('function Switch({ label, checked, onChange, disabled = false })')
  assert.ok(startValue >= 0, 'the Switch component is the base one')
  const bodyValue = SOURCE.slice(startValue, SOURCE.indexOf('function ', startValue + 1))

  // When its body is read
  // Then a button[role=switch] remains with its state, its track and its badge
  assert.match(bodyValue, /role: 'switch'/)
  assert.match(bodyValue, /'aria-checked': checked \? 'true' : 'false'/)
  assert.match(bodyValue, /className: 'missions-switch'/)
  assert.match(bodyValue, /className: 'missions-switch-track'/)
  assert.match(bodyValue, /className: 'missions-switch-thumb'/)
  assert.match(bodyValue, /className: 'missions-switch-label'/)
  // and the drawing added no attribute to the markup: no shape carried in hard
  assert.doesNotMatch(bodyValue, /clip-path|shuriken|data-form/)
})

test('reduced motion cuts the transition of the paper switch', () => {
  // Given the panel media query
  const at = SOURCE.indexOf('@media (prefers-reduced-motion: reduce) { .missions-switch-track, .missions-switch-thumb { transition: none; } }')

  // When the rule is searched in the source
  // Then it cuts the track and the badge, those the paper skin animates
  assert.ok(at >= 0, 'the media query covers the track and the badge')

  // and the paper block re-lights no transition that this media query does not
  // would not cut.
  const paperSkin = SOURCE.slice(
    SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-switch {'),
    SOURCE.indexOf('.missions-panel[data-skin="paper"] .missions-clear {'),
  )
  assert.doesNotMatch(paperSkin, /transition/)
})

test('should offer the split in More only in review, for a one-pair mission', () => {
  const labelsOf = (mission) => moreItemsOf(mountDrawer(mission)).map((node) => (
    textOf(findAll(node, 'span').find((span) => span.props.className === 'missions-menu-label'))
  ))

  for (const state of ['to-refine', 'ready', 'in-progress', 'ready-for-prod', 'done', 'blocked', null]) {
    assert.equal(labelsOf({ ...MISSION, state, updatedAt: MISSION.updated }).includes('Split into several PRs'), false, `no split for ${state}`)
  }
  assert.equal(labelsOf({ ...MISSION, state: 'in-review', updatedAt: MISSION.updated }).includes('Split into several PRs'), true)

  // A mission already split declares its list: the gesture disappears.
  const alreadyValue = {
    ...MISSION,
    state: 'in-review',
    branches: [
      { branch: 'fix/mis-42-p1', base: 'main' },
      { branch: 'fix/mis-42', base: 'fix/mis-42-p1' },
    ],
    updatedAt: MISSION.updated,
  }
  assert.equal(labelsOf(alreadyValue).includes('Split into several PRs'), false)
})

test('should disarm the split with the session lock and open its prompt from More', async () => {
  const captures = []
  const services = {
    getService: (name) =>
      name === 'uiWorkspace'
        ? { startSession: (id, options) => captures.push(options?.prompt) }
        : null,
  }
  // Given a mission in review without a declared branch.
  const withoutValue = mountDrawer({ ...MISSION, state: 'in-review', branch: null, updatedAt: MISSION.updated })
  const blockedValue = itemDeMore(openMore(withoutValue), 'Split into several PRs')
  assert.ok(blockedValue)
  assert.equal(blockedValue.props.disabled, true)

  // When the declared mission opens its split session from More.
  const renderedView = mountDrawer(
    { ...MISSION, state: 'in-review', repo: '~/projects/missions', updatedAt: MISSION.updated },
    { services, workspaceId: 'w' },
  )
  await itemDeMore(openMore(renderedView), 'Split into several PRs').props.onClick()

  assert.equal(captures.length, 1)
  assert.match(captures[0], /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.match(captures[0], /Current step: review \(status in-review\)\./)
  assert.match(captures[0], /You only do the PR split/)
  assert.match(captures[0], /Branch: fix\/mis-42; base: main\./)
})

test('the drawer of a split mission shows the list and hides the editor', () => {
  const pairList = [
    { branch: 'fix/mis-42-p1', base: 'main' },
    { branch: 'fix/mis-42-p2', base: 'fix/mis-42-p1' },
    { branch: 'fix/mis-42', base: 'fix/mis-42-p2' },
  ]
  const { tree } = mountDrawer({ ...MISSION, state: 'in-review', branches: pairList, updatedAt: MISSION.updated })

  const itemList = findAll(tree, 'ul').find((node) => node.props.className === 'missions-pairs-list')
  assert.ok(itemList, 'the pairs list is rendered')
  assert.equal(findAll(itemList, 'li').length, 3)
  const items = findAll(itemList, 'li')
  assert.match(textOf(items[0]), /fix\/mis-42-p1 on main/)
  assert.match(textOf(items[0]), /mission base/)
  assert.match(textOf(items[1]), /fix\/mis-42-p2 on fix\/mis-42-p1/)
  assert.doesNotMatch(textOf(items[1]), /mission base/)
  assert.match(textOf(items[2]), /fix\/mis-42 on fix\/mis-42-p2/)

  // The editor of a pair is hidden: neither Branch/Base field nor Save.
  assert.equal(findAll(tree, 'input').filter((node) => node.props.className === 'missions-declare-input').length, 0)
  assert.equal(findAll(tree, 'button').filter((node) => node.props.className === 'missions-declare-save').length, 0)
  assert.match(textOf(tree), /the list is read here and written by the split session/)

  // With one pair, the drawer keeps its two fields and its Save.
  const simple = mountDrawer({ ...MISSION, state: 'in-progress', updatedAt: MISSION.updated }).tree
  assert.equal(findAll(simple, 'input').filter((node) => node.props.className === 'missions-declare-input').length, 2)
  assert.equal(findAll(simple, 'button').filter((node) => node.props.className === 'missions-declare-save').length, 1)
})

test('applyDeclaration follows the pairs returned by the server', () => {
  const pairList = [
    { branch: 'fix/mis-42-p1', base: 'main' },
    { branch: 'fix/mis-42', base: 'fix/mis-42-p1' },
  ]
  const { drawer, setters } = mountDrawer({ ...MISSION, updatedAt: MISSION.updated })
  const onSaved = drawer.props.onSaved
  assert.equal(typeof onSaved, 'function')

  onSaved({ key: MISSION.key, folder: 'MIS-42', branch: 'fix/mis-42-p1', base: 'main', branches: pairList })
  const [setView, setDoneView, setSelected] = setters.slice(-3)
  const viewNode = setView({ missions: [{ ...MISSION }] })
  assert.deepEqual(viewNode.missions[0].branches, pairList)
  assert.equal(viewNode.missions[0].branch, 'fix/mis-42-p1')
  assert.deepEqual(setDoneView({ missions: [{ ...MISSION }] }).missions[0].branches, pairList)
  assert.deepEqual(setSelected({ ...MISSION }).branches, pairList)

  // An inherited save erases the list: the mission becomes one pair again.
  onSaved({ key: MISSION.key, folder: 'MIS-42', branch: 'fix/mis-42', base: 'main' })
  const [setView2, , setSelected2] = setters.slice(-3)
  const vue2 = setView2({ missions: [{ ...MISSION, branches: pairList }] })
  assert.equal('branches' in vue2.missions[0], false)
  assert.equal('branches' in setSelected2({ ...MISSION, branches: pairList }), false)
})

/* Tasks: the tab, its local list, its search and its drawer. */

const EMPTY_TASK_VIEW = { loading: false, tasks: [], errors: [] }
const EMPTY_TASK_FORM_TEST = { id: null, title: '', description: '', priority: 'normal', due: '' }
const TASK = {
  id: 1,
  title: 'Restart the accountant',
  description: 'Invoice #4210,\npayment expected on the 15th.',
  priority: 'high',
  due: '2026-12-10',
  done: false,
  createdAt: '2026-12-03T10:00:00.000Z',
  updatedAt: '2026-12-03T10:00:00.000Z',
}

const REAL_FETCH = globalThis.fetch

test.after(() => {
  globalThis.fetch = REAL_FETCH
})

function taskStates(view, {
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
    { ...openView(DASH_MISSIONS), workspaceId, workspaceRoot },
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
    null,
    false,
    null,
    count,
    // The scan revision and the gesture lock, before the view.
    0, false,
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
 * The Tasks tab mounted: the panel consumes its nineteen states, the view its
 * own. `fetch` is observed to prove that no gesture leaves the store.
 */
function mountTasks(view, options = {}) {
  const { api, ctx, registered, effects, setters } = load(undefined, taskStates(view, options), memorySession({ 'missions.tab': 'tasks' }))
  api.apply(ctx)
  const tree = registered.main({ services: options.services })
  const node = findAll(tree, 'TasksView')[0]
  assert.ok(node, 'the Tasks tab carries its view')
  const inner = renderTree(node)

  const recordedCalls = []
  globalThis.fetch = async (url, init = {}) => {
    const targetNode = String(url)
    recordedCalls.push({
      url: targetNode,
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    })
    if (typeof options.fetch === 'function') return options.fetch(targetNode, init)
    return { ok: true, json: async () => ({ tasks: view.tasks ?? [], errors: view.errors ?? [] }) }
  }

  return {
    tree,
    node,
    inner,
    effects,
    setters,
    recordedCalls,
  }
}

function taskRows(inner) {
  return findAll(inner, 'li').filter((li) => String(li.props.className ?? '').startsWith('missions-task'))
}

function rowTexts(inner) {
  return taskRows(inner).map((li) => textOf(li))
}

function drawerOf(inner) {
  return findAll(inner, 'aside')[0]
}

function buttonOf(root, label) {
  return findAll(root, 'button').find((button) => textOf(button) === label)
}

function searchField(inner) {
  return findAll(inner, 'input').find((input) => input.props.type === 'search')
}

function listColumn(inner) {
  return findAll(inner, 'div').find((node) => node.props.className === 'missions-body missions-tasks')
}

function nextTurn() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test('the Tasks tab mounts its two columns and its empty drawer', () => {
  // Given the Tasks tab open, with no task chosen.
  const { tree, inner } = mountTasks(EMPTY_TASK_VIEW)

  // Then the view replaces the panel body, no mission drawer doubles
  assert.equal(findAll(tree, 'TasksView').length, 1)
  assert.equal(findAll(tree, 'MissionsView').length, 0)
  assert.equal(findAll(tree, 'aside').length, 0, 'the mission drawer is not mounted')
  const tabNode = tabOf(tree, 'tasks')
  assert.equal(tabNode.props['aria-selected'], 'true')
  assert.equal(tabNode.props['aria-controls'], 'missions-view-tasks')

  // Then the view renders two columns: the list first, the drawer then
  assert.equal(inner.type, 'fragment')
  assert.equal(inner.children.length, 2, 'the list and its drawer')
  const [itemList, drawerView] = inner.children
  assert.equal(itemList.props.className, 'missions-body missions-tasks')
  assert.equal(itemList.props.role, 'tabpanel')
  assert.equal(itemList.props.id, 'missions-view-tasks')
  assert.equal(itemList.props['aria-labelledby'], 'missions-tab-tasks')
  assert.equal(drawerView.props.className, 'missions-drawer missions-drawer--empty')
  assert.equal(drawerView.props.role, 'complementary')
  assert.equal(drawerView.props['aria-label'], 'Task details')
  assert.equal(textOf(drawerView), 'Select a task to see its details and act on it.')

  // Then the drawer width is the Missions one, 380 px at most 46%
  assert.match(rule('.missions-drawer'), /width: 380px/)
  assert.match(rule('.missions-drawer'), /max-width: 46%/)
})

test('a task row carries only its reference and its title', () => {
  // Given two tasks, one open and one done
  const tasks = [
    TASK,
    { ...TASK, id: 2, title: 'Renew the subscription', description: null, priority: 'normal', due: null, done: true },
  ]
  const { inner } = mountTasks({ loading: false, tasks, errors: [] })

  // Then each row is only a button carrying `#id` and the title
  const rowsList = taskRows(inner)
  assert.equal(rowsList.length, 2)
  for (const [index, rowNode] of rowsList.entries()) {
    const renderedButton = findAll(rowNode, 'button')[0]
    assert.equal(renderedButton.props.className, 'missions-task-row')
    assert.equal(textOf(renderedButton), `#${tasks[index].id}${tasks[index].title}`)
    assert.equal(findAll(rowNode, 'input').length, 0, 'no checkbox')
    assert.equal(findAll(rowNode, 'button').length, 1, 'a single gesture per row')
    assert.equal(renderedButton.props['aria-selected'], 'false')
  }

  // Then the done one stays after the open one, struck through by its class
  assert.equal(rowsList[1].props.className, 'missions-task missions-task--done')
  assert.match(rule('.missions-task--done .missions-task-title'), /line-through/)

  // Then the full-width row classes are no longer rendered or served
  for (const oldValue of ['missions-task-priority', 'missions-task-meta', 'missions-task-description', 'missions-task-check', 'missions-task-main']) {
    assert.equal(SOURCE.includes(oldValue), false, `${oldValue} no longer exists`)
  }
})

test('the search bar keeps the tasks by reference, title or description', () => {
  // Given four tasks: 2, 12, 112 and a done one that carries a due date.
  const tasks = [
    { ...TASK, id: 2, title: 'Restart the accountant' },
    { ...TASK, id: 12, title: 'Prepare the meeting', description: null },
    { ...TASK, id: 112, title: 'Archive the receipts', description: null },
    { ...TASK, id: 3, title: 'Renew the subscription', description: 'Annual due date', done: true },
  ]
  const renderedView = (query) => mountTasks({ loading: false, tasks, errors: [] }, { query })

  // Then a digits query keeps only the exact id, never 112
  assert.deepEqual(rowTexts(renderedView('#12').inner), ['#12Prepare the meeting'])
  assert.deepEqual(rowTexts(renderedView('12').inner), ['#12Prepare the meeting'])
  assert.deepEqual(rowTexts(renderedView('#112').inner), ['#112Archive the receipts'])

  // Then the title and the description answer, without case sensitivity
  assert.deepEqual(rowTexts(renderedView('MEETING').inner), ['#12Prepare the meeting'])
  assert.deepEqual(rowTexts(renderedView('ANNUAL').inner), ['#3Renew the subscription'])
  assert.deepEqual(rowTexts(renderedView('receipts').inner), ['#112Archive the receipts'])

  // Then the field carries its name, its key, its count and the number of results
  const [firstPanel] = renderedView('').inner.children
  const fieldInput = searchField(firstPanel)
  assert.equal(fieldInput.props['aria-label'], 'Tasks search')
  assert.equal(fieldInput.props['aria-describedby'], 'missions-tasks-count')
  assert.equal(fieldInput.props['aria-controls'], 'missions-tasks-outline')
  assert.equal(textOf(findAll(firstPanel, 'span').find((span) => span.props.className === 'missions-wb-kbd')), '⌘K')
  assert.equal(textOf(findAll(renderedView('12').inner, 'span').find((span) => span.props.id === 'missions-tasks-count')), '1 of 4')
  assert.deepEqual(rowTexts(renderedView('zzz').inner), [])
  assert.match(textOf(renderedView('zzz').inner), /No task matches this search\./)
})

test('⌘K focuses the field, the arrows move the highlight and Enter opens the task', () => {
  // Given three tasks, and one render per highlight state: the harness freezes
  // the hooks on mount, so each keystroke starts from the state it reaches.
  const tasks = [
    { ...TASK, id: 1, title: 'First' },
    { ...TASK, id: 2, title: 'Second' },
    { ...TASK, id: 3, title: 'Third' },
  ]
  const advancedFlag = (cursor, key) => {
    const renderedView = mountTasks({ loading: false, tasks, errors: [] }, { cursor })
    const beforeCall = renderedView.setters.length
    listColumn(renderedView.inner).props.onKeyDown({ key, preventDefault() {} })
    return renderedView.setters.slice(beforeCall)
  }

  // Then ↓ from nothing takes the first, then advances row by row
  assert.deepEqual(advancedFlag(null, 'ArrowDown'), [1])
  assert.deepEqual(advancedFlag(1, 'ArrowDown'), [2])
  assert.deepEqual(advancedFlag(2, 'ArrowDown'), [3])

  // Then the last row does not overflow, and ↑ goes back then hits the first
  assert.deepEqual(advancedFlag(3, 'ArrowDown'), [3])
  assert.deepEqual(advancedFlag(3, 'ArrowUp'), [2])
  assert.deepEqual(advancedFlag(2, 'ArrowUp'), [1])
  assert.deepEqual(advancedFlag(1, 'ArrowUp'), [1])

  // Then ↑ from nothing takes the last row
  assert.deepEqual(advancedFlag(null, 'ArrowUp'), [3])

  // Then the keystroke sets the query and highlights its first result
  const typingValue = mountTasks({ loading: false, tasks, errors: [] })
  searchField(typingValue.inner).props.onChange({ target: { value: '#2' } })
  assert.ok(typingValue.setters.includes('#2'), 'the query is set')
  const cursorValue = typingValue.setters[typingValue.setters.length - 1]
  assert.equal(cursorValue, 2, 'the first result is highlighted')

  // Then Enter, without touching the arrows, opens the task from the keystroke
  const highlighted = mountTasks({ loading: false, tasks, errors: [] }, { query: '#2', cursor: cursorValue })
  assert.equal(searchField(highlighted.inner).props['aria-activedescendant'], 'missions-task-row-2')
  listColumn(highlighted.inner).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.ok(highlighted.setters.includes(2), 'the highlighted task is selected')

  // Then an emptied query highlights nothing more
  const clearValue = mountTasks({ loading: false, tasks, errors: [] })
  searchField(clearValue.inner).props.onChange({ target: { value: '   ' } })
  assert.equal(clearValue.setters[clearValue.setters.length - 1], null, 'the highlight falls with the query')

  // Then ⌘K takes the key, and the listener does not survive the view
  const listenerList = new Map()
  const realDocument = globalThis.document
  globalThis.document = {
    addEventListener: (type, callback) => { listenerList.set(type, callback) },
    removeEventListener: (type) => { listenerList.delete(type) },
  }
  try {
    const raccourcis = highlighted.effects.filter((effect) => /toLowerCase\(\) !== 'k'/.test(String(effect.fn)))
    assert.equal(raccourcis.length, 1, 'a single field takes ⌘K')
    const removeValue = raccourcis[0].fn()
    const keyValue = listenerList.get('keydown')
    assert.ok(keyValue, 'the shortcut listens on the document')
    let preventValue = 0
    keyValue({ key: 'k', metaKey: true, preventDefault: () => { preventValue += 1 } })
    assert.equal(preventValue, 1, '⌘K takes the key')
    keyValue({ key: 'K', ctrlKey: true, preventDefault: () => { preventValue += 1 } })
    assert.equal(preventValue, 2, 'Ctrl+K takes the key, whatever the case')
    keyValue({ key: 'k', preventDefault: () => { preventValue += 1 } })
    assert.equal(preventValue, 2, 'the key alone takes nothing')
    removeValue()
    assert.equal(listenerList.has('keydown'), false, 'the shortcut does not survive the view')
  } finally {
    globalThis.document = realDocument
  }
})

test('the drawer shows the chosen task and Escape closes it before emptying the query', () => {
  // Given task 1 open and selected.
  const renderedView = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1 })
  const drawerView = drawerOf(renderedView.inner)

  // Then the drawer carries its reference, its title and the four detail fields
  assert.equal(drawerView.props.className, 'missions-drawer')
  assert.equal(drawerView.props['aria-label'], 'Task details')
  assert.match(textOf(drawerView), /#1Restart the accountant/)
  assert.match(textOf(drawerView), /Invoice #4210,/)
  assert.match(textOf(drawerView), /High/)
  assert.match(textOf(drawerView), /2026-12-10/)
  assert.match(textOf(drawerView), /Open/)

  // When the cross is clicked, the selection is emptied
  findAll(drawerView, 'button').find((button) => button.props.className === 'missions-drawer-close').props.onClick()
  assert.ok(renderedView.setters.includes(null), 'no more selection')

  // Then Escape closes the open drawer without touching the query
  const openedNode = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { query: '20', selectedId: 1 })
  const beforeCall = openedNode.setters.length
  listColumn(openedNode.inner).props.onKeyDown({ key: 'Escape', preventDefault() {} })
  const closeAction = openedNode.setters.slice(beforeCall)
  assert.ok(closeAction.includes(null), 'the selection is emptied')
  assert.equal(closeAction.includes(''), false, 'the query stays set')

  // Then the drawer closed, the same Escape empties the query
  const closedValue = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { query: '20' })
  const beforeClosed = closedValue.setters.length
  listColumn(closedValue.inner).props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.deepEqual(closedValue.setters.slice(beforeClosed), [''])

  // Then Escape received in the drawer closes it too
  drawerOf(openedNode.inner).props.onKeyDown({ key: 'Escape', preventDefault() {} })
  assert.ok(openedNode.setters.includes(null))
})

test('New task opens the drawer on an empty form, Add creates the task', async () => {
  // Given the Tasks tab with no task chosen.
  const renderedView = mountTasks(EMPTY_TASK_VIEW)

  // When New task is clicked, the drawer switches to creation
  buttonOf(renderedView.inner, 'New task').props.onClick()
  assert.ok(renderedView.setters.includes(true), 'the drawer switches to creation')
  assert.ok(renderedView.setters.includes(null), 'no task is selected')

  // Given the creation drawer and its four fields, the task created on the answer
  const formNode = { id: null, title: 'Restart the accountant', description: 'Invoice #4210.', priority: 'high', due: '2026-12-10' }
  const createdItem = { ...TASK, description: 'Invoice #4210.' }
  const writeCall = mountTasks(EMPTY_TASK_VIEW, {
    creating: true,
    form: formNode,
    fetch: async () => ({ ok: true, json: async () => ({ action: 'create', task: createdItem, tasks: [createdItem], errors: [] }) }),
  })
  const drawerView = drawerOf(writeCall.inner)
  assert.equal(drawerView.props.className, 'missions-drawer')
  for (const label of ['Title', 'Priority', 'Due date', 'Description']) {
    assert.ok(findAll(drawerView, 'input').concat(findAll(drawerView, 'select'), findAll(drawerView, 'textarea')).some((node) => node.props['aria-label'] === label), `${label} is in the drawer`)
  }
  assert.ok(buttonOf(drawerView, 'Add'), 'the gesture is Add, not Save')

  // Then the drawer form fits one column, not a bar grid
  assert.match(rule('.missions-tasks-form'), /grid-template-columns: minmax\(0, 1fr\)/)

  // When Add is clicked
  await findAll(drawerView, 'form')[0].props.onSubmit({ preventDefault() {} })
  await nextTurn()

  // Then the route receives the action and the four fields, without a category
  assert.deepEqual(writeCall.recordedCalls, [{
    url: 'missions/api/tasks',
    method: 'POST',
    body: { action: 'create', id: null, title: 'Restart the accountant', description: 'Invoice #4210.', priority: 'high', due: '2026-12-10' },
  }])

  // Then the answer replaces the list, the creation closes on the created task
  assert.ok(writeCall.setters.some((next) => next && Array.isArray(next.tasks) && next.tasks[0].id === 1), 'the answer replaces the list')
  assert.ok(writeCall.setters.includes(1), 'the created task is selected and the badge counts it')
  assert.ok(writeCall.setters.some((next) => next && next.kind === 'status' && /Added/.test(next.text)), 'the creation says so')

  // Then the drawer rendered with that state shows the created task and its reference
  const montre = mountTasks({ loading: false, tasks: [createdItem], errors: [] }, { selectedId: 1 })
  assert.match(textOf(drawerOf(montre.inner)), /#1Restart the accountant/)

  // Then Cancel returns to the empty drawer without writing
  const cancelledFlag = mountTasks(EMPTY_TASK_VIEW, { creating: true, form: formNode })
  buttonOf(drawerOf(cancelledFlag.inner), 'Cancel').props.onClick()
  assert.ok(cancelledFlag.setters.includes(false), 'the creation closes')
  assert.equal(cancelledFlag.recordedCalls.length, 0, 'no write')
})

test('Edit loads the four fields, Save stores them, Cancel returns the detail', async () => {
  // Given task 1 selected, on the detail.
  const renderedView = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1 })

  // When Edit is clicked
  buttonOf(drawerOf(renderedView.inner), 'Edit').props.onClick()

  // Then the form receives the four fields and the drawer switches to edition
  assert.ok(renderedView.setters.some((next) => next && next.id === 1 && next.title === TASK.title && next.description === TASK.description && next.priority === 'high' && next.due === '2026-12-10'), 'the four fields are loaded')
  assert.ok(renderedView.setters.includes(true), 'the drawer switches to edition')

  // Given the filled edition form, Save stores
  const form = { id: 1, title: 'Restart the accountant and the expert', description: 'Receipt sent.', priority: 'urgent', due: '2026-12-12' }
  const modifiedValue = { ...TASK, ...form }
  const savedValue = mountTasks({ loading: false, tasks: [TASK], errors: [] }, {
    selectedId: 1,
    editing: true,
    form,
    fetch: async () => ({ ok: true, json: async () => ({ action: 'update', task: modifiedValue, tasks: [modifiedValue], errors: [] }) }),
  })
  assert.ok(buttonOf(drawerOf(savedValue.inner), 'Save'), 'the gesture is Save, not Add')
  await findAll(drawerOf(savedValue.inner), 'form')[0].props.onSubmit({ preventDefault() {} })
  await nextTurn()

  // Then the route receives the action and the four fields
  assert.deepEqual(savedValue.recordedCalls, [{
    url: 'missions/api/tasks',
    method: 'POST',
    body: { action: 'update', id: 1, title: 'Restart the accountant and the expert', description: 'Receipt sent.', priority: 'urgent', due: '2026-12-12' },
  }])
  assert.ok(savedValue.setters.some((next) => next && Array.isArray(next.tasks) && next.tasks[0].title === 'Restart the accountant and the expert'), 'the answer replaces the list')
  assert.ok(savedValue.setters.includes(false), 'the drawer returns the detail')

  // Then Cancel returns the detail without writing
  const cancelledFlag = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1, editing: true, form })
  buttonOf(drawerOf(cancelledFlag.inner), 'Cancel').props.onClick()
  assert.ok(cancelledFlag.setters.includes(false), 'the edition closes')
  assert.equal(cancelledFlag.recordedCalls.length, 0, 'no write')
})

test('Done moves the done task after the open ones, Delete removes it and empties the drawer', async () => {
  // Given two tasks, one open and one done, the first selected
  const tasks = [
    TASK,
    { ...TASK, id: 2, title: 'Second', description: null, priority: 'normal', due: null, done: true },
  ]

  // When Done is clicked on the open one
  const doneItem = mountTasks({ loading: false, tasks, errors: [] }, {
    selectedId: 1,
    fetch: async () => ({
      ok: true,
      json: async () => ({ action: 'toggle', task: { ...TASK, done: true }, tasks: [tasks[1], { ...TASK, done: true }], errors: [] }),
    }),
  })
  await buttonOf(drawerOf(doneItem.inner), 'Done').props.onClick()
  await nextTurn()

  // Then the route receives the toggle and the rendered list places the done one after
  assert.deepEqual(doneItem.recordedCalls, [{ url: 'missions/api/tasks', method: 'POST', body: { action: 'toggle', id: 1, done: true } }])
  const toggleState = doneItem.setters.find((next) => next && Array.isArray(next.tasks))
  assert.deepEqual(toggleState.tasks.map((task) => [task.id, task.done]), [[2, true], [1, true]])
  assert.ok(doneItem.setters.includes(0), 'the badge no longer counts any open one')

  // When Delete is clicked on the selected task
  const removedItem = mountTasks({ loading: false, tasks: [TASK], errors: [] }, {
    selectedId: 1,
    cursor: 1,
    fetch: async () => ({ ok: true, json: async () => ({ action: 'delete', id: 1, tasks: [], errors: [] }) }),
  })
  await buttonOf(drawerOf(removedItem.inner), 'Delete').props.onClick()
  await nextTurn()

  // Then the route receives the deletion, the list and the drawer empty
  assert.deepEqual(removedItem.recordedCalls, [{ url: 'missions/api/tasks', method: 'POST', body: { action: 'delete', id: 1 } }])
  assert.ok(removedItem.setters.some((next) => next && Array.isArray(next.tasks) && next.tasks.length === 0), 'the task leaves the list')
  assert.ok(removedItem.setters.includes(null), 'no orphan selection')
  assert.match(textOf(mountTasks(EMPTY_TASK_VIEW).inner), /Select a task to see its details and act on it\./)
})

test('New session opens a named and prefilled session, without writing the store', async () => {
  // Given a selected task and a resolved workspace
  const { services, recordedCalls } = namingServices()
  const renderedView = mountTasks(
    { loading: false, tasks: [TASK], errors: [] },
    { selectedId: 1, workspaceId: 'w', workspaceRoot: '/w', services },
  )
  const renderedButton = buttonOf(drawerOf(renderedView.inner), 'New session')
  assert.equal(renderedButton.props.disabled, false)

  // When New session is clicked
  await renderedButton.props.onClick()
  await nextTurn()

  // Then the session is named after the task and its draft describes it
  assert.deepEqual(recordedCalls.renamed, ['Restart the accountant'])
  assert.deepEqual(recordedCalls.opened, ['s-new'])
  const prompt = recordedCalls.prompted[0]
  assert.match(prompt, /^Work on the personal task "Restart the accountant"\./)
  assert.match(prompt, /Invoice #4210,/)
  assert.match(prompt, /Priority: high\./)
  assert.match(prompt, /Due: 2026-12-10\./)
  assert.match(prompt, /State: open\./)
  assert.match(prompt, /neither ticket nor mission/)
  assert.doesNotMatch(prompt, /Current step/)

  // Then nothing is sent and the store is neither read nor written
  assert.equal('sent' in recordedCalls, false)
  assert.deepEqual(renderedView.recordedCalls, [], 'the gesture does not touch the store')
})

test('without a resolved workspace, New session is disarmed and the drawer says why', () => {
  // Given a selected task, with no resolved workspace
  const renderedView = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { selectedId: 1 })
  const drawerView = drawerOf(renderedView.inner)

  // Then the button stays in the drawer, disarmed, and the drawer carries the reason
  const renderedButton = buttonOf(drawerView, 'New session')
  assert.ok(renderedButton, 'the button stays rendered')
  assert.equal(renderedButton.props.disabled, true, 'the gesture is disarmed')
  assert.equal(renderedButton.props.title, 'The workspace is not resolved yet.')
  assert.match(textOf(drawerView), /New session is unavailable until the panel resolves its workspace\./)
})

test('a host refusal shows in the drawer without losing the list', async () => {
  const form = { id: null, title: 'Task', description: '', priority: 'normal', due: '2026-02-30' }
  const refuseAction = (status, message) => mountTasks({ loading: false, tasks: [TASK], errors: [] }, {
    creating: true,
    form,
    fetch: async () => ({ ok: false, status, json: async () => ({ error: message }) }),
  })
  const envoyer = async (renderedView) => {
    await findAll(drawerOf(renderedView.inner), 'form')[0].props.onSubmit({ preventDefault() {} })
    await nextTurn()
  }

  // Given an invalid entry and a 400 refusal at the key
  const renderedView = refuseAction(400, 'due is not a real date: 2026-02-30')

  // When Add is clicked
  await envoyer(renderedView)

  // Then the server message becomes the view error, without emptying the input
  const errorNode = renderedView.setters.find((next) => next && next.kind === 'error')
  assert.deepEqual(errorNode, { kind: 'error', text: 'due is not a real date: 2026-02-30' })
  assert.equal(renderedView.setters.some((next) => next && next.id === null && next.title === ''), false, 'the input stays in the form')

  // Then the error shows in the drawer, the list stays above
  const refusalState = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { creating: true, form, message: errorNode })
  const alertValue = findAll(drawerOf(refusalState.inner), 'p').find((node) => node.props.role === 'alert')
  assert.ok(alertValue, 'the refusal is an alert in the drawer')
  assert.match(textOf(alertValue), /due is not a real date: 2026-02-30/)
  assert.equal(taskRows(refusalState.inner).length, 1, 'the list stays')

  // Given a broken store and a 409 refusal at the key
  const brokenValue = refuseAction(409, 'tasks.yml: unexpected end of the stream')

  // When Add is clicked in turn
  await envoyer(brokenValue)

  // Then the 409 becomes the error, no list is published, a single request
  const brokenError = brokenValue.setters.find((next) => next && next.kind === 'error')
  assert.deepEqual(brokenError, { kind: 'error', text: 'tasks.yml: unexpected end of the stream' })
  assert.equal(brokenValue.setters.some((next) => next && Array.isArray(next.tasks)), false, 'no list is published')
  assert.deepEqual(brokenValue.recordedCalls, [{ url: 'missions/api/tasks', method: 'POST', body: { action: 'create', id: null, title: 'Task', description: '', priority: 'normal', due: '2026-02-30' } }], 'a single request, refused')

  // Then the drawer rendered from that error says so
  const brokenDrawer = mountTasks({ loading: false, tasks: [TASK], errors: [] }, { creating: true, form, message: brokenError })
  assert.match(textOf(drawerOf(brokenDrawer.inner)), /tasks\.yml: unexpected end of the stream/)
})

test('the Tasks tab reads its store on mount, never a tracker, and its badge waits for a proven count', async () => {
  // Given the Tasks tab mounted, its badge without a proven count
  const renderedView = mountTasks(EMPTY_TASK_VIEW)
  const tabNode = tabOf(renderedView.tree, 'tasks')
  const waitingBadge = badgeOf(tabNode)
  assert.equal(waitingBadge.props.className, 'missions-tab-count missions-tab-count-loader')
  assert.equal(waitingBadge.props.title, 'Loading…')

  // When the mount reads its store
  const readingState = renderedView.effects.find((effect) => String(effect.fn).includes('TASKS_URL'))
  assert.ok(readingState, 'the tab reads its store on mount')
  await readingState.fn()
  await nextTurn()

  // Then only the local store is called, never the tracker
  assert.deepEqual(renderedView.recordedCalls.map((recordedCall) => recordedCall.url), ['missions/api/tasks'])

  // Then the badge takes the count the panel publishes
  const countNumber = mountTasks(EMPTY_TASK_VIEW, { count: 2 })
  assert.equal(textOf(badgeOf(tabOf(countNumber.tree, 'tasks'))), '2')
})

test('the tasks badge publishes the open count on mount, never an unproven zero', async () => {
  function fetchWith(payload) {
    return async (url) => {
      const targetNode = String(url)
      if (targetNode === 'missions/api/tasks/count') return { ok: true, json: async () => payload }
      return { ok: true, json: async () => ({ missions: [], errors: [], workspaceId: 'w', workspaceRoot: '/w' }) }
    }
  }
  const realFetch = globalThis.fetch
  try {
    // Given a healthy store of two open tasks
    const recordedCalls = []
    globalThis.fetch = async (url) => {
      recordedCalls.push(String(url))
      return fetchWith({ count: 2, errors: [] })(url)
    }
    const { api, ctx, registered, effects, setters } = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'missions'], memorySession())
    api.apply(ctx)
    registered.main({})
    const mountedView = effects.find((effect) => String(effect.fn).includes('loadTaskCount()'))
    assert.ok(mountedView, 'the tasks count is a dependency of the mount effect')

    // When the mount reads the counter
    await mountedView.fn()
    await nextTurn()

    // Then the local route is called, and the number is published
    assert.equal(recordedCalls.includes('missions/api/tasks/count'), true)
    assert.equal(setters.includes(2), true)

    // Given an unreadable store, the same read carries its errors
    globalThis.fetch = fetchWith({ count: 0, errors: [{ project: 'tasks', message: 'tasks.yml: unexpected end of the stream' }] })
    const brokenValue = load(undefined, [EMPTY_BAR, openView(DASH_MISSIONS), 'missions'], memorySession())
    brokenValue.api.apply(brokenValue.ctx)
    brokenValue.registered.main({})
    const readingState = brokenValue.effects.find((effect) => String(effect.fn).includes('loadTaskCount()'))

    // When the counter reads a broken store
    await readingState.fn()
    await nextTurn()

    // Then no number is published: the badge keeps its wait
    assert.equal(brokenValue.setters.filter((value) => typeof value === 'number').length, 0)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('an absent store says its emptiness, a broken or invalid store says its error', () => {
  // Given an absent store
  const emptyValue = mountTasks(EMPTY_TASK_VIEW)

  // Then the tab says so and invites creating
  assert.match(textOf(emptyValue.inner), /No task yet\./)
  assert.match(textOf(emptyValue.inner), /Create one with New task/)

  // Given an unreadable store
  const brokenValue = mountTasks({
    loading: false,
    tasks: [],
    errors: [{ project: 'tasks', message: 'tasks.yml: unexpected end of the stream' }],
  })

  // Then the tab says so without losing its form
  assert.match(textOf(brokenValue.inner), /No readable task\./)
  assert.match(textOf(brokenValue.inner), /tasks\.yml: unexpected end of the stream/)

  // Given an invalid entry beside a valid task
  const partialValue = mountTasks({
    loading: false,
    tasks: [TASK],
    errors: [{ project: 'tasks', message: 'tasks.yml: task 2: priority must be one of urgent, high, normal, low' }],
  })

  // Then the readable task stays visible, and so does the error
  assert.match(textOf(partialValue.inner), /Restart the accountant/)
  assert.match(textOf(partialValue.inner), /task 2: priority must be one of/)
})