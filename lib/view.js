/**
 * View helpers: filtering, grouping, relative age, filter options.
 *
 * Kept pure so the panel stays a thin rendering layer and the rules are
 * testable without a DOM. `tools/build.mjs` inlines this module into the client
 * bundle.
 */

// Display order of the panel's groups: attention first (active work, review,
// next up, backlog, delivery queue), then closed work last. This is not the
// workflow order; the state filter keeps that one (STATE_FILTER_ORDER below).
const STATE_ORDER = ['in-progress', 'in-review', 'ready', 'to-refine', 'ready-for-prod', 'done']
const STATE_FILTER_ORDER = ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done']
const PRIORITY_ORDER = ['urgent', 'high', 'normal', 'low']

// « Priorité haute » couvre deux niveaux. Le filtre Priorité prend une liste,
// comme le Statut : le widget des stories ouvre la liste sur les deux niveaux.
const HIGH_PRIORITIES = ['urgent', 'high']

/** The filter bar at rest: no text, no dimension. */
export const EMPTY_FILTERS = { type: null, state: null, epic: null, priority: null, project: null, missing: null }

/** Session key of the bar, next to `missions.theme` for the theme. */
export const FILTERS_KEY = 'missions.filters'

/**
 * Session key of the Done bar.
 *
 * Done is a view of its own, not a state of the open list: its bar keeps its
 * own search and filters, so opening Done never rewrites the bar the Missions
 * list left behind.
 */
export const DONE_FILTERS_KEY = 'missions.filters.done'

// What the panel's own selects can produce. Anything else in a saved bar is
// stale: restoring it would select a value the user cannot see in the list.
const FILTER_TYPES = ['bug', 'story']
const FILTER_STATES = [...STATE_FILTER_ORDER, 'unknown']
// The open list's bar offers every state but `done`: closed work has its own
// view, and a saved bar that asks for `done` is reduced to no status filter.
const OPEN_FILTER_STATES = FILTER_STATES.filter((state) => state !== 'done')

function rank(state) {
  const index = STATE_ORDER.indexOf(state)
  return index === -1 ? STATE_ORDER.length : index
}

/** The section a mission falls into: its state when the list knows it, `unknown` otherwise. */
function stateOf(mission) {
  const state = mission?.state
  return STATE_ORDER.includes(state) ? state : 'unknown'
}

export function stateInRange(state, from, to) {
  const start = STATE_FILTER_ORDER.indexOf(from)
  const end = STATE_FILTER_ORDER.indexOf(to)
  const index = STATE_FILTER_ORDER.indexOf(state)
  if (start === -1 || end === -1 || index === -1) {
    return false
  }
  return index >= start && index <= end
}

/** The values a filter selects: none, one, or a list of them. */
function selectedValues(value) {
  if (value === null || value === undefined || value === '') return []
  return Array.isArray(value) ? value : [value]
}

/**
 * Keep the missions matching the free text and every active dimension.
 *
 * Each filter is `null` (or absent) when the dimension is off; an active filter
 * takes one value or a list of them, and a list matches any of its values (OR
 * within the dimension). Dimensions combine with AND, and with the search: the
 * dashboard's widgets open a dimension on several values at once. The search
 * covers the project name as well as its id: both are shown to the user, and
 * `'unknown'` stands for every state outside the workflow.
 *
 * Closed work is a view of its own (`allowDone`): the open list drops `done`
 * whatever the state filter says, and only the Done view passes `allowDone` to
 * keep the closed rows it was handed.
 */
export function filterMissions(
  missions = [],
  { query = '', type = null, state = null, epic = null, priority = null, project = null, missing = null, allowDone = false } = {},
) {
  const needle = String(query ?? '').trim().toLowerCase()
  const types = selectedValues(type)
  const states = selectedValues(state)
  const epics = selectedValues(epic)
  const priorities = selectedValues(priority)
  const projects = selectedValues(project)
  return missions.filter((mission) => {
    if (types.length > 0 && !types.includes(mission.type)) return false
    // Closed work is history: it stays out of the open list, and a state filter
    // is not a door around that rule any more — the Done view is.
    if (!allowDone && mission.state === 'done') return false
    if (states.length > 0) {
      const known = STATE_ORDER.includes(mission.state)
      if (!states.includes(mission.state) && !(states.includes('unknown') && !known)) return false
    }
    if (epics.length > 0 && !epics.includes(mission.epic)) return false
    if (priorities.length > 0 && !priorities.includes(mission.priority)) return false
    if (projects.length > 0) {
      const matches = projects.includes(mission.project)
        || (projects.includes(NO_PROJECT) && !mission.project)
      if (!matches) return false
    }
    if (missing === 'any') {
      const fields = ['points', 'priority', 'epic', 'type']
      if (!fields.some((field) => mission[field] === null || mission[field] === undefined)) return false
    }
    if (!needle) return true
    return [mission.title, mission.key, mission.project, mission.projectName, mission.epic]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(needle))
  })
}

/** Values present in the list, once, without the empty ones. */
function distinct(values) {
  return [...new Set(values.filter((value) => value !== null && value !== undefined && value !== ''))]
}

/** Epic labels present in the list, alphabetically. */
export function epicOptions(missions = []) {
  return distinct(missions.map((mission) => mission.epic)).sort((a, b) => String(a).localeCompare(String(b)))
}

/** Priorities present in the list, in workflow order (unknown values last). */
export function priorityOptions(missions = []) {
  const present = new Set(distinct(missions.map((mission) => mission.priority)))
  const known = PRIORITY_ORDER.filter((priority) => present.has(priority))
  const unknown = [...present]
    .filter((priority) => !PRIORITY_ORDER.includes(priority))
    .sort((a, b) => String(a).localeCompare(String(b)))
  return [...known, ...unknown]
}

/**
 * The filter state a mission's raw state falls in: the workflow's own, else
 * `unknown`. Every count keyed by a filter state uses this, so a mission the
 * band shows is a mission the band counts.
 */
export function stateFilterValue(state) {
  return STATE_ORDER.includes(state) ? state : 'unknown'
}

/**
 * States present in the list, in workflow order; unknown states last.
 *
 * `done` is only offered when the caller asks for it (`allowDone`): the open
 * list keeps it out of its Status filter, and the Done view fixes the value
 * itself instead of deriving it from the rows.
 */
export function stateOptions(missions = [], { allowDone = false } = {}) {
  const present = new Set(missions.map((mission) => stateFilterValue(mission.state)))
  return [
    ...STATE_FILTER_ORDER.filter((state) => present.has(state) && (allowDone || state !== 'done')),
    ...(present.has('unknown') ? ['unknown'] : []),
  ]
}

/** The filter value that keeps the rows no repository works, next to the repos. */
export const NO_PROJECT = '__none__'

/** Repositories present in the list, once per id, sorted by display name. */
export function projectOptions(missions = []) {
  const projects = new Map()
  let withoutProject = false
  for (const mission of missions) {
    if (!mission.project) {
      withoutProject = true
      continue
    }
    if (!projects.has(mission.project)) {
      projects.set(mission.project, mission.projectName ?? mission.project)
    }
  }
  const options = [...projects.entries()].map(([id, name]) => ({ id, name }))
  if (withoutProject) options.push({ id: NO_PROJECT, name: 'No repository' })
  return options.sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

/** True when at least one filter (type included) is active. */
export function hasActiveFilters(filters = {}) {
  return Object.values(filters).some((value) => {
    if (Array.isArray(value)) return value.length > 0
    return value !== null && value !== undefined && value !== ''
  })
}

/** Every non-blank string of a value, list or single, trimmed, once, in input order. */
function keptTexts(value) {
  const list = (Array.isArray(value) ? value : [value])
    .filter((entry) => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  const kept = [...new Set(list)]
  return kept.length > 0 ? kept : null
}

/** A non-blank string, trimmed, or null. */
function keptText(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text === '' ? null : text
}

/**
 * Several values kept only when the panel can select them, in the panel's order.
 *
 * Type, state, epic, priority and project take a list: a widget opens the list
 * on all the values it showed. A single value read from an older session is
 * accepted, so a bar saved before the list existed comes back intact.
 */
function keptChoices(value, allowed) {
  const list = Array.isArray(value) ? value : [value]
  const kept = allowed.filter((choice) => list.includes(choice))
  return kept.length > 0 ? kept : null
}

/**
 * One flat snapshot of the bar: what the session keeps between two mounts.
 *
 * Values the panel cannot select are dropped rather than trusted: a type or a
 * state the session no longer offers must not come back. Type, state, epic,
 * priority and project keep their lists — a single value read from an older
 * session becomes a one-item list, so a bar saved before the list existed
 * comes back intact. Epic and project stay free text: a stale one filters to
 * nothing, like a manual selection would. The open bar refuses `done` unless
 * `allowDone` says this is the Done bar.
 */
export function filterSnapshot({ query = '', filters = {} } = {}, { allowDone = false } = {}) {
  const source = filters ?? {}
  return {
    query: typeof query === 'string' ? query : '',
    type: keptChoices(source.type, FILTER_TYPES),
    state: keptChoices(source.state, allowDone ? FILTER_STATES : OPEN_FILTER_STATES),
    epic: keptTexts(source.epic),
    priority: keptTexts(source.priority),
    project: keptTexts(source.project),
    missing: source.missing === 'any' ? 'any' : null,
  }
}

/**
 * Split a flat snapshot back into the two states the panel keeps.
 *
 * The values pass through `filterSnapshot` again, so a snapshot read from an
 * older session is validated the same way as the one the panel just wrote.
 */
export function filterBarState(snapshot = {}, { allowDone = false } = {}) {
  const flat = filterSnapshot({ query: snapshot?.query, filters: snapshot }, { allowDone })
  const { query, type, state, epic, priority, project, missing } = flat
  return { query, filters: { type, state, epic, priority, project, missing } }
}

/** Read a stored snapshot back; anything unusable is the empty bar. */
export function parseFilterSnapshot(raw, { allowDone = false } = {}) {
  const empty = filterSnapshot({}, { allowDone })
  if (typeof raw !== 'string' || raw.trim() === '') return empty
  let stored
  try {
    stored = JSON.parse(raw)
  } catch {
    return empty
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return empty
  return filterSnapshot({ query: stored.query, filters: stored }, { allowDone })
}

/**
 * The bar the session saved, or the empty bar.
 *
 * Storage is optional: a missing key, a storage that throws, or a payload the
 * panel cannot use all restore the default instead of failing the render.
 */
export function readFilterSnapshot(storage, key = FILTERS_KEY, { allowDone = false } = {}) {
  try {
    return parseFilterSnapshot(storage?.getItem?.(key) ?? null, { allowDone })
  } catch {
    return filterSnapshot({}, { allowDone })
  }
}

/** True when the bar holds nothing: no search text, no filter. */
function isEmptySnapshot(snapshot = {}) {
  const { query = '', type = null, state = null, epic = null, priority = null, project = null, missing = null } = snapshot
  return String(query).trim() === '' && !hasActiveFilters({ type, state, epic, priority, project, missing })
}

/**
 * Save the bar for the session, or drop its key once nothing is left.
 *
 * Writing only when something is set keeps a cleared bar from coming back on
 * the next mount.
 */
export function writeFilterSnapshot(storage, bar = {}, key = FILTERS_KEY, { allowDone = false } = {}) {
  if (!storage) return
  const snapshot = filterSnapshot(bar, { allowDone })
  try {
    if (isEmptySnapshot(snapshot)) storage.removeItem?.(key)
    else storage.setItem?.(key, JSON.stringify(snapshot))
  } catch { /* storage is optional */ }
}

/** Session key of the open tab, next to `missions.filters`. */
export const TAB_KEY = 'missions.tab'

/**
 * The tab the session left open, or the panel's resting tab.
 *
 * `tabs` is what the caller actually renders, so a stored tab that no longer
 * exists falls back instead of selecting a view nobody can reach. The resting
 * tab is the first one: the dashboard, which answers "what waits on me".
 */
export function readTab(storage, tabs = []) {
  const resting = tabs[0] ?? null
  try {
    const stored = storage?.getItem?.(TAB_KEY)
    return tabs.includes(stored) ? stored : resting
  } catch {
    return resting
  }
}

/**
 * Save the open tab for the session, or drop its key on the resting tab.
 *
 * Nothing outlives the app: the storage is session storage, and an untouched
 * session leaves no key behind for the next mount to read.
 */
export function writeTab(storage, tab, tabs = []) {
  if (!storage) return
  try {
    if (tab !== tabs[0] && tabs.includes(tab)) storage.setItem?.(TAB_KEY, tab)
    else storage.removeItem?.(TAB_KEY)
  } catch { /* storage is optional */ }
}

/**
 * The view the session left open: the tab, and the Settings section standing
 * in for Settings under the same `missions.tab` key.
 *
 * `usage` and `workflows` were tabs of their own before Settings gathered
 * them: a session stored on one of those names reopens that section instead of
 * falling back to the dashboard. Any other unknown value falls back like
 * `readTab` does. No second key: the section is the stored value while
 * Settings is open.
 */
export function readStoredView(storage, tabs = [], sections = []) {
  const resting = tabs[0] ?? null
  const restingSection = sections[0] ?? null
  try {
    const stored = storage?.getItem?.(TAB_KEY)
    if (sections.includes(stored)) return { tab: 'settings', settingsView: stored }
    return { tab: tabs.includes(stored) ? stored : resting, settingsView: restingSection }
  } catch {
    return { tab: resting, settingsView: restingSection }
  }
}

/** What `missions.tab` holds for a view: the section while Settings is open. */
export function storedView(tab, settingsView, sections = []) {
  if (tab === 'settings') return sections.includes(settingsView) ? settingsView : sections[0] ?? null
  return tab
}

/**
 * Save the open view, one key: the Settings section stands in for the tab.
 * The resting tab still drops the key, as `writeTab` does.
 */
export function writeStoredView(storage, view = {}, tabs = [], sections = []) {
  if (!storage) return
  writeTab(storage, storedView(view.tab, view.settingsView, sections), [...tabs, ...sections])
}

/** Session key of the step the Workflows tab has open, next to `missions.tab`. */
export const STEP_KEY = 'missions.workflow-step'

/**
 * The step the session left open, or the first step of the method.
 *
 * Same contract as the tab: a stored step that the caller no longer renders
 * falls back to the first one instead of opening a view nobody can reach.
 */
export function readStep(storage, steps = []) {
  const resting = steps[0] ?? null
  try {
    const stored = storage?.getItem?.(STEP_KEY)
    return steps.includes(stored) ? stored : resting
  } catch {
    return resting
  }
}

/** Save the open step for the session, or drop its key on the first step. */
export function writeStep(storage, step, steps = []) {
  if (!storage) return
  try {
    if (step !== steps[0] && steps.includes(step)) storage.setItem?.(STEP_KEY, step)
    else storage.removeItem?.(STEP_KEY)
  } catch { /* storage is optional */ }
}

/** Session key of the playbook page the Settings section has open. */
export const PLAYBOOK_PAGE_KEY = 'missions.playbook-page'

/**
 * The playbook page the session left open, or the first page of the list.
 *
 * Every step of the parcours has a page, the workspace one has too: the stored
 * value is a page id, and a page the list no longer carries falls back to the
 * first one. The panel opens on something editable, never on an empty editor.
 */
export function readPlaybookPage(storage, pages = []) {
  const resting = pages[0] ?? null
  try {
    const stored = storage?.getItem?.(PLAYBOOK_PAGE_KEY)
    return pages.includes(stored) ? stored : resting
  } catch {
    return resting
  }
}

/** Save the open playbook page for the session, or drop its key on the first page. */
export function writePlaybookPage(storage, page, pages = []) {
  if (!storage) return
  try {
    if (page !== pages[0] && pages.includes(page)) storage.setItem?.(PLAYBOOK_PAGE_KEY, page)
    else storage.removeItem?.(PLAYBOOK_PAGE_KEY)
  } catch { /* storage is optional */ }
}

// A mission with no known priority comes after the ones that have one; a
// mission with no usable points comes after every mission that carries some.
function priorityRank(mission) {
  const index = PRIORITY_ORDER.indexOf(mission.priority)
  return index === -1 ? PRIORITY_ORDER.length : index
}

function pointsRank(mission) {
  if (mission.points === null || mission.points === undefined || mission.points === '') return Infinity
  const value = Number(mission.points)
  return Number.isFinite(value) ? value : Infinity
}

// A blocked reason is free text: the mission keys it cites are the only edges
// the list knows, and only the keys of the visible blocked missions count.
const BLOCKER_KEY_PATTERN = /\b[A-Z][A-Z0-9]*-\d+\b/gi
const FOUND_REASON = 'found'

function compareMissions(a, b) {
  return priorityRank(a) - priorityRank(b) || pointsRank(a) - pointsRank(b) || String(a.key).localeCompare(String(b.key))
}

function normalizedKey(key) {
  return String(key ?? '').toUpperCase()
}

/**
 * Whether a mission waits on its block. Closed work is history, not a queue:
 * a mission marked `blocked` but `done` no longer waits and no longer blocks.
 */
export function isWaitingOnBlock(mission) {
  return mission?.blocked === true && mission?.state !== 'done'
}

/**
 * The keys a blocked mission waits on, from the reason the block recorded.
 *
 * The reason is written verbatim by the form, so its prose is never parsed:
 * only mission keys are read, uppercased, kept when they name another visible
 * blocked mission, and never the mission's own key. A reason that was not read
 * (`empty`, `unavailable`, absent) or cites nothing known creates no edge.
 * `knownKeys` is the keys of the visible blocked missions.
 */
export function blockerKeys(mission, knownKeys = []) {
  if (mission?.blockedReason?.state !== FOUND_REASON) {
    return []
  }
  const known = new Set([...knownKeys].map(normalizedKey))
  const own = normalizedKey(mission.key)
  const cited = String(mission.blockedReason.body ?? '').match(BLOCKER_KEY_PATTERN) ?? []
  return [...new Set(cited.map(normalizedKey))].filter((key) => key !== own && known.has(key))
}

/**
 * Order the blocked stage so that a mission waits for the one it names.
 *
 * A stable Kahn walk: each turn takes the first mission whose blockers are all
 * placed. A cycle has no ready mission, so the walk takes the first remaining
 * mission and keeps the base order through the cycle. Every mission is placed
 * once, in the base order when no edge constrains it.
 */
function orderBlocked(waiting) {
  const knownKeys = waiting.map((mission) => mission.key)
  const blockers = new Map(waiting.map((mission) => [mission, blockerKeys(mission, knownKeys)]))
  const placed = new Set()
  const remaining = [...waiting]
  const ordered = []
  while (remaining.length > 0) {
    const ready = remaining.findIndex((mission) => blockers.get(mission).every((key) => placed.has(key)))
    const index = ready === -1 ? 0 : ready
    const [mission] = remaining.splice(index, 1)
    placed.add(normalizedKey(mission.key))
    ordered.push(mission)
  }
  return ordered
}

/**
 * Sort a copy: workable missions first, then blocked ones.
 *
 * The order inside each stage is the list's contract: priority (high -> low),
 * then story points (low -> high), then key. A blocked mission whose reason
 * names another visible blocked mission waits for it, transitively; a cycle
 * keeps the base order. Missions without a known priority or usable points
 * close their stage instead of opening it.
 *
 * The order is not a session setting: every reader sees the same work first,
 * whether the panel was asked to or not.
 */
export function sortMissions(missions = []) {
  const base = [...missions].sort(compareMissions)
  const waiting = base.filter(isWaitingOnBlock)
  const workable = base.filter((mission) => !isWaitingOnBlock(mission))
  return [...workable, ...orderBlocked(waiting)]
}

/**
 * Move the pinned items first, keeping every relative order.
 *
 * The partition is stable on both sides: two pins keep the order the sort gave
 * them, and the rest closes up behind them. The input is never mutated — the
 * function is used inside a render, and `sortMissions` already returns copies.
 */
export function pinnedFirst(items = [], isPinned = (item) => item?.pinned === true) {
  const pinned = []
  const rest = []
  for (const item of Array.isArray(items) ? items : []) {
    if (isPinned(item)) pinned.push(item)
    else rest.push(item)
  }
  return [...pinned, ...rest]
}

/**
 * Move each mission after the dependencies that hold it.
 *
 * The walk is the blocked stage's own, over structured `blockers` instead of a
 * reason: a stable Kahn pass takes the first mission whose visible blockers are
 * all placed. A blocker outside the list constrains nothing (it is filtered
 * out, or lives in another project), a mission never waits on itself, and a
 * cycle keeps the base order of its members. The input is never mutated.
 */
export function respectBlockers(items = [], {
  keyOf = (item) => item?.key,
  blockersOf = (item) => item?.blockers,
} = {}) {
  const list = Array.isArray(items) ? items : []
  const byKey = new Map(list.map((item) => [normalizedKey(keyOf(item)), item]))
  const edges = new Map(list.map((item) => {
    const own = normalizedKey(keyOf(item))
    const keys = (blockersOf(item) ?? [])
      .map((blocker) => normalizedKey(blocker.key))
      .filter((key) => key !== own && byKey.has(key))
    return [own, keys]
  }))
  const placed = new Set()
  const remaining = [...list]
  const ordered = []
  while (remaining.length > 0) {
    const ready = remaining.findIndex((item) => edges.get(normalizedKey(keyOf(item))).every((key) => placed.has(key)))
    const index = ready === -1 ? 0 : ready
    const [item] = remaining.splice(index, 1)
    placed.add(normalizedKey(keyOf(item)))
    ordered.push(item)
  }
  return ordered
}

/**
 * Group missions by state, in display order (STATE_ORDER); unknown states come last.
 *
 * A section whose mission waits on a visible mission of an earlier or later
 * section moves behind that section, as far as the order allows: the same
 * stable Kahn pass, over the edges between states, keeps every other section
 * where it was. A section is only moved whole; a within-section wait is the
 * row order's business (`respectBlockers`).
 */
export function groupByState(missions = []) {
  const groups = new Map()
  for (const mission of missions) {
    const state = stateOf(mission)
    if (!groups.has(state)) groups.set(state, [])
    groups.get(state).push(mission)
  }
  const entries = [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b))
  const visibleState = new Map(missions.map((mission) => [normalizedKey(mission.key), stateOf(mission)]))
  const after = new Map(entries.map(([state]) => [state, new Set()]))
  for (const mission of missions) {
    const state = stateOf(mission)
    for (const blocker of mission.blockers ?? []) {
      // A blocker outside the list constrains nothing: neither its own order
      // nor its section is there to move. The section read is the visible
      // mission's, so the edge always names two sections that are rendered.
      const blockerState = visibleState.get(normalizedKey(blocker.key))
      if (blockerState !== undefined && blockerState !== state) {
        after.get(state).add(blockerState)
      }
    }
  }
  const placed = new Set()
  const remaining = [...entries]
  const ordered = []
  while (remaining.length > 0) {
    const ready = remaining.findIndex(([state]) => [...after.get(state)].every((blockerState) => placed.has(blockerState)))
    const index = ready === -1 ? 0 : ready
    const [entry] = remaining.splice(index, 1)
    placed.add(entry[0])
    ordered.push(entry)
  }
  return ordered.map(([state, list]) => ({ state, missions: list }))
}

// The dashboard's queue: every state that waits on the user, most urgent first.
// `in-progress` is excluded — work already started is not waiting, it is running.
// `ready-for-prod` is excluded too: it waits on a release, not on a decision.
const QUEUE_ORDER = ['in-review', 'ready', 'to-refine']

// What the row asks for, by state. Unknown states fall back to a neutral verb.
const ACTION_VERB = {
  'in-review': 'Review',
  'ready-for-prod': 'Ship',
  ready: 'Start',
  'to-refine': 'Refine',
  'in-progress': 'Continue',
}

/** A mission is quiet once it has not moved for a week. */
export const QUIET_AFTER_DAYS = 7

/** Days since the last update, or null when the date cannot be read. */
export function ageDays(updatedAt, now = Date.now()) {
  if (updatedAt === null || updatedAt === undefined || updatedAt === '') return null
  const time = new Date(updatedAt).getTime()
  if (!Number.isFinite(time)) return null
  return Math.max(0, (now - time) / 86400000)
}

/**
 * The age a dashboard row shows: relative, and flagged once it is quiet.
 *
 * `relativeAge` switches to an absolute date past a week, which is right for the
 * mission list but wrong here: the dashboard's whole point is to show how long a
 * mission has waited. So the days stay days, and `quiet` carries the signal.
 */
export function missionAge(updatedAt, now = Date.now()) {
  const days = ageDays(updatedAt, now)
  if (days === null) return { label: '', days: null, quiet: false }
  if (days < 1 / 24) return { label: `${Math.max(1, Math.round(days * 1440))} min`, days, quiet: false }
  if (days < 1) return { label: `${Math.round(days * 24)} h`, days, quiet: false }
  return { label: `${Math.round(days)} d`, days, quiet: days >= QUIET_AFTER_DAYS }
}

/** The verb a row offers for its state ("Review", "Ship", …). */
export function actionVerb(state) {
  return ACTION_VERB[state] ?? 'Open'
}

/** Oldest update first; a missing or unreadable date goes last, ties on the key. */
function oldestFirst(a, b) {
  const left = new Date(a?.updatedAt ?? '').getTime()
  const right = new Date(b?.updatedAt ?? '').getTime()
  const gap = (Number.isFinite(left) ? left : Infinity) - (Number.isFinite(right) ? right : Infinity)
  return gap || String(a?.key ?? '').localeCompare(String(b?.key ?? ''))
}

function queueRank(state) {
  const index = QUEUE_ORDER.indexOf(state)
  return index === -1 ? QUEUE_ORDER.length : index
}

/**
 * The states the queue never shows: one is already running, one waits for a
 * release, and one is closed. A blocklist rather than an allowlist, because a
 * mission whose state is unknown must stay in the queue unless it is blocked
 * (see below).
 */
const OFF_THE_QUEUE = ['in-progress', 'ready-for-prod', 'done']

/**
 * The states a digest widget never shows: one waits for a release, the other is
 * closed. Both have already left the review the widget is about, so counting
 * them would promise work the bound forbids. A blocklist, like the queue's, so
 * a mission whose state is unknown stays in unless it is blocked: nobody has
 * decided about it yet.
 */
const PAST_REVIEW = ['ready-for-prod', 'done']

/**
 * The dashboard's queue: what waits on the user, most urgent state first, then
 * the mission that has waited longest. A mission that is not waiting on a
 * decision — started, ready to ship — never appears here, and neither does a
 * blocked one: it waits on another mission, not on the user.
 *
 * A mission whose state is unknown — an unmapped tracker status, or conflicting
 * state labels — stays in the queue, ranked last: it is the one that needs an
 * arbitration. Dropping it would leave the section's count disagreeing with the
 * rows it shows, and hide exactly the mission nobody has decided about. Blocked
 * or not, it follows the block rule first: a blocked one waits on another
 * mission, not on the user, whatever its state says.
 */
export function needsYou(missions = []) {
  return missions
    .filter((mission) => !OFF_THE_QUEUE.includes(mission?.state) && !isWaitingOnBlock(mission))
    .sort((a, b) => queueRank(a.state) - queueRank(b.state) || oldestFirst(a, b))
}

/**
 * The missions already running, the one that has waited longest first. A
 * blocked mission is not running under its own steam: it stays out.
 */
export function inFlight(missions = []) {
  return missions
    .filter((mission) => mission?.state === 'in-progress' && !isWaitingOnBlock(mission))
    .sort(oldestFirst)
}

/**
 * Bugs assigned to you: not past review yet, the one that has waited longest
 * first. A blocked bug waits on another mission: it stays out, however old.
 */
export function assignedBugs(missions = []) {
  return missions
    .filter((mission) => mission?.type === 'bug' && !PAST_REVIEW.includes(mission?.state) && !isWaitingOnBlock(mission))
    .sort(oldestFirst)
}

/**
 * Stories of high priority — urgent or high — not past review yet, oldest
 * first. A blocked story waits on another mission: it stays out, however old.
 */
export function highPriorityStories(missions = []) {
  return missions
    .filter((mission) => mission?.type === 'story' && !PAST_REVIEW.includes(mission?.state) && HIGH_PRIORITIES.includes(mission?.priority) && !isWaitingOnBlock(mission))
    .sort(oldestFirst)
}

/**
 * The sizes an estimation may take, and the only ones the host writes.
 *
 * A story point is a relative size, so the scale is the workspace's, not the
 * tracker's: GitHub stores it in the organization's `Story point` field, Jira in
 * the project's `story_points_field`. The list is also the refusal — a value outside it never
 * reaches a tracker, and `0` is absent because the way to remove an estimation
 * is the tracker's, not this route's. It lives next to the words the panel
 * gives a size because `tools/build.mjs` inlines this module and not
 * `lib/mission.js`, which re-exports it.
 */
export const POINTS_SCALE = [0.5, 1, 2, 3, 5, 8, 13]

/** Story points carried by a set of missions; missions without points are skipped. */
export function pointsTotal(missions = []) {
  let total = 0
  let counted = 0
  for (const mission of missions) {
    const value = Number(mission?.points)
    const missing = mission?.points === null || mission?.points === undefined || mission?.points === ''
    if (missing || !Number.isFinite(value)) continue
    total += value
    counted += 1
  }
  return { total, counted }
}

/**
 * The points a mission carries, in words: `5 pts`, `1 pt`, `0.5 pt`, nothing
 * at all when the tracker gave no number. A mission without a number says
 * nothing: a row that said `0 pt` would invent a count it does not carry, and
 * a plural starts above one.
 */
export function pointsText(points) {
  const value = Number(points)
  const counted = points !== null && points !== undefined && points !== '' && Number.isFinite(value)
  return counted ? `${value} pt${value > 1 ? 's' : ''}` : ''
}

/**
 * The five lenses the dashboard queue offers, in display order. The first is
 * the resting one: the mission that waits on the user, most urgent first.
 */
export const DASHBOARD_SEGMENTS = Object.freeze([
  { id: 'needs', label: 'Needs you' },
  { id: 'flight', label: 'In flight' },
  { id: 'bugs', label: 'Bugs' },
  { id: 'priority', label: 'High-priority' },
  { id: 'open', label: 'All open' },
])

// One lens per segment, each the helper the panel already trusts: the queue,
// the running work, the bugs, the high-priority stories, then every open
// mission in the list's own order. `open` is the only one written here.
const DASHBOARD_LENSES = {
  needs: needsYou,
  flight: inFlight,
  bugs: assignedBugs,
  priority: highPriorityStories,
  open: (missions) => sortMissions(missions.filter((mission) => mission?.state !== 'done')),
}

/**
 * The queue's segments, each with the missions its lens names and its count.
 *
 * The input is never mutated: every lens returns copies, and `open` filters
 * before it sorts.
 */
export function dashboardSegments(missions = []) {
  const list = Array.isArray(missions) ? missions : []
  return DASHBOARD_SEGMENTS.map((segment) => ({
    ...segment,
    missions: (DASHBOARD_LENSES[segment.id] ?? (() => []))(list),
  }))
}

/** The epics the queue can filter on, sorted, without the empty ones. */
export function dashboardEpics(missions = []) {
  const names = new Set()
  for (const mission of Array.isArray(missions) ? missions : []) {
    const epic = typeof mission?.epic === 'string' ? mission.epic.trim() : ''
    if (epic) names.add(epic)
  }
  return [...names].sort((left, right) => left.localeCompare(right))
}

/**
 * The worktrees a cleanup may remove: readable, on a branch, clean, and with
 * nothing left ahead of the upstream they track — the local reading of
 * "merged". A worktree with no upstream is left out: nothing proves it.
 *
 * The branches are never deleted, and the host re-reads each checkout before
 * removing it; this list only says what the panel proposes.
 */
export function cleanableWorktrees(repositories = []) {
  return (Array.isArray(repositories) ? repositories : []).filter((repository) => {
    const row = repository ?? {}
    if (row.kind !== 'worktree' || row.error || row.detached || !row.branch) return false
    const dirty = Number(row.dirty ?? 0)
    const ahead = Number(row.ahead ?? 0)
    return Boolean(row.upstream) && Number.isFinite(dirty) && dirty === 0 && Number.isFinite(ahead) && ahead === 0
  })
}

/** The line under a section's title, and the card counts, in one pass. */
export function dashboardScope(missions = []) {
  const projects = new Set()
  let open = 0
  for (const mission of missions) {
    if (mission?.state === 'done') continue
    open += 1
    const name = mission?.projectName || mission?.project
    if (name) projects.add(name)
  }
  return {
    needYou: needsYou(missions).length,
    open,
    projects: projects.size,
  }
}

/** A checkout older than this many days is cold: nobody has touched it. */
export const COLD_CHECKOUT_DAYS = 30

/**
 * The branch/base pairs a mission declares, first pair first.
 *
 * A mission split into several PRs carries the complete list; a mission
 * declared with the legacy `branch`/`base` pair has one pair, and a partial
 * declaration has none. Every reader below goes through this list, so a split
 * mission is never handled as only its first branch.
 */
export function missionPairs(mission = {}) {
  const listed = Array.isArray(mission.branches) ? mission.branches : []
  const pairs = listed
    .filter((pair) => pair && typeof pair.branch === 'string' && pair.branch.trim() !== '')
    .map((pair) => ({ branch: pair.branch.trim(), base: pair.base ?? null }))
  if (pairs.length > 0) return pairs
  if (mission.branch) return [{ branch: mission.branch, base: mission.base ?? null }]
  return []
}

/**
 * The branches of open missions that still have work to send.
 *
 * The scan is the truth about a checkout: a mission branch the root does not
 * carry is not a row, because the panel shows what it can open. A branch held
 * by two checkouts — a clone and a worktree — is one row, and the worktree
 * wins: that is where the work happens. A branch with an upstream and nothing
 * to send is not a row either. A split mission has one row per declared pair.
 */
export function branchesToPush(missions = [], repositories = []) {
  const checkouts = new Map()
  for (const repository of repositories) {
    if (!repository?.branch) continue
    const held = checkouts.get(repository.branch)
    if (!held || (held.kind !== 'worktree' && repository.kind === 'worktree')) {
      checkouts.set(repository.branch, repository)
    }
  }

  const rows = []
  const seen = new Set()
  for (const mission of missions) {
    if (mission?.state === 'done') continue
    for (const pair of missionPairs(mission)) {
      const branch = pair.branch
      if (seen.has(branch)) continue
      const repository = checkouts.get(branch)
      if (!repository) continue
      seen.add(branch)
      const ahead = Number(repository.ahead ?? 0)
      const neverPushed = !repository.upstream
      if (!neverPushed && !(ahead > 0)) continue
      rows.push({
        key: mission.key,
        mission,
        repository,
        branch,
        ahead,
        neverPushed,
        reason: neverPushed ? 'never-pushed' : 'ahead',
        label: neverPushed ? 'never pushed' : `+${ahead} commit${ahead === 1 ? '' : 's'}`,
      })
    }
  }
  return rows.sort((a, b) => (
    String(a.repository.name).localeCompare(String(b.repository.name)) || String(a.branch).localeCompare(String(b.branch))
  ))
}

/** The gravity of a checkout's problem: an unreadable entry wins over lateness. */
const CHECKOUT_GRAVITY = { error: 0, behind: 1, dirty: 2 }

/** What a row says about its checkout: one reason, the gravest. */
const CHECKOUT_LABELS = {
  error: () => 'unreadable',
  behind: (repository) => `${repository.behind} behind`,
  dirty: (repository) => `${repository.dirty} dirty`,
}

/**
 * The checkouts that need a gesture: unreadable, behind its upstream, or dirty.
 *
 * One reason per row — the gravest — so a checkout appears once, with the
 * gesture it asks for. A clean checkout has no row: the dashboard is a digest,
 * not the list.
 */
export function checkoutsToFix(repositories = []) {
  const rows = []
  for (const repository of repositories) {
    if (!repository) continue
    let reason = null
    if (repository.error) reason = 'error'
    else if (Number(repository.behind) > 0) reason = 'behind'
    else if (Number(repository.dirty) > 0) reason = 'dirty'
    if (!reason) continue
    rows.push({ repository, reason, label: CHECKOUT_LABELS[reason](repository) })
  }
  return rows.sort((a, b) => (
    CHECKOUT_GRAVITY[a.reason] - CHECKOUT_GRAVITY[b.reason]
    || String(a.repository.name).localeCompare(String(b.repository.name))
  ))
}

/** The scope line of the Repositories section, and what its cards hold. */
export function repositoryScope(summary = {}) {
  const repositories = Array.isArray(summary?.repositories) ? summary.repositories : []
  const count = Number.isInteger(summary?.count) ? summary.count : repositories.length
  const toFix = checkoutsToFix(repositories).length
  return {
    count,
    toFix,
    label: `${count} ${count === 1 ? 'repository' : 'repositories'} · ${toFix} to fix`,
  }
}

/**
 * Why a mission cannot start a session, or null when it can.
 *
 * A session is execution: the mission must carry exactly one state label, and
 * it needs the branch to work on and the base branch to open its pull request
 * against. Branch and base are declared in `missions/<folder>/mission.yml` and
 * never derived, so an undeclared one blocks the session instead of being
 * guessed. A state conflict blocks it too: the workflow does not advance on a
 * mission whose state is unknown.
 */
export function executionBlocker(mission = {}) {
  if (mission.state === 'done') return 'mission is done: a closed mission plays no session'
  if (Array.isArray(mission.stateConflict) && mission.stateConflict.length > 0) {
    return `state labels conflict (${mission.stateConflict.join(', ')}), keep one`
  }
  // A session needs a checkout: the declared repository is what the worktree
  // and the prompt come from. Without one, the drawer asks before it starts.
  if (!mission.project) return 'repository is not declared, choose it below or in the mission folder'
  if (!mission.branch) return 'branch is not declared, set it below or in the mission folder'
  if (!mission.base) return 'base branch is not declared, set it below or in the mission folder'
  return null
}

/**
 * Why a mission cannot start a free session, or null when it can.
 *
 * A free session plays no step: it answers a question and may work in the
 * mission — the journal, the checklist, the ticket, the repository — but it
 * never moves the state. Only `done` closes it — a closed mission plays no
 * session at all. A missing branch or base, or a state conflict, blocks the
 * step session but not this one: the drawer opens it precisely in cadrage,
 * before the branch exists.
 */
export function freeSessionBlocker(mission = {}) {
  if (mission.state === 'done') return 'mission is done: a closed mission plays no session'
  return null
}

/**
 * The workflow step a mission is in, from its state label.
 *
 * The session prompt used to announce the whole chain (cadrage → exécution →
 * revue → clôture), which invited one session to run several steps. A session
 * plays the step its ticket is in; `ready` and `in-progress` are both
 * execution (the review sends work back to `in-progress`), and `done` has no
 * session at all.
 */
export const STEP_BY_STATE = {
  'to-refine': 'cadrage',
  ready: 'exécution',
  'in-progress': 'exécution',
  'in-review': 'revue',
  'ready-for-prod': 'clôture',
}

/**
 * What a session does in each step, and when it stops.
 *
 * The brief is one sentence on purpose: it says the step and its exit, so the
 * session hands back instead of running the next step in the same context.
 */
export const STEP_BRIEFS = {
  cadrage:
    'Tu ne fais que le cadrage : la fiche au gabarit dans le ticket, la branche et la base déclarées, le journal et la checklist ouverts ; à la fin, le ticket passe en ready et tu t’arrêtes.',
  'exécution':
    'Tu ne fais que l’exécution : pars de la fiche du cadrage lue sur le ticket — critères d’acceptation et plan — puis ouvre la branche depuis la base, travaille par petits commits, lance les tests ciblés de ton changement pendant la session et la suite complète une seule fois avant la PR, ouvre la PR vers la base avec `Closes #N`, tiens le journal et la checklist à jour ; la revue interne à l\'aveugle du diff se rejoue sans nombre de passages maximal : chaque refus renvoie aux correctifs puis à une relecture neuve, et elle s’arrête quand la relecture valide ; si un constat revient à l’identique, consigne au ticket et au journal le constat résiduel — constat, critère visé, preuve manquante — et termine en in-review ; si un choix manque, retiens l’interprétation la moins risquée et consigne-la au ticket et au journal, puis poursuis ; si elle valide, le ticket passe en in-review et tu t’arrêtes.',
  revue:
    'Tu ne fais que la revue : la revue du diff est celle de tes collègues et a eu lieu en exécution ; tu constates leur validation sur la PR (`gh pr view --json reviewDecision,reviews`), tu vérifies que chaque critère d’acceptation porte sa preuve, que le périmètre et les tests tiennent, que le journal et la checklist sont à jour, tu écris la décision datée dans le ticket, tu poses le label ready-for-prod et tu t’arrêtes ; sans validation des collègues, tu nommes ce qui manque et tu ne déplaces pas les labels.',
  'clôture':
    'Tu ne fais que la clôture : prépare la livraison (PR approuvée, chaque critère prouvé) et rends la main ; le demandeur merge, ferme le ticket et supprime la branche, et tu ne constates qu’à son mot explicite.',
}

/** The step a mission plays, or null when its state names none. */
export function missionStep(mission = {}) {
  return STEP_BY_STATE[mission.state] ?? null
}

/**
 * The paragraph a step brief gains when the mission is split into several PRs.
 *
 * It names every pair and what each step owes the whole stack, so a review
 * session cannot validate one PR and call the mission reviewed, and the
 * feedback or closure sessions cannot stop at the first branch. A mission with
 * one pair gets an empty string: its brief stays the string it always was.
 */
export function multiPairsNote(mission = {}) {
  const pairs = missionPairs(mission)
  if (pairs.length <= 1) return ''
  const places = pairs.map(({ branch, base }) => `${branch} sur ${base}`).join(', ')
  return `\n\nLa mission est découpée en ${pairs.length} PR empilées : ${places}. Chaque paire a sa PR : la revue, les remontées et la clôture lisent chaque PR, pas seulement la première ; la revue ne pose ready-for-prod que si chacune est validée, en nommant celle qui manque.`
}

/** The folder holding the playbook, versioned with the method. */
export const PLAYBOOK_DIR = 'playbook'

const MISSIONS_REPO = 'missions'

/**
 * The playbook page of each step, relative to `playbook/`.
 *
 * The table is explicit on purpose: `exécution` → `execution.md` and
 * `revue` → `revue.md` cannot be derived from the step name. This is the
 * contract `playbook/README.md` documents, and the page the session prompt
 * names — never its content.
 */
export const PLAYBOOK_STEP_FILES = {
  cadrage: 'cadrage.md',
  'exécution': 'execution.md',
  revue: 'revue.md',
  'clôture': 'cloture.md',
}

/** The page a free session and a feedback session read: workspace gestures. */
export const PLAYBOOK_WORKSPACE = 'workspace.md'

/** The playbook page of a step, as a path from the repository root, or null. */
export function playbookFile(step) {
  const file = PLAYBOOK_STEP_FILES[step] ?? null
  return file === null ? null : `${PLAYBOOK_DIR}/${file}`
}

/** The line a session reads the page it must follow from. */
export function playbookReadLine(page) {
  return page ? `Playbook à lire : ${page}.` : null
}

/**
 * How a session is told to read its ticket.
 *
 * A github.com issue page is a few hundred kilobytes of HTML, so a fetch
 * truncates it: the session then re-reads through the CLI, one turn lost — or
 * works from a partial body without noticing. The prompt names the command
 * instead. `-R` is what makes it work from the workspace root, which is not a
 * git repository: there `gh` cannot infer the repository from `origin`.
 */
export function ticketReadLine(url, { metadata = false } = {}) {
  const issue = githubIssueRef(url)
  if (!issue) {
    return `Ouvre d'abord le ticket : ${url ?? '(lien indisponible)'} — depuis le CLI du tracker, jamais la page HTML (tronquée).`
  }
  const { owner, repo, number } = issue
  // The validation also reads the ticket's own metadata (author, dates); a step
  // session does not need them, and its prompt stays what it was.
  const fields = metadata
    ? 'number,title,state,body,labels,milestone,assignees,author,createdAt,updatedAt,comments'
    : 'number,title,state,body,labels,milestone,assignees,comments'
  return `Lis d'abord le ticket avec le CLI, jamais sa page HTML (tronquée) :\ngh issue view ${number} -R ${owner}/${repo} --json ${fields}`
}

/** The GitHub issue a URL names, or null: one parser for the read and the writes. */
export function githubIssueRef(url) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(String(url ?? '').trim())
  return match ? { owner: match[1], repo: match[2], number: match[3] } : null
}

/**
 * How a session is told to read a Jira ticket: the panel's local route, which
 * holds the token. The session never gets the credential, and never fetches the
 * HTML page — the route returns fields, description and comments as text.
 */
export function jiraTicketReadLine(key) {
  return `Lis d'abord le ticket par la route du panneau, jamais sa page HTML (tronquée) :\ncurl -sS "$DSH_WEB_URL/missions/api/ticket?key=${key}"`
}

/**
 * The writes a validation session may make after the requester's accord, per
 * tracker. GitHub keeps `gh`; Jira goes through the panel's routes, one targeted
 * correction per validated line so the rest of the ADF stays intact.
 */
export function validationWritesBlock(mission = {}) {
  if (mission.tracker === 'jira') {
    return 'Écritures après accord, Jira :\n'
      + '- relis le ticket (la commande ci-dessus) pour son `updated` ; chaque correction ciblée le cite ;\n'
      + '- passage validé : `curl -sS -X POST "$DSH_WEB_URL/missions/api/ticket/body" -H \'content-type: application/json\' --data-binary @- <<\'JSON\'` — puis, sur l’entrée standard, la ligne JSON `{"key":"' + mission.key + '","expectedUpdated":"<updated>","find":"<passage exact>","replace":"<correction>"}` et le délimiteur `JSON` ;\n'
      + '  (le `find` doit être exact et tenir dans un seul nœud de texte : la route répond 422 s’il est introuvable ou ambigu, 409 si le ticket a changé) ;\n'
      + '- commentaire daté : même route `/missions/api/ticket/comment` avec `{"key":"' + mission.key + '","text":"..."}`, de la même façon sur l’entrée standard.'
  }
  const issue = githubIssueRef(mission.url)
  const ref = issue ? `${issue.number} -R ${issue.owner}/${issue.repo}` : '<numéro> -R <owner>/<repo>'
  return 'Écritures après accord, GitHub :\n'
    + `- corps : \`gh issue edit ${ref} --body-file -\` — relis le ticket juste avant, puis colle le corps corrigé sur l’entrée standard, terminé par le délimiteur ;\n`
    + `- commentaire daté : \`gh issue comment ${ref} --body-file -\` — même entrée standard.`
}

function missionJournalPath(mission = {}) {
  return mission.folder ? `${MISSIONS_REPO}/${mission.folder}/journal.md` : null
}

function missionChecklistPath(mission = {}) {
  return mission.folder ? `${MISSIONS_REPO}/${mission.folder}/checklist.md` : null
}

/**
 * What a session receives, common to both buttons of the drawer.
 *
 * The envelope is the same for the step session and the feedback session: the
 * ticket is read with the CLI, the step and its exit are announced, the branch
 * and base are declared, the journal and checklist are named, and the guardrail
 * closes. Only the brief differs. `extra` is inserted right after the
 * branch/base line — the execution step adds the mission's worktree there, the
 * feedback session the project's clone and that worktree.
 * A split mission names every declared pair on that line; a mission with one
 * pair keeps the line it always had, character for character.
 * `page` is the playbook page the session must follow: the step's page by
 * default, the workspace page for a feedback session.
 */
function sessionEnvelope(mission = {}, brief, extra = '', page = playbookFile(missionStep(mission))) {
  const blocker = executionBlocker(mission)
  const step = missionStep(mission)
  const pairs = missionPairs(mission)
  const journalPath = missionJournalPath(mission)
  const checklistPath = missionChecklistPath(mission)
  const playbookLine = playbookReadLine(page)
  const stepLine = step
    ? `Étape en cours : ${step} (statut ${mission.state}).`
    : `Étape en cours : à déterminer (statut ${mission.state ?? 'inconnu'}).`
  const places = pairs.length > 1
    ? `Branches : ${pairs.map(({ branch, base }) => `${branch} sur ${base}`).join(', ')}.`
    : `Branche : ${mission.branch} ; base : ${mission.base}.`
  return `Travaille sur la mission ${mission.key} — ${mission.title}.\n\n${ticketReadLine(mission.url)}\n${stepLine} ${brief}\n\nChaque étape se joue dans une nouvelle session : à la fin de celle-ci, arrête-toi ; l'étape suivante sera une nouvelle session.${blocker === null ? `\n\n${places}${extra}` : ''}${playbookLine ? `\n\n${playbookLine}` : ''}${journalPath ? `\n\nJournal de mission : ${journalPath} — tiens-le à jour à chaque étape.` : ''}${checklistPath ? `\n\nChecklist de mission : ${checklistPath} — coche chaque point avec sa preuve.` : ''}\n\nGarde-fou : tu ne merges jamais la PR et tu n'écris jamais sur main — le merge et la fermeture du ticket sont les gestes du demandeur, même s'il te le demande.`
}

/**
 * The prompt of the step session, taken verbatim from the drawer's old inline
 * string: the button, its label and its tests predate the extraction, and the
 * string is what they pin.
 */
export function missionSessionPrompt(mission = {}) {
  const step = missionStep(mission)
  const stepBrief =
    STEP_BRIEFS[step] ?? 'Lis le ticket et le workflow avant d’agir : ce statut ne dit pas quelle étape jouer.'
  const worktree = step === 'exécution' ? missionWorktreeLine(mission) : null
  return sessionEnvelope(mission, `${stepBrief}${multiPairsNote(mission)}`, worktree ? `\n${worktree}` : '')
}

/**
 * What a feedback session does: gather the PR's remarks, look for each one's
 * solution, fix what can be fixed locally, then present a numbered list and
 * stop for the requester's explicit validation. Only the validated lines are
 * committed, pushed and answered; a refused line stays out until it is agreed
 * again. The session answers inside the threads and resolves none of them,
 * even the fixed ones: closing a thread is the reviewer's gesture alone.
 *
 * The panel never calls GitHub; the session alone reads the PR, in the
 * mission's worktree, so the commands are named. `<branche>` is replaced with
 * the mission's declared branch in `feedbackSessionPrompt`; the other
 * placeholders stay — the session resolves them from the PR it found.
 */
export const FEEDBACK_BRIEF =
  'Tu ne fais que les remontées de la PR : retrouve la PR de la branche avec `gh pr list --head <branche> --state all` (si elle ne rend rien, dis-le et arrête-toi), puis suis ces cinq temps dans cet ordre, pour tous les dépôts. 1. Rassemble les remontées : les revues et commentaires de la PR (`gh pr view <n> --json reviews,comments`), ses fils de discussion en ligne (`gh api repos/<owner>/<repo>/pulls/<n>/comments`), celles de CodeRabbit et de SonarQube, la CI (`gh pr checks <n>`) et le ticket lui-même (lu au CLI, commentaires compris). 2. Cherche la solution de chaque remontée et classe-la sans élargir le périmètre : corriger / changer le ticket / répondre / hors périmètre. 3. Corrige ce qui se corrige, dans le worktree de la mission, sur la branche — sans commit, sans push et sans aucune réponse. 4. Présente la liste numérotée, une remontée par ligne — fichier:ligne quand elle en a un, constat, source, solution proposée, geste attendu —, puis arrête-toi et attends la validation explicite du demandeur, ligne par ligne : tu ne reprends, dans cette même session, qu’à sa validation — aucune ligne ne part avant qu’il l’ait validée, une ligne refusée reste hors publication, et la liste se re-présente avec ce qui reste. 5. Après la validation seulement, et pour les lignes validées seules : un commit par sujet (`<CLÉ>: <impératif>`), le push sur la branche, une réponse dans chaque fil sans en résoudre aucun — même corrigé, c’est au relecteur, et à lui seul, de fermer son fil —, une remontée sans fil (SonarQube, CI) se répond dans la conversation de la PR ou pas du tout, et le journal et la checklist se mettent à jour avec les preuves. Tu ne merges pas la PR, tu n’écris pas sur main, tu ne touches pas aux labels, tu ne fermes pas le ticket et tu t’arrêtes après la publication validée.'

/**
 * The prompt of the feedback session: the same envelope, the feedback brief,
 * and the project's clone and the mission's worktree after the branch/base
 * line — a session must not have to guess which checkout carries the PR.
 */
export function feedbackSessionPrompt(mission = {}) {
  const pairs = missionPairs(mission)
  // A split mission's threads belong to different branches: the list names the
  // PR and its branch, the fix happens on that branch, and each branch's push
  // waits for its own lines to be validated. The mono-branch brief stays the
  // one source of the other steps.
  const brief = pairs.length > 1
    ? FEEDBACK_BRIEF
        .replace(
          'retrouve la PR de la branche avec `gh pr list --head <branche> --state all` (si elle ne rend rien, dis-le et arrête-toi)',
          'retrouve les PR de la pile avec `gh pr list --head <branche> --state all`, une fois par branche de la liste `branches` (si l’une ne rend rien, dis-le et arrête-toi)',
        )
        .replace(
          'Corrige ce qui se corrige, dans le worktree de la mission, sur la branche — sans commit, sans push',
          'Corrige ce qui se corrige, dans le worktree de la mission, sur la branche de la PR concernée — sans commit, sans push',
        )
        .replace(
          'une remontée par ligne — fichier:ligne quand elle en a un, constat, source, solution proposée, geste attendu',
          'une remontée par ligne — PR et branche, fichier:ligne quand elle en a un, constat, source, solution proposée, geste attendu',
        )
        .replace(
          'le push sur la branche',
          'le push de chaque branche concernée une fois ses lignes validées',
        )
    : FEEDBACK_BRIEF.replace('<branche>', String(mission.branch ?? ''))
  const repoLine = mission.repo ? `\nDépôt du projet : ${mission.repo}.` : ''
  const worktree = missionWorktreeLine(mission)
  return sessionEnvelope(
    mission,
    `${brief}${multiPairsNote(mission)}`,
    `${repoLine}${worktree ? `\n${worktree}` : ''}`,
    `${PLAYBOOK_DIR}/${PLAYBOOK_WORKSPACE}`,
  )
}

/**
 * What a split session does: turn one PR into a stack of PRs without rewriting
 * the work it carries.
 *
 * The session is the only one allowed to cut, and it confirms before it
 * touches anything. The branches are created at existing commits; the
 * declaration is written through the panel's route, never by hand in
 * `mission.yml`, so the panel and the file cannot drift. The session stops
 * before every requester gesture: no merge, no close, no label, no approval,
 * no write on `main`.
 */
export const SPLIT_BRIEF =
  'Tu ne fais que la découpe de la PR : retrouve la PR de la branche avec `gh pr list --head <branche> --state all` (si elle ne rend rien, dis-le et arrête-toi), lis ses commits depuis la base de mission (`git log --oneline <base>..<branche>`), propose un découpage en parties avec, pour chacune, le commit de coupe qui la termine, et attends une confirmation explicite avant tout geste. Ensuite, crée chaque branche de partie sur le commit de coupe déjà existant (`git branch <partie> <commit>`), sans commit nouveau et sans force-push : la première partie part de la base de mission, chaque partie k de la partie k-1, et la branche d’origine reste la dernière partie ; pousse les branches, ouvre une PR pour chaque partie précédente (la première vers la base de mission, chaque suivante vers la partie précédente), puis retargète la PR d’origine vers la partie précédente : elle reste la PR de la dernière partie ; écris ensuite la liste `branches:` par la route (`POST /missions/api/branches`, corps `{ "key", "folder", "project", "branches" }`) — jamais à la main dans `mission.yml` — et consigne la découpe dans la section Revue du journal. Tu ne merges pas, tu ne fermes ni PR ni ticket, tu ne poses aucun label, tu n’approuves rien, tu n’écris pas sur main, et tu t’arrêtes.'

/** The prompt of the split session: the mission's envelope, the clone and the worktree. */
export function splitSessionPrompt(mission = {}) {
  const brief = SPLIT_BRIEF
    .replaceAll('<branche>', String(mission.branch ?? ''))
    .replaceAll('<base>', String(mission.base ?? ''))
  const repoLine = mission.repo ? `\nDépôt du projet : ${mission.repo}.` : ''
  const worktree = missionWorktreeLine(mission)
  return sessionEnvelope(mission, brief, `${repoLine}${worktree ? `\n${worktree}` : ''}`)
}

/**
 * What a free session does: answer a question, and open every write but the
 * workflow.
 *
 * The drawer's session is asked before or beside the step, often in cadrage,
 * and must not advance the ticket: the brief closes the state, the labels,
 * the step and the closure. Everything else is open — a free session may hold
 * the journal, tick the checklist, write the ticket and work the repository,
 * so it can help without pretending to be the step. The mission guardrail
 * still applies: never merge, never write on `main`.
 */
export const FREE_BRIEF =
  'Session libre : aucune étape du workflow n’est jouée et le ticket n’avance pas. Réponds à la question écrite à la suite de ce message ; si le message n’en porte pas, demande-la et arrête-toi.\n\n' +
  'Tu peux écrire dans la mission : le journal, la checklist, le ticket (corps et commentaires) et le dépôt du projet (fichiers, commits, push sur la branche, ouverture de la PR). Ce qui t’est interdit, c’est de toucher au workflow : pas de changement de statut ni de label, pas de fermeture du ticket, et tu ne joues aucune étape. Tu ne merges jamais la PR et tu n’écris jamais sur main — le merge et la fermeture du ticket sont les gestes du demandeur.\n\n' +
  'Tu réponds, puis tu t’arrêtes.'

/**
 * The places a read-only session must not have to guess: the project's clone,
 * the declared branch and base, and the mission's worktree when it derives.
 *
 * A split mission lists every pair, and its worktree carries the original
 * branch, the last part. Null when nothing is declared: a mission in cadrage
 * has no clone, no branch and no worktree yet.
 */
function missionPlacesBlock(mission = {}) {
  const pairs = missionPairs(mission)
  const branchLine = pairs.length > 1
    ? `Branches : ${pairs.map(({ branch, base }) => `${branch} sur ${base}`).join(', ')}.`
    : mission.branch && mission.base
      ? `Branche : ${mission.branch} ; base : ${mission.base}.`
      : null
  const places = [
    mission.repo ? `Dépôt du projet : ${mission.repo}.` : null,
    branchLine,
    missionWorktreeLine(mission),
    pairs.length > 1 ? 'Le worktree porte la branche d’origine, la dernière partie.' : null,
  ].filter(Boolean)
  return places.length > 0 ? `\n\n${places.join('\n')}` : ''
}

/**
 * The prompt of the free session: the mission's identity, its ticket read with
 * the CLI, its state as information, the project's clone, the branch and base
 * when both are declared, the mission's worktree when it can be derived, the
 * playbook page of workspace gestures, the journal and checklist to keep up to
 * date, then the free brief.
 *
 * It composes beside `sessionEnvelope` on purpose: the step prompt is pinned
 * character for character, and this one must carry no step at all. The branch
 * and base are optional here — `freeSessionBlocker` only closes `done`, so a
 * mission in cadrage keeps its free session before the branch exists.
 */
export function freeSessionPrompt(mission = {}) {
  const journalPath = missionJournalPath(mission)
  const checklistPath = missionChecklistPath(mission)
  const page = `${PLAYBOOK_DIR}/${PLAYBOOK_WORKSPACE}`
  const placesBlock = missionPlacesBlock(mission)
  const playbookBlock = `\n\n${playbookReadLine(page)}`
  const journalBlock = journalPath
    ? `\n\nJournal de mission : ${journalPath} — tiens-le à jour.`
    : ''
  const checklistBlock = checklistPath
    ? `\n\nChecklist de mission : ${checklistPath} — coche chaque point avec sa preuve.`
    : ''
  return `Travaille sur la mission ${mission.key} — ${mission.title}.\n\n${ticketReadLine(mission.url)}\nStatut du ticket : ${mission.state ?? 'inconnu'} (information seule).${placesBlock}${playbookBlock}${journalBlock}${checklistBlock}\n\n${FREE_BRIEF}`
}

export const BLIND_REVIEW_BRIEF =
  'Tu ne fais que la revue à l’aveugle du diff : tu ne corriges rien et tu n’écris rien avant ton verdict. Cette lecture ne remplace ni la revue in-review ni l’exécution, et ne pose aucun état. Tu formes ton verdict sur trois sources seulement — le ticket, la PR et son diff, les pages du playbook —, et tu ne lis ni le journal, ni la checklist, ni l’historique de session avant ce verdict. Suis ces cinq temps dans cet ordre. ' +
  '1. Lis le ticket avec le CLI, jamais sa page HTML : c’est la fiche du cadrage — objectif, périmètre (dedans et dehors), scénarios et critères d’acceptation. ' +
  '2. <lecturePR> ' +
  '3. Lis les pages qui portent les règles et les standards : `<pageWorkspace>` — les quatorze interdits et le standard global, titres de PR et messages de commit en anglais — et `<pageExecution>` — règles de code, de test et de commit, fiche du dépôt —, <ficheDépôt>. Chaque constat cite la règle violée avec sa page et sa section ; un constat sans règle citée n’est pas un constat. ' +
  '4. Rends un verdict « validé » ou « refusé ». Un refus donne un constat par ligne — fichier:ligne, gravité (bloquant / majeur / mineur), règle citée avec sa page et sa section, preuve, correction proposée — et vérifie les critères d’acceptation du ticket un à un contre le scénario qui les couvre, ainsi que le périmètre et les tests relus sur la tête de PR. « Aucun constat » est une réponse valable, avec ses preuves de lecture : ticket lu, PR et tête lues, pages lues, contrôles exécutés. ' +
  '5. Après le verdict seulement, et pour consigner le verdict seul, <écritures> Tu n’écris ni code, ni commit, ni push, ni review ou commentaire de PR, ni corps ou commentaire de ticket, ni statut, label ou champ ; tu ne merges pas et tu n’écris pas sur main : ces gestes sont ceux du demandeur. Tu t’arrêtes.'

export function blindReviewPrompt(mission = {}, { workspaceRoot = null } = {}) {
  const pairs = missionPairs(mission)
  const missionsRoot = mission.project === MISSIONS_REPO
    ? mission.repo ?? null
    : workspaceRoot ? `${workspaceRoot}/${MISSIONS_REPO}` : null
  const journalPath = missionsRoot && mission.folder
    ? `${missionsRoot}/${missionJournalPath(mission)}`
    : missionJournalPath(mission)
  const checklistPath = missionsRoot && mission.folder
    ? `${missionsRoot}/${missionChecklistPath(mission)}`
    : missionChecklistPath(mission)
  const branch = mission.branch ?? '<branche>'
  const base = mission.base ?? '<base>'
  const worktree = missionWorktree(mission)
  const place = `Place-toi dans le worktree de la mission${worktree ? ` (\`cd ${worktree}\`)` : ''} : si le worktree manque ou n’est pas sur la branche, dis-le et arrête-toi sans écrire.`
  const backToClone = missionsRoot
    ? ` Pour les écritures du temps 5 et la lecture des pages du temps 3, place-toi dans le clone \`${MISSIONS_REPO}\` (\`cd ${missionsRoot}\`) : le journal, la checklist et le playbook y sont.`
    : ' Pour les écritures du temps 5 et la lecture des pages du temps 3, place-toi dans le clone `${MISSIONS_REPO}` : le journal, la checklist et le playbook y sont.'
  const reading = pairs.length > 1
    ? `${place} Retrouve les PR de la pile avec \`gh pr list --head <branche> --state all\`, une fois par branche de la liste \`branches\` : si l’une ne rend rien, dis-le, n’écris ni journal ni checklist, ne touche à rien et arrête-toi ; sinon lis chaque PR (\`gh pr view <n>\`) et son diff (\`gh pr diff <n>\`), et ses commits depuis sa base (\`git log --oneline <base>..<branche>\`) — le verdict couvre toutes les PR de la pile, pas seulement la première.${backToClone}`
    : `${place} Retrouve la PR de la branche avec \`gh pr list --head ${branch} --state all\`. Si elle ne rend rien, dis qu’aucune PR n’existe, n’écris ni journal ni checklist, ne touche à rien et arrête-toi. Sinon lis la PR (\`gh pr view <n>\`) et son diff (\`gh pr diff <n>\`), et les commits depuis la base ${base} (\`git log --oneline ${base}..${branch}\`).${backToClone}`
  const playbookRoot = missionsRoot ? `${missionsRoot}/${PLAYBOOK_DIR}` : PLAYBOOK_DIR
  const repoPage = mission.project
    ? `plus la fiche du dépôt \`${playbookRoot}/${mission.project}.md\` quand elle existe`
    : 'sans autre fiche de dépôt'
  const writes = journalPath && checklistPath
    ? `ajoute la section \`Revue à l’aveugle — <date>\` au journal \`${journalPath}\` et son bloc de preuves à la checklist \`${checklistPath}\` — verdict, PR et tête lue, pages lues, constats, contrôles exécutés.`
    : 'ajoute la section `Revue à l’aveugle — <date>` au journal de mission et son bloc de preuves à la checklist — verdict, PR et tête lue, pages lues, constats, contrôles exécutés.'
  const brief = BLIND_REVIEW_BRIEF
    .replace('<pageWorkspace>', `${playbookRoot}/${PLAYBOOK_WORKSPACE}`)
    .replace('<pageExecution>', missionsRoot ? `${missionsRoot}/${playbookFile('exécution')}` : playbookFile('exécution'))
    .replace('<lecturePR>', reading)
    .replace('<ficheDépôt>', repoPage)
    .replace('<écritures>', writes)
  return `Travaille sur la mission ${mission.key} — ${mission.title}.\n\n${ticketReadLine(mission.url)}${missionPlacesBlock(mission)}\n\n${brief}`
}

/**
 * What a validation session does: reread the ticket alone — title, metadata,
 * description and comments —, probe the need, name the incoherences, the
 * omissions and the gaps, then stop for the requester's explicit validation.
 *
 * Nothing else is read: no local file, no repository, no branch, no PR. The
 * need is judged on what the ticket says, not on what the code carries; the
 * technical feasibility is out of this session. The ticket is often written by
 * another hand, in another shape: a ticket written differently but complete is
 * not a finding, a ticket that follows the shape but contradicts itself is.
 * The gate is line by line, and the writes are narrower still — the ticket body
 * and a dated comment, only for the validated lines. No code, no commit, no
 * push, no PR, no label, no state, no field, no journal, no checklist.
 */
export const VALIDATION_BRIEF =
  'Tu ne fais que la validation du besoin de la mission : tu lis le ticket — titre, métadonnées, description et commentaires —, tu éprouves le besoin, tu relèves les incohérences, les oublis et les manques, tu proposes une correction par constat et tu n’écris rien avant la validation explicite du demandeur. Rien d’autre n’est lu pour juger : ni fichier local (mission, journal, checklist), ni dépôt, ni branche, ni PR ; aucune vérification technique, aucun code. Suis ces cinq temps dans cet ordre. ' +
  '1. Lis le ticket par la commande ci-dessus — le CLI GitHub, la route du panneau pour Jira —, jamais sa page HTML : titre, métadonnées, description et commentaires. C’est la seule source : le besoin se juge sur ce que le ticket dit, pas sur ce que le dépôt porte. ' +
  '2. Éprouve le besoin : le problème est-il réel, observé, dit avec des faits, et pour qui ? Qu’est-ce qui se passe aujourd’hui sans la mission, et qu’est-ce qui sera vrai à la fin, pour qui ? Le besoin est-il nécessaire maintenant, borné, et non déjà couvert par une décision ou un parcours cité ? L’objectif, le périmètre (dedans et dehors), les critères d’acceptation et l’estimation tiennent-ils ensemble ? Un besoin non prouvé, une intention sans fait, un objectif qui ne dit pas ce qui changera sont des constats. ' +
  '3. Juge la cohérence du ticket avec lui-même : les critères d’acceptation sont-ils vérifiables et non contradictoires entre eux et avec les parcours décrits ? Les décisions qui manquent sont-elles nommées ? Le jalon, les labels, l’état, les commentaires et la description disent-ils la même chose ? Un ticket écrit autrement mais complet n’est pas un constat ; un ticket conforme mais qui se contredit en est un. Aucun constat ne porte sur la forme seule — titres, ordre des sections, puces. ' +
  '4. Présente une liste numérotée, un constat par ligne — nature (incohérence / oubli / manque / risque), gravité (bloquant / majeur / mineur), preuve (citation du ticket, métadonnée, commentaire), correction proposée, geste attendu (corriger le ticket / trancher). « Aucun constat » est une réponse valable, avec ses preuves de lecture (titre, métadonnées, description, commentaires lus) : dans ce cas, tu t’arrêtes sans rien écrire. Autrement, arrête-toi et attends la validation explicite du demandeur, ligne par ligne : aucune ligne ne s’applique avant qu’il l’ait validée, une ligne refusée reste dehors, et la liste se re-présente avec ce qui reste. Avant cet accord, ni écriture du ticket, ni commentaire, ni code, ni commit, ni push. ' +
  '5. Après la validation seulement, et pour les lignes validées seules : corrige le corps du ticket par le geste nommé ci-dessus (le reste du corps préservé), poste un commentaire daté qui enregistre la validation — les constats, ceux qui sont corrigés, ceux qui restent. Aucun code touché, aucun commit, aucun push, aucune PR ; aucun label, aucun statut, aucun champ du ticket déplacé ; la fusion et la fermeture restent les gestes du demandeur.'

/**
 * The prompt of the validation session: the mission's identity, the ticket read
 * by the CLI or the host route, the line's metadata as information, the writes
 * the tracker allows, then the validation brief.
 *
 * It carries no places, no playbook, no journal, no checklist: the ticket is
 * the only source, and the brief forbids reading anything else.
 */
export function validationSessionPrompt(mission = {}) {
  const readLine = mission.tracker === 'jira' ? jiraTicketReadLine(mission.key) : ticketReadLine(mission.url, { metadata: true })
  return `Travaille sur la mission ${mission.key} — ${mission.title}.\n\n${readLine}\n${validationMetadataLine(mission)}\n\n${validationWritesBlock(mission)}\n\n${VALIDATION_BRIEF}`
}

/** The row's metadata, as information: type, priority, points, epic, blocked. */
function validationMetadataLine(mission = {}) {
  const parts = [`Statut du ticket : ${mission.state ?? 'inconnu'} (information seule)`]
  if (mission.type) parts.push(`Type : ${mission.type}`)
  if (mission.priority) parts.push(`Priorité : ${mission.priority}`)
  if (mission.points !== null && mission.points !== undefined) parts.push(`Estimation : ${mission.points}`)
  if (mission.epic) parts.push(`Épic : ${mission.epic}`)
  if (mission.blocked) parts.push('Bloqué : oui')
  return `${parts.join(' ; ')}.`
}

/**
 * A conflict session's prompt: the checkout it runs in, the branch it works
 * on, the reads that show the conflicts, and the guardrail.
 *
 * A repository drawer carries no mission, so the prompt names the repository
 * and the gesture only and never claims a step. `git status` opens every other
 * read: the panel runs no git gesture itself, the session alone reads and
 * resolves. The gesture exists even without a known conflict, so the prompt
 * says what to do when there is nothing to resolve.
 */
export function repositoryConflictPrompt(repository = {}) {
  const name = repository.name ?? '(dépôt inconnu)'
  const path = repository.path ?? '(chemin inconnu)'
  const branch = repository.branch || '(HEAD détaché)'
  return `Travaille sur les conflits du dépôt ${name} — résous ceux de sa branche courante.\n\nChemin : ${path}.\nBranche courante : ${branch}.\n\nInspecte d’abord l’état du dépôt avec \`git status\` et \`git diff --name-only --diff-filter=U\` : les fichiers qu’ils listent sont les conflits en cours (merge, rebase ou cherry-pick). S’il n’y a rien à résoudre, dis-le et arrête-toi, sans geste git.\n\nSinon, résous chaque conflit en gardant l’intention des deux côtés, sans écraser le travail en cours et sans \`--ours\` ni \`--theirs\`, marque les fichiers résolus (\`git add\`) et termine l’opération commencée. Tu ne lances ni \`git merge --abort\`, ni \`git rebase --abort\`, ni \`git stash\` sans le demander.\n\nGarde-fou : tu ne merges jamais la PR et tu n’écris jamais sur main — le merge et la fermeture du ticket sont les gestes du demandeur, même s’il te le demande.\n\nQuand la branche est propre, résume ce que tu as résolu et arrête-toi.`
}

/**
 * A squash session's prompt: the checkout it runs in, the mission its branch
 * declares, the reads, and the one commit the branch keeps.
 *
 * A repository drawer carries no mission, so the prompt finds it by the branch
 * it names — `missions/<clé>/mission.yml` declares it — and stops when no
 * mission claims the branch rather than guessing one. The panel runs no git: it asks
 * the session, which reads and rewrites the history in place.
 *
 * The mission's base is read from `mission.yml`, not from this prompt — for a
 * split mission, the base of the pair that declares this branch. The drawer's
 * detail carries the branch, never the base. The old tip is captured before
 * the reset (`git rev-parse HEAD`), and the merge-base is only the reset
 * target: the before/after tree comparison and the push lease both use the old
 * tip, never the base. That comparison is the proof that folding the commits
 * dropped no work.
 */
export function repositorySquashPrompt(repository = {}) {
  const name = repository.name ?? '(dépôt inconnu)'
  const path = repository.path ?? '(chemin inconnu)'
  const branch = repository.branch || '(HEAD détaché)'
  return `Travaille sur la remise en un seul commit du dépôt ${name} — replie sa branche courante sur sa base.\n\nChemin : ${path}.\nBranche courante : ${branch}.\n\nTrouve d’abord la mission qui déclare cette branche : parcours missions/*/mission.yml et retiens celui dont le champ branch vaut exactement ${branch}, ou dont la liste branches porte une paire dont la branche vaut exactement ${branch}. Si aucune mission ne la déclare, dis-le et arrête-toi sans geste git. Sinon, lis son ticket avec le CLI, jamais sa page HTML, puis lis son playbook : playbook/execution.md pour les gestes et playbook/workspace.md pour les quatorze interdits.\n\nReplie ensuite la branche sur sa base déclarée (le champ base pour une mission à une paire, la base de sa paire dans la liste branches pour une mission découpée), en capturant la pointe avant tout geste :\n\n- \`git fetch origin\` ;\n- \`git rev-parse HEAD\` : sa sortie est l’ancienne tête, la pointe de la branche avant le reset ; c’est elle que la preuve et le lease attendent ;\n- \`git merge-base origin/<base> HEAD\` : sa sortie est la cible du reset, pas l’ancienne tête ;\n- lis les commits à replier avec \`git log --oneline <cible du reset>..HEAD\` ;\n- \`git reset --soft <cible du reset>\`, puis un seul commit : son titre vient de \`gh pr view --json title --jq .title\` s’il existe une PR, sinon du sujet du dernier commit local ; ne le préfixe par '<clé>: ' que s’il ne l’est pas déjà, puis \`git commit -m '<titre>'\`.\n\nAvant de pousser, prouve que l’arbre ne bouge pas : \`git diff <ancienne tête> HEAD\` doit sortir vide.\n\nPuis :\n\n- \`npm test\` ;\n- \`node tools/build.mjs\`, puis \`git diff --exit-code lib/client.js\` doit sortir vide ;\n- mets à jour le journal de mission, la checklist et le corps de la PR (avec \`Closes #N\`) ;\n- \`git push --force-with-lease=<branche>:<ancienne tête>\` — une seule fois, sur cette branche seulement. Si la tête distante a bougé, si la branche n’est pas réductible ou si elle n’a déjà qu’un seul commit au-dessus de la base, arrête-toi et dis-le sans toucher à l’historique.\n\nGarde-fou : tu ne merges jamais la PR et tu n’écris jamais sur main — le merge et la fermeture du ticket sont les gestes du demandeur, même s’il te le demande. Tu ne touches ni aux labels, ni au statut du ticket, ni à une autre branche, et tu ne demandes pas de revue.\n\nQuand c’est fait, résume le commit obtenu et arrête-toi.`
}

/**
 * Suggested branch name for a mission that has none declared yet.
 *
 * The workspace convention is `<type>/<key>` in lowercase: `fix/` for a bug,
 * `epic/` for an epic, `feat/` for anything else. This is only a suggestion
 * for the drawer: nothing is saved until Save, and a declared branch wins.
 */
export function suggestBranch(mission = {}) {
  const key = String(mission.key ?? '').trim().toLowerCase()
  if (!key) return ''
  if (mission.type === 'bug') return `fix/${key}`
  if (mission.type === 'epic') return `epic/${key}`
  return `feat/${key}`
}

/**
 * Value shown in the branch field: the declared branch, or the suggested one.
 *
 * A declared value always wins. The suggestion is never saved automatically:
 * Save is what writes it to `mission.yml`.
 */
export function branchFieldValue(mission = {}) {
  return mission.branch || suggestBranch(mission)
}

/**
 * The worktree a mission works in: the project's clone, suffixed with the key.
 *
 * `~/projects/missions` + `MIS-42` → `~/projects/missions-MIS-42`, a direct
 * child of the workspace root so the panel's scan sees it. A mission never
 * works in the clone: the clone keeps its base for the requester's manual
 * tests. Null until the clone, the key, the branch and the base are all
 * declared — no worktree can be derived without them.
 */
export function missionWorktree(mission = {}) {
  if (!mission.repo || !mission.key || !mission.branch || !mission.base) return null
  return `${mission.repo}-${mission.key}`
}

function missionWorktreeLine(mission = {}) {
  const worktree = missionWorktree(mission)
  if (worktree === null) return null
  return `Worktree de mission : ${worktree} — le clone ${mission.repo} garde sa base, réservé aux tests manuels.`
}

/** Short relative age, in the panel's language. */
export function relativeAge(updatedAt, now = Date.now()) {
  if (!updatedAt) return ''
  const time = new Date(updatedAt).getTime()
  if (!Number.isFinite(time)) return ''
  const minutes = Math.round((now - time) / 60000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} h`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days} d`
  return new Date(time).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })
}

/**
 * The reason a block just wrote, shown without waiting for the next read.
 *
 * The panel knows the text it has just posted and the comment URL the tracker
 * returned: the card shows them at once instead of an empty `unavailable` while
 * the list is refreshed. Unblocking clears the field; the next tracked read
 * brings the tracker's own answer back.
 */
export function blockedReasonAfterWrite({ next, message, comment, now = Date.now() } = {}) {
  if (!next) return null
  return {
    state: 'found',
    author: null,
    body: String(message ?? '').trim(),
    createdAt: new Date(now).toISOString(),
    url: comment ?? null,
  }
}

export const STATES_IN_ORDER = STATE_ORDER

/**
 * Parse a mission checklist into blocks the panel can render.
 *
 * The file is plain markdown written by the agent: `##` headings, `- [ ]`
 * gestures, `- [x]` once proved, and the old system's `- [~]` for a point that
 * was not exercised. Anything else stays a line of text, so a hand-written
 * checklist never breaks the drawer. Pure: tested without a DOM and inlined
 * into the client bundle by `tools/build.mjs`.
 */
export function parseChecklist(source = '') {
  const blocks = []
  const counts = { total: 0, checked: 0, partial: 0, open: 0 }
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')

  for (const line of lines) {
    if (line.trim() === '') continue

    const heading = /^\s{0,3}(#{1,6})\s+(.*\S)\s*$/.exec(line)
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] })
      continue
    }

    const item = /^\s*[-*+]\s+\[([ xX~])\]\s*(.*)$/.exec(line)
    if (item) {
      const mark = item[1]
      const state = mark === 'x' || mark === 'X' ? 'checked' : mark === '~' ? 'partial' : 'open'
      counts.total += 1
      counts[state] += 1
      blocks.push({ type: 'item', state, text: item[2].trim() })
      continue
    }

    // A plain bullet or an ordered line stays a line: only the explicit boxes
    // are counted, so a note written with `-` is not a false result.
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line)
    if (bullet) {
      blocks.push({ type: 'bullet', text: bullet[1].trim() })
      continue
    }

    blocks.push({ type: 'text', text: line.trim() })
  }

  return { blocks, counts }
}

/**
 * Geometry of a workflow graph, computed from the model alone.
 *
 * The file never carries coordinates: a gesture's position is a function of the
 * graph. Rows come from the longest path over the forward arcs, so the method
 * reads from top to bottom — the flow of a corridor, not a wall of columns. A
 * back arc — a retry, a return to the previous stage — leaves on the right and
 * comes back on the right, instead of folding the rows onto themselves.
 */
const GRAPH_ROW = 96
const GRAPH_COLUMN = 240
const GRAPH_GAP = 26
const GRAPH_PAD = 20
const GRAPH_ARC_MARGIN = 24
const GRAPH_ARC_STEP = 16
const GRAPH_LABEL_ROOM = 152
const GRAPH_GESTURE = { width: 220, height: 48 }
const GRAPH_STATE = { width: 160, height: 34 }
const GRAPH_DECISION = { width: 26, height: 18 }
const GRAPH_DECISION_GAP = 8
const GRAPH_LABEL_LINE = 12
const GRAPH_LABEL_CHAR = 5.4
const GRAPH_ROW_GAP = 12

/** Largeur approchée d'une étiquette, en pixels, pour lui réserver sa place. */
const labelWidthOf = (text) => String(text ?? '').length * GRAPH_LABEL_CHAR

/**
 * Les extrémités d'un arc : l'entrée, les points du modèle dans l'ordre du
 * fichier, puis les sorties qui n'y figurent pas déjà. Un modèle absent rend
 * une liste vide, pour qu'un rendu puisse attendre le brouillon sans tomber.
 */
export function endPoints(model) {
  if (!model) return []
  const kind = model.kind === 'statuts' ? 'etat' : 'geste'
  const points = []
  const add = (id, pointKind) => {
    if (typeof id !== 'string' || !id) return
    if (points.some((point) => point.id === id)) return
    points.push({ id, kind: pointKind })
  }
  add(model.entry, 'etat')
  for (const node of model.nodes ?? []) add(node.id, kind)
  for (const state of model.exit ?? []) add(state, 'etat')
  return points
}

export function layoutWorkflow(model = {}) {
  const statuses = model.kind === 'statuts'
  const nodes = Array.isArray(model.nodes) ? model.nodes.filter((node) => node && node.id) : []
  const edges = Array.isArray(model.edges) ? model.edges.filter((edge) => edge && edge.from && edge.to) : []
  const entry = typeof model.entry === 'string' ? model.entry : null
  const exits = Array.isArray(model.exit) ? model.exit.filter((state) => typeof state === 'string') : []

  // Every endpoint that gets a box: the entry state, the points of the model,
  // the exits. A status workflow's points are states, not gestures.
  const shape = new Map()
  if (entry) shape.set(entry, { kind: 'etat', label: entry, size: GRAPH_STATE, rank: -1 })
  nodes.forEach((node, index) => {
    shape.set(node.id, {
      kind: statuses ? 'etat' : 'geste',
      label: node.label ?? node.id,
      size: statuses ? GRAPH_STATE : GRAPH_GESTURE,
      rank: index,
    })
  })
  exits.forEach((state, index) => {
    if (!shape.has(state)) shape.set(state, { kind: 'etat', label: state, size: GRAPH_STATE, rank: 1000 + index })
  })

  const adjacency = new Map()
  for (const edge of edges) {
    if (!shape.has(edge.from) || !shape.has(edge.to)) continue
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, [])
    adjacency.get(edge.from).push(edge.to)
  }

  // Depth-first walk: an arc pointing back at a node on the current path is a
  // back arc, and does not push its target down a row.
  const color = new Map()
  const back = new Set()
  const walk = (id) => {
    color.set(id, 1)
    for (const next of adjacency.get(id) ?? []) {
      const seen = color.get(next) ?? 0
      if (seen === 1) back.add(`${id}\u0000${next}`)
      else if (seen === 0) walk(next)
    }
    color.set(id, 2)
  }
  for (const id of shape.keys()) if ((color.get(id) ?? 0) === 0) walk(id)

  const forward = edges.filter((edge) => shape.has(edge.from) && shape.has(edge.to) && !back.has(`${edge.from}\u0000${edge.to}`))
  const level = new Map()
  if (entry) level.set(entry, 0)
  for (let pass = 0; pass <= forward.length; pass += 1) {
    let changed = false
    for (const edge of forward) {
      if (!level.has(edge.from)) continue
      const next = level.get(edge.from) + 1
      if ((level.get(edge.to) ?? -1) < next) {
        level.set(edge.to, next)
        changed = true
      }
    }
    if (!changed) break
  }
  const maxLevel = Math.max(0, ...level.values())
  for (const [id, value] of shape) {
    if (!level.has(id)) level.set(id, value.kind === 'geste' ? maxLevel + 1 : 0)
  }

  // A graph without any arc still has an order: the points of the file, one per
  // row. A freshly created status workflow thus draws its six states as a
  // ladder instead of stacking them all on the first row.
  if (edges.length === 0) {
    let row = entry ? 1 : 0
    for (const node of nodes) {
      if (node.id === entry) {
        level.set(node.id, 0)
        continue
      }
      level.set(node.id, row)
      row += 1
    }
    for (const state of exits) {
      if (!level.has(state)) {
        level.set(state, row)
        row += 1
      }
    }
  }

  // Within a row, the entry state leads, then the gestures in file order, then
  // the exit states: two saves of the same graph draw the same picture.
  const rows = new Map()
  for (const [id, value] of shape) {
    const row = level.get(id) ?? 0
    if (!rows.has(row)) rows.set(row, [])
    rows.get(row).push({ id, ...value })
  }
  const rowWidth = (members) => members.reduce((sum, member) => sum + member.size.width, 0) + Math.max(0, members.length - 1) * GRAPH_GAP
  const widest = Math.max(0, ...[...rows.values()].map(rowWidth))

  // Un geste qui offre plusieurs sorties porte un losange de décision : les
  // arcs sortants y prennent leur départ et ses conditions s'empilent à sa
  // droite. Le décompte ne porte que sur les arcs réellement dessinés.
  const outGoing = new Map()
  const conditionalForward = new Map()
  for (const edge of edges) {
    if (!shape.has(edge.from) || !shape.has(edge.to)) continue
    outGoing.set(edge.from, (outGoing.get(edge.from) ?? 0) + 1)
    if (edge.when && !back.has(`${edge.from}\u0000${edge.to}`)) {
      conditionalForward.set(edge.from, (conditionalForward.get(edge.from) ?? 0) + 1)
    }
  }
  const deciding = new Set(
    [...outGoing].filter(([id, count]) => count >= 2 && shape.get(id)?.kind === 'geste').map(([id]) => id),
  )

  // Une rangée sans décision garde exactement son pas ; une rangée avec
  // décision s'agrandit juste assez pour que le losange, ses étiquettes et la
  // rangée suivante ne se marchent jamais dessus.
  const rowTops = new Map()
  const rowPitch = new Map()
  for (const [row, members] of rows) {
    let pitch = GRAPH_ROW
    for (const member of members) {
      if (!deciding.has(member.id)) continue
      const lines = conditionalForward.get(member.id) ?? 0
      const diamond = GRAPH_GESTURE.height + GRAPH_DECISION_GAP + GRAPH_DECISION.height
      const labels = GRAPH_GESTURE.height + GRAPH_DECISION_GAP + GRAPH_LABEL_LINE + Math.max(0, lines - 1) * GRAPH_LABEL_LINE + 3
      pitch = Math.max(pitch, Math.max(diamond, labels) + GRAPH_ROW_GAP)
    }
    rowPitch.set(row, pitch)
  }
  let cursor = GRAPH_PAD
  for (let row = 0; row <= Math.max(0, ...rows.keys()); row += 1) {
    rowTops.set(row, cursor)
    cursor += rowPitch.get(row) ?? GRAPH_ROW
  }

  const boxes = []
  for (const row of [...rows.keys()].sort((a, b) => a - b)) {
    const members = rows.get(row).sort((a, b) => a.rank - b.rank)
    let x = GRAPH_PAD + (widest - rowWidth(members)) / 2
    const y = rowTops.get(row)
    for (const member of members) {
      boxes.push({
        id: member.id,
        kind: member.kind,
        label: member.label,
        level: row,
        x,
        y,
        width: member.size.width,
        height: member.size.height,
      })
      x += member.size.width + GRAPH_GAP
    }
  }

  const byId = new Map(boxes.map((box) => [box.id, box]))

  // Le losange se centre sous son geste, à huit pixels de sa boîte : c'est un
  // repère de lecture, pas un nœud du modèle, et il ne déplace rien d'autre.
  const decisions = []
  const decisionOf = new Map()
  for (const box of boxes) {
    if (!deciding.has(box.id)) continue
    const decision = {
      id: box.id,
      level: box.level,
      x: box.x + box.width / 2 - GRAPH_DECISION.width / 2,
      y: box.y + box.height + GRAPH_DECISION_GAP,
      width: GRAPH_DECISION.width,
      height: GRAPH_DECISION.height,
    }
    decisionOf.set(box.id, decision)
    decisions.push(decision)
  }

  // L'ordre des étiquettes d'un losange : la cible la plus à gauche d'abord,
  // puis l'identifiant. Deux calculs du même modèle donnent le même dessin.
  const stack = new Map()
  for (const id of decisionOf.keys()) {
    const arcs = edges
      .filter((edge) => edge.from === id && byId.has(edge.to) && !back.has(`${edge.from}\u0000${edge.to}`) && edge.when)
      .sort((a, b) => byId.get(a.to).x - byId.get(b.to).x || String(a.to).localeCompare(String(b.to)))
    arcs.forEach((edge, index) => stack.set(`${edge.from}\u0000${edge.to}`, index))
  }

  const links = []
  let backIndex = 0
  // La dernière ligne occupée par un retour, rangée d'arrivée par rangée
  // d'arrivée : deux retours qui rejoignent la même rangée s'empilent.
  const backRowY = new Map()
  for (const edge of edges) {
    const source = byId.get(edge.from)
    const target = byId.get(edge.to)
    if (!source || !target) continue
    const goingBack = back.has(`${edge.from}\u0000${edge.to}`) || target.level <= source.level
    const decision = goingBack ? null : decisionOf.get(edge.from)
    const width = labelWidthOf(edge.when)
    let path
    let labelX
    let labelY
    let labelAnchor = 'middle'
    if (goingBack) {
      const start = { x: source.x + source.width, y: source.y + source.height / 2 }
      const end = { x: target.x + target.width, y: target.y + target.height / 2 }
      const bulge = GRAPH_PAD + widest + GRAPH_ARC_MARGIN + backIndex * GRAPH_ARC_STEP
      backIndex += 1
      path = `M ${start.x} ${start.y} C ${bulge} ${start.y}, ${bulge} ${end.y}, ${end.x} ${end.y}`
      // Le libellé se pose dans la marge, à la hauteur de la rangée qu'il rejoint.
      // Deux retours qui rejoignent la même rangée partagent la même ligne de
      // base : le second descend d'une ligne de texte, et ainsi de suite. Un
      // retour seul garde exactement la ligne de bf9e191 ; l'empilement reste
      // dans la bande de rangée, sans toucher aux boîtes ni au cadre. Un retour
      // sans condition ne dessine rien : il n'occupe pas de ligne.
      labelX = bulge + 8
      const previousY = edge.when ? backRowY.get(target.level) : undefined
      labelY = previousY === undefined ? end.y + 4 : Math.max(end.y + 4, previousY + GRAPH_LABEL_LINE)
      if (edge.when) backRowY.set(target.level, labelY)
      labelAnchor = 'start'
    } else {
      const start = decision
        ? { x: decision.x + decision.width / 2, y: decision.y + decision.height }
        : { x: source.x + source.width / 2, y: source.y + source.height }
      const end = { x: target.x + target.width / 2, y: target.y }
      const bend = Math.max(22, (end.y - start.y) / 3)
      path = `M ${start.x} ${start.y} C ${start.x} ${start.y + bend}, ${end.x} ${end.y - bend}, ${end.x} ${end.y}`
      if (decision) {
        // Les conditions d'un choix s'empilent à droite du losange : trois
        // branches ne se recouvrent pas, et chacune garde son texte entier.
        labelX = decision.x + decision.width + 6
        labelY = decision.y + GRAPH_LABEL_LINE + (stack.get(`${edge.from}\u0000${edge.to}`) ?? 0) * GRAPH_LABEL_LINE
        labelAnchor = 'start'
      } else {
        labelX = Math.max(GRAPH_PAD + width / 2, (start.x + end.x) / 2)
        labelY = (start.y + end.y) / 2
      }
    }
    links.push({ from: edge.from, to: edge.to, when: edge.when ?? '', back: goingBack, path, labelX, labelY, labelWidth: width, labelAnchor })
  }

  const right = Math.max(
    GRAPH_PAD,
    ...boxes.map((box) => box.x + box.width),
    ...links.filter((link) => link.when).map((link) => {
      if (link.back) return link.labelX + Math.max(GRAPH_LABEL_ROOM, link.labelWidth)
      if (link.labelAnchor === 'start') return link.labelX + link.labelWidth
      return link.labelX + link.labelWidth / 2
    }),
  )
  const bottom = Math.max(
    GRAPH_PAD,
    ...boxes.map((box) => box.y + box.height),
    ...decisions.map((decision) => decision.y + decision.height),
    ...links.filter((link) => link.when).map((link) => link.labelY + 4),
  )
  return { boxes, links, decisions, width: right + GRAPH_PAD, height: bottom + GRAPH_PAD }
}

/** Drop a gesture and every arc that touched it. */
/**
 * The model a save sends back: the server's display fields (`errors`,
 * `headings`, `file`, `text`) belong to the answer, not to the file, and
 * writing them back would put them in the YAML.
 */
export function modelOf(entry = {}) {
  const { errors, orphanSections, headings, file, text, summary, counts, ...model } = entry ?? {}
  return model
}

/**
 * The model an action flow save sends: the display fields and `local` belong to
 * the answer or to the directory, not to the YAML.
 */
export function actionFlowModelOf(entry = {}) {
  const { errors, orphanSections, headings, file, text, summary, counts, local, ...model } = entry ?? {}
  return model
}

export function withoutNode(model = {}, id) {
  const nodes = Array.isArray(model.nodes) ? model.nodes : []
  const edges = Array.isArray(model.edges) ? model.edges : []
  return {
    ...model,
    nodes: nodes.filter((node) => node.id !== id),
    edges: edges.filter((edge) => edge.from !== id && edge.to !== id),
  }
}

/** Drop one arc, by its two ends. */
export function withoutEdge(model = {}, from, to) {
  const edges = Array.isArray(model.edges) ? model.edges : []
  return { ...model, edges: edges.filter((edge) => !(edge.from === from && edge.to === to)) }
}

/**
 * Set an arc's condition. An existing arc keeps its place in the file — the
 * diff shows the condition, not a moved line; a new arc is appended.
 */
export function upsertEdge(model = {}, from, to, when = '') {
  const edges = Array.isArray(model.edges) ? model.edges : []
  const next = { from, to }
  if (when) next.when = when
  const found = edges.some((edge) => edge.from === from && edge.to === to)
  return {
    ...model,
    edges: found ? edges.map((edge) => (edge.from === from && edge.to === to ? next : edge)) : [...edges, next],
  }
}

/** A fresh gesture id, never colliding with the ones already in the model. */
export function nextGestureId(model = {}) {
  const taken = new Set((Array.isArray(model.nodes) ? model.nodes : []).map((node) => node.id))
  let index = 1
  while (taken.has(`geste-${index}`)) index += 1
  return `geste-${index}`
}

/* ------------------------------------------------------------------------- *
 * Repositories: what the workspace root holds, read-only
 * ------------------------------------------------------------------------- */

/** Session key of the worktree switch, next to `missions.tab`. */
export const REPOSITORIES_WORKTREES_KEY = 'missions.repositories.worktrees'

/**
 * Whether the session shows the linked worktrees.
 *
 * A worktree is a second checkout of a repository the list already holds, so
 * the resting state keeps it out of the way: only the exact `'1'` the switch
 * writes turns it on. A storage that is missing, foreign or throwing gives the
 * same default, never a view that cannot say what it shows.
 */
export function readWorktreesShown(storage) {
  try {
    return storage?.getItem?.(REPOSITORIES_WORKTREES_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Save the worktree switch for the session, or drop its key once hidden again.
 *
 * Session storage is the app's lifetime: the choice survives a view switch and
 * a reload, and closing the window clears it. An untouched session leaves no
 * key behind, like the tab and the filters.
 */
export function writeWorktreesShown(storage, shown) {
  if (!storage) {
    return
  }
  try {
    if (shown) {
      storage.setItem?.(REPOSITORIES_WORKTREES_KEY, '1')
    } else {
      storage.removeItem?.(REPOSITORIES_WORKTREES_KEY)
    }
  } catch { /* storage is optional */ }
}

/**
 * The scan's rows, newest commit first.
 *
 * The host already sorts them; the client sorts again because the widget is
 * the one that promises an order. A row with no commit goes last, and a tie is
 * broken by name so two scans of the same machine give the same list.
 */
export function sortRepositories(repositories = []) {
  return [...repositories].sort((left, right) => {
    const a = left?.lastCommit?.date ?? 0
    const b = right?.lastCommit?.date ?? 0
    if (a !== b) return b - a
    return String(left?.name ?? '').localeCompare(String(right?.name ?? ''))
  })
}

/** The branch a row shows: its name, or the commit a detached HEAD sits on. */
export function repositoryBranch(repository = {}) {
  if (repository.branch) return repository.branch
  if (repository.detached) return repository.head ? `detached @ ${repository.head}` : 'detached'
  return repository.error ? 'unreadable' : 'unknown'
}

/** A working tree in one label: clean, or how many files it moves. */
export function repositoryState(repository = {}) {
  if (repository.error) return { dirty: false, error: true, label: 'unreadable' }
  const dirty = Number(repository.dirty ?? 0)
  if (!Number.isFinite(dirty) || dirty <= 0) return { dirty: false, error: false, label: 'clean' }
  return { dirty: true, error: false, label: `${dirty} file${dirty === 1 ? '' : 's'}` }
}

/** The last commit of a row, or the sentence that says there is none. */
export function repositoryCommit(repository = {}) {
  if (repository.error) return ''
  const commit = repository.lastCommit
  if (!commit) return 'no commit yet'
  return commit.subject || commit.sha || ''
}

/** A bounded scan runs in about a second: one decimal is enough. */
export function scanDuration(durationMs) {
  const ms = Number(durationMs)
  if (!Number.isFinite(ms) || ms < 0) return ''
  return `${(ms / 1000).toFixed(1)} s`
}

/**
 * The head of the repositories view: how many repositories and worktrees, how
 * long the scan took, and how many repositories git refused — the total the
 * rows below have to match.
 *
 * The rows carry their kind, so the head separates the clones from the
 * worktrees instead of counting checkouts as repositories: it says the same
 * number as the tab badge. A scan that only carries its total (an older shape,
 * or a test fixture) keeps the line it always had.
 */
export function scanLabel(scan = {}) {
  const rows = Array.isArray(scan.repositories) ? scan.repositories : null
  const count = rows ? rows.filter((row) => row?.kind !== 'worktree').length : Number(scan.count ?? 0)
  const worktrees = rows ? rows.length - count : 0
  const duration = scanDuration(scan.durationMs)
  const errors = Array.isArray(scan.errors) ? scan.errors.length : 0
  return [
    `${count} ${count === 1 ? 'repository' : 'repositories'}`,
    worktrees ? `${worktrees} ${worktrees === 1 ? 'worktree' : 'worktrees'}` : null,
    duration ? `scanned in ${duration}` : null,
    errors ? `${errors} unreadable` : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Session key of the repositories bar, next to the worktrees switch. */
export const REPOSITORIES_FILTERS_KEY = 'missions.repositories.filters'

/** The working-tree states the repositories bar can select, in display order. */
export const REPOSITORY_FILTER_OPTIONS = Object.freeze(['clean', 'dirty', 'detached', 'unreadable'])

/** The name each working-tree state takes in the bar. */
export const REPOSITORY_FILTER_LABELS = Object.freeze({
  clean: 'Clean',
  dirty: 'Dirty',
  detached: 'Detached',
  unreadable: 'Unreadable',
})

/**
 * One flat snapshot of the repositories bar.
 *
 * The bar keeps a search text and a list of working-tree states; a state the
 * bar cannot select is dropped rather than trusted, and a single value read
 * from an older session is accepted as a list of one.
 */
export function repositoryFilterSnapshot({ query = '', state = null } = {}) {
  return {
    query: typeof query === 'string' ? query : '',
    state: keptChoices(state, REPOSITORY_FILTER_OPTIONS),
  }
}

/** Read a stored repositories bar back; anything unusable is the empty bar. */
export function parseRepositoryFilters(raw) {
  const empty = repositoryFilterSnapshot({})
  if (typeof raw !== 'string' || raw.trim() === '') {
    return empty
  }
  let stored
  try {
    stored = JSON.parse(raw)
  } catch {
    return empty
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    return empty
  }
  if (stored.query !== undefined && typeof stored.query !== 'string') {
    return empty
  }
  return repositoryFilterSnapshot({ query: stored.query, state: stored.state })
}

/** The repositories bar the session saved, or the empty bar. */
export function readRepositoryFilters(storage) {
  try {
    return parseRepositoryFilters(storage?.getItem?.(REPOSITORIES_FILTERS_KEY) ?? null)
  } catch {
    return repositoryFilterSnapshot({})
  }
}

/** True when the repositories bar holds a search text or a state. */
export function hasActiveRepositoryFilters(filters = {}) {
  const { query = '', state = null } = filters ?? {}
  return String(query).trim() !== '' || selectedValues(state).length > 0
}

/** Save the repositories bar, or drop its key once nothing is left. */
export function writeRepositoryFilters(storage, filters = {}) {
  if (!storage) {
    return
  }
  const snapshot = repositoryFilterSnapshot(filters)
  try {
    if (hasActiveRepositoryFilters(snapshot)) {
      storage.setItem?.(REPOSITORIES_FILTERS_KEY, JSON.stringify(snapshot))
    } else {
      storage.removeItem?.(REPOSITORIES_FILTERS_KEY)
    }
  } catch {
    // Storage is optional: a full quota is not a reason to fail the render.
  }
}

/**
 * How many rows of the displayed list answer each working-tree state.
 *
 * The states overlap on purpose: a detached and dirty repository answers Dirty
 * and Detached. A row git cannot read answers Unreadable — and Detached too
 * when the scan saw a detached HEAD before git refused — but its working tree
 * is not known, so it is neither clean nor dirty. The filter below asks the
 * same question, so the counts and the rows cannot disagree.
 */
export function repositoryFilterCounts(repositories = []) {
  const counts = { clean: 0, dirty: 0, detached: 0, unreadable: 0 }
  for (const repository of repositories) {
    const row = repository ?? {}
    if (row.error) {
      counts.unreadable += 1
    } else if (repositoryState(row).dirty) {
      counts.dirty += 1
    } else {
      counts.clean += 1
    }
    if (row.detached) {
      counts.detached += 1
    }
  }
  return counts
}

/** True when a row answers one of the selected working-tree states. */
function matchesRepositoryState(repository, states) {
  if (states.length === 0) {
    return true
  }
  const row = repository ?? {}
  return states.some((state) => {
    if (state === 'unreadable') {
      return Boolean(row.error)
    }
    if (state === 'detached') {
      return Boolean(row.detached)
    }
    if (row.error) {
      return false
    }
    return state === 'dirty' ? repositoryState(row).dirty : !repositoryState(row).dirty
  })
}

/**
 * Keep the repositories matching the free text and every selected state.
 *
 * The search reads the name, the branch the row shows and the subject of its
 * last commit — what the user sees — never the path. States combine with the
 * search, and the order of the rows is the list's own.
 */
export function filterRepositories(repositories = [], { query = '', state = null } = {}) {
  const needle = String(query ?? '').trim().toLowerCase()
  const states = selectedValues(state)
  return repositories.filter((repository) => {
    const row = repository ?? {}
    if (!matchesRepositoryState(row, states)) {
      return false
    }
    if (!needle) {
      return true
    }
    return [row.name, repositoryBranch(row), row.lastCommit?.subject ?? '']
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(needle))
  })
}

/**
 * "3 094 commits on main": the total a history page belongs to.
 *
 * The count is what the branch holds, not what the page shows — the number
 * that tells the reader "Show more" will end. Thousands are spaced, never
 * abbreviated: 3 094 is a fact, "3k" is a rumour.
 */
export function historyLabel(history = {}) {
  const total = Number(history.total)
  const branch = history.branch
  if (!Number.isFinite(total) || total < 0 || !branch) return ''
  const count = `${String(total).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} commit${total === 1 ? '' : 's'}`
  return `${count} on ${branch}`
}

/** The folder that carries a worktree: its last path segment. */
export function worktreeLabel(path) {
  const clean = String(path ?? '').replace(/[\\/]+$/, '')
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

// ---------------------------------------------------------------------------
// The outline: what a generic workbench asks a list of groups.
//
// The workbench knows no mission: it receives groups of rows, a query, and the
// renders it draws with. Everything that decides *what is a result* lives here,
// so it is testable without a DOM: normalisation, the matcher (key, title, then
// checklist line), the numeric shortcut (`206` finds `MIS-206`), the anchor
// cap, and the counts. Each count carries its own unit — a mission, a checklist
// line, an epic, an action — and the labels never add two units together.
// ---------------------------------------------------------------------------

/** Checklist lines an outline row shows before it prints its `+N`. */
export const OUTLINE_ANCHORS = 2

/** At most this many actions are offered for one query. */
export const OUTLINE_ACTIONS = 3

/**
 * Normalised query: no case, no accent, no padding.
 *
 * The same form is used on the rows, so a query typed in lower case finds a
 * title written in upper case, and `declare` finds `Déclarer`.
 */
export function outlineQuery(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function outlineHas(text, needle) {
  if (!needle) return false
  return outlineQuery(text).includes(needle)
}

/**
 * A key matched by a number: `206` finds `MIS-206`, never `MIS-2060`.
 *
 * A query that is only digits is read as the number a key carries, so the
 * three digits typed from memory are enough — the tracker prefix is not.
 */
function outlineKeyHit(key, needle) {
  if (outlineHas(key, needle)) return true
  if (!/^\d+$/.test(needle)) return false
  const digits = String(key ?? '').replace(/\D/g, '')
  return digits !== '' && digits === needle
}

const EPIC_SEPARATOR = ' · '

/**
 * The key and the title a tracker composes into a mission's epic value.
 *
 * Both adapters write `KEY · Title`. The value splits at the first separator,
 * so a title that carries one stays whole; a value without one is a key alone,
 * and a blank one has neither.
 */
export function epicParts(epic) {
  const text = keptText(epic)
  if (text === null) return { key: '', title: '' }
  const at = text.indexOf(EPIC_SEPARATOR)
  if (at === -1) return { key: text, title: '' }
  return { key: text.slice(0, at).trim(), title: text.slice(at + EPIC_SEPARATOR.length).trim() }
}

/**
 * The matcher: groups in, ranked results and visible groups out.
 *
 * Within a group the order is the order of the families: a key or title match
 * first, a checklist match after it. An epic whose label matches is shown with
 * all its missions — they are the context of the result, not results of their
 * own, so they never enter the mission count.
 */
export function matchOutline(groups = [], query = '') {
  const needle = outlineQuery(query)
  const out = []
  const counts = { mission: 0, checklist: 0, epic: 0 }
  const matches = []
  let total = 0

  for (const group of groups) {
    const id = group.id === null || group.id === undefined ? '' : String(group.id)
    const label = String(group.label ?? id)
    const source = group.rows ?? []
    total += source.length
    const epicHit = needle !== '' && (outlineHas(label, needle) || (id !== '' && outlineHas(id, needle)))
    if (epicHit) counts.epic += 1

    const hit = []
    const missed = []
    for (const row of source) {
      const key = String(row.key ?? row.id ?? '')
      const title = String(row.title ?? '')
      if (needle === '' || outlineKeyHit(key, needle) || outlineHas(title, needle)) {
        hit.push({ row, kind: 'mission', anchors: [], hidden: 0 })
        if (needle !== '') counts.mission += 1
        continue
      }
      const anchors = (row.lines ?? []).filter((line) => outlineHas(line?.text, needle))
      if (needle !== '' && anchors.length > 0) {
        const shown = anchors.slice(0, OUTLINE_ANCHORS)
        hit.push({ row, kind: 'checklist', anchors: shown, hidden: anchors.length - shown.length })
        counts.checklist += 1
        continue
      }
      if (epicHit) missed.push({ row, kind: 'context', anchors: [], hidden: 0 })
    }

    const rows = epicHit ? [...hit, ...missed] : hit
    if (rows.length === 0) continue

    for (const entry of hit) {
      matches.push({
        kind: entry.kind,
        id: String(entry.row.key ?? entry.row.id ?? ''),
        groupId: id,
        title: String(entry.row.title ?? ''),
        anchors: entry.anchors,
        hidden: entry.hidden,
        open: source.length,
      })
    }
    if (epicHit) {
      matches.push({ kind: 'epic', id, groupId: id, title: label, anchors: [], hidden: 0, open: source.length })
    }

    out.push({ id, label, epic: epicHit, open: source.length, rows })
  }

  // Ranked across groups: every mission match, then checklists, then epics.
  // The tree keeps its group order; this list is what the counts and the
  // tests read, and the order is the one the field promises.
  matches.sort((left, right) => outlineRank(left.kind) - outlineRank(right.kind))

  return {
    query: needle,
    groups: out,
    counts,
    total: { missions: total },
    matches,
  }
}

function outlineRank(kind) {
  if (kind === 'mission') return 0
  if (kind === 'checklist') return 1
  if (kind === 'epic') return 2
  return 3
}

/**
 * Actions that match the query, at most `limit`, never shown at rest.
 *
 * An action is searched by its label and by its keywords: `declare` is a
 * keyword of both declaration gestures, so the query offers two ways in.
 */
export function matchActions(actions = [], query = '', { limit = OUTLINE_ACTIONS } = {}) {
  const needle = outlineQuery(query)
  if (needle === '') return []
  return actions
    .filter((action) => {
      if (outlineHas(action.label, needle)) return true
      return (action.keywords ?? []).some((keyword) => outlineHas(keyword, needle))
    })
    .slice(0, limit)
}

/**
 * The keyboard's one list: the actions, then the visible missions.
 *
 * The same order the list shows, flattened — the cursor moves on this list, so
 * the arrows never disagree with the eye. Each entry carries a stable id, so a
 * query that keeps an entry keeps the selection with it.
 */
export function outlineEntries(result = {}, actions = []) {
  const entries = actions.map((action) => ({ id: `action:${action.id}`, kind: 'action', action }))
  for (const group of result.groups ?? []) {
    for (const entry of group.rows ?? []) {
      entries.push({
        id: `mission:${entry.row.key ?? entry.row.id}`,
        kind: 'mission',
        row: entry.row,
        anchors: entry.anchors ?? [],
        hidden: entry.hidden ?? 0,
        group,
      })
    }
  }
  return entries
}

/**
 * The field's count: one label per unit, never a total.
 *
 * With no query it says the size of the list; with one it says the family that
 * answered (`1 of 12`, then `1 action`, then `1 epic`), and `esc` only when
 * there is something to erase. `2 missions · 1 action` is two counts, not
 * three results — the sum is never computed, let alone shown.
 */
export function outlineCount(result = {}, { esc = false, actions = 0 } = {}) {
  const counts = result.counts ?? {}
  const total = result.total?.missions ?? 0
  const query = result.query ?? ''
  const parts = []
  if (query === '') {
    parts.push(`${total} mission${total === 1 ? '' : 's'}`)
  } else {
    // A checklist line surfaces its mission: the two families are one count of
    // missions here, and the unit never becomes "lines".
    const found = (counts.mission ?? 0) + (counts.checklist ?? 0)
    if (total > 0) parts.push(`${found} of ${total}`)
    if (actions) parts.push(`${actions} action${actions === 1 ? '' : 's'}`)
    if (counts.epic) parts.push(`${counts.epic} epic${counts.epic === 1 ? '' : 's'}`)
    if (parts.length === 0) parts.push('no match')
    if (esc) parts.push('esc')
  }
  return parts.join(' · ')
}

/** The one family that answered: what `search.family` counts. */
export function outlineFamily(result = {}, actions = 0) {
  const counts = result.counts ?? {}
  // An offered action is a gesture, not a result: it names the family only
  // when nothing in the outline answered.
  if (counts.mission > 0) return 'mission'
  if (counts.checklist > 0) return 'checklist'
  if (counts.epic > 0) return 'epic'
  if (actions > 0) return 'action'
  return 'none'
}

/** A count of a lot, in its own unit: the epic row says `4 open`. */
export function outlineOpen(count) {
  const open = Number(count)
  return `${Number.isFinite(open) && open > 0 ? open : 0} open`
}

/**
 * The length of a query as a bucket, never as the text.
 *
 * The gesture counted is "a search of this size", not what was looked for: the
 * query itself may hold a key, a name, or an internal word that does not
 * belong in a usage file.
 */
export function searchBucket(value) {
  const length = String(value ?? '').trim().length
  if (length === 0) return '0'
  if (length === 1) return '1'
  if (length <= 3) return '2-3'
  if (length <= 7) return '4-7'
  return '8+'
}

/**
 * A title cut on a word boundary, with an ellipsis.
 *
 * The tree gives one line to a title; a cut in the middle of a word reads as a
 * different word. The renderer hands the short form to CSS, which keeps its own
 * ellipsis for the width the layout leaves.
 */
export function clipTitle(title, limit = 64) {
  const text = String(title ?? '')
  if (text.length <= limit) return text
  const cut = text.slice(0, limit)
  const space = cut.lastIndexOf(' ')
  const kept = space > limit * 0.6 ? cut.slice(0, space) : cut
  return `${kept.replace(/\s+$/, '')}…`
}

/**
 * Usage tally: the gestures the panel counts, and the verdict a count deserves.
 *
 * The registry is shared by both halves: the host refuses an element this list
 * does not declare, and the panel counts only what it names. A new gesture is
 * one line here, one `track()` call where the gesture happens — nowhere else.
 *
 * Ids are dotted by domain (`filter.state`) so a family reads at a glance, and
 * every label is a sentence the Usage tab can show as it is.
 */
export const USAGE_ELEMENTS = Object.freeze([
  // Tabs
  { id: 'tab.dashboard', label: 'Dashboard tab', section: 'Tabs' },
  { id: 'tab.missions', label: 'Missions tab', section: 'Tabs' },
  { id: 'tab.done', label: 'Done tab', section: 'Tabs' },
  { id: 'tab.tasks', label: 'Tasks tab', section: 'Tabs' },
  { id: 'tab.repositories', label: 'Repositories tab', section: 'Tabs' },
  { id: 'tab.workflows', label: 'Workflows tab', section: 'Tabs' },
  { id: 'tab.usage', label: 'Usage tab', section: 'Tabs' },
  { id: 'tab.playbook', label: 'Playbook tab', section: 'Tabs' },

  // Mission list
  { id: 'filter.search', label: 'Search the list', section: 'Mission list' },
  { id: 'filter.state', label: 'Filter by state', section: 'Mission list' },
  { id: 'filter.type', label: 'Filter by type', section: 'Mission list' },
  { id: 'filter.epic', label: 'Filter by epic', section: 'Mission list' },
  { id: 'filter.project', label: 'Filter by repository', section: 'Mission list' },
  { id: 'filter.priority', label: 'Filter by priority', section: 'Mission list' },
  { id: 'filter.missing', label: 'Show the missing ones', section: 'Mission list' },
  { id: 'filter.clear', label: 'Clear the filter bar', section: 'Mission list' },
  { id: 'list.refresh', label: 'Refresh the list', section: 'Mission list' },
  { id: 'list.retry', label: 'Retry a failed read', section: 'Mission list' },
  // What decides in the outline: the size of a query (a bucket, never the
  // text), the family that answered, and what the preview is showing.
  { id: 'search.q', label: 'Search the outline (length)', section: 'Mission list' },
  { id: 'search.family', label: 'What a search answered (family)', section: 'Mission list' },
  { id: 'preview.kind', label: 'Preview what the cursor points at', section: 'Mission list' },
  { id: 'mission.open', label: 'Open a mission', section: 'Mission list' },
  { id: 'dashboard.view-all', label: 'Follow a widget', section: 'Mission list' },
  // The list's batch gesture: the whole Done perimeter in one confirm, so its
  // count says which list people reach for it from.
  { id: 'mission.archive.batch', label: 'Archive the filtered missions', section: 'Mission list' },

  // Mission drawer
  { id: 'mission.tab.details', label: 'Details section', section: 'Mission drawer' },
  { id: 'mission.tab.journal', label: 'Journal section', section: 'Mission drawer' },
  { id: 'mission.tab.checklist', label: 'Checklist section', section: 'Mission drawer' },
  { id: 'mission.priority', label: 'Change the priority', section: 'Mission drawer' },
  { id: 'mission.points', label: 'Change the estimation', section: 'Mission drawer' },
  { id: 'mission.block', label: 'Block or unblock a mission', section: 'Mission drawer' },
  { id: 'mission.pin', label: 'Pin or unpin a mission', section: 'Mission drawer' },
  { id: 'mission.action', label: 'Use the mission action bar', section: 'Mission drawer' },
  { id: 'mission.action.more', label: 'Use a rare mission action', section: 'Mission drawer' },
  { id: 'mission.declare', label: 'Declare branch and base', section: 'Mission drawer' },
  { id: 'mission.open-tracker', label: 'Open the ticket on the tracker', section: 'Mission drawer' },
  { id: 'mission.close-checkout', label: 'Close the local checkout', section: 'Mission drawer' },
  { id: 'mission.archive', label: 'Archive the mission folder', section: 'Mission drawer' },
  { id: 'mission.tolgee', label: 'Import the diff into Tolgee', section: 'Mission drawer' },
  { id: 'mission.session', label: 'Start the mission session', section: 'Mission drawer' },
  { id: 'mission.blind-review', label: 'Start the blind review', section: 'Mission drawer' },
  { id: 'mission.feedback-session', label: 'Start the review session', section: 'Mission drawer' },
  { id: 'mission.split-session', label: 'Split the mission PR into several', section: 'Mission drawer' },
  { id: 'mission.validation-session', label: 'Validate the mission', section: 'Mission drawer' },

  // Repositories
  { id: 'repository.open', label: 'Open a repository', section: 'Repositories' },
  { id: 'repository.push', label: 'Push a worktree branch to its remote', section: 'Repositories' },
  { id: 'repository.adopt', label: 'Bring a worktree into the main checkout', section: 'Repositories' },
  { id: 'repository.remove', label: 'Remove a worktree checkout', section: 'Repositories' },
  { id: 'repository.kind', label: 'Show a kind of repository', section: 'Repositories' },
  { id: 'repository.action', label: 'Use a worktree action', section: 'Repositories' },
  { id: 'repository.cleanup', label: 'Clean up the merged worktrees', section: 'Repositories' },
  { id: 'repository.tab.details', label: 'Details section', section: 'Repositories' },
  { id: 'repository.tab.history', label: 'History section', section: 'Repositories' },
  { id: 'repository.branch', label: 'Read another branch', section: 'Repositories' },
  { id: 'repository.more', label: 'Show more commits', section: 'Repositories' },
  { id: 'repository.resolve', label: 'Resolve the current branch conflicts', section: 'Repositories' },
  { id: 'repository.squash', label: 'Squash the mission branch into one commit', section: 'Repositories' },

  // Workflows
  { id: 'workflow.step', label: 'Change the step', section: 'Workflows' },
  { id: 'workflow.save', label: 'Save the model', section: 'Workflows' },
  { id: 'workflow.reload', label: 'Reload the model', section: 'Workflows' },
  { id: 'workflow.gesture.add', label: 'Add a gesture', section: 'Workflows' },
  { id: 'workflow.gesture.remove', label: 'Remove a gesture', section: 'Workflows' },
  { id: 'workflow.arc.add', label: 'Add an arc', section: 'Workflows' },
  { id: 'workflow.arc.update', label: 'Update an arc', section: 'Workflows' },
  { id: 'workflow.arc.remove', label: 'Remove an arc', section: 'Workflows' },

  // Panel
  { id: 'action.theme', label: 'Switch the theme', section: 'Panel' },
])

/** How many distinct details one element keeps, and how long one may be. */
export const USAGE_MAX_VALUES = 32
export const USAGE_MAX_DETAIL = 64

// The verdicts are indices, never orders: they say where to look, and the tab
// prints the numbers they were read from. The gate keeps a novelty from being
// condemned before anyone had a chance to use it; past the gate, a gesture no
// one touches is a candidate to delete, and a gesture used often the one worth
// investing in.
export const USAGE_GATE_DAYS = 7
export const USAGE_GATE_EVENTS = 20
export const USAGE_STALE_DAYS = 30
export const USAGE_IMPROVE_COUNT = 2
export const USAGE_GROW_COUNT = 15
export const USAGE_GROW_SHARE = 0.1

/** What each verdict means, in the words the Usage tab shows. */
export const USAGE_VERDICTS = Object.freeze({
  grow: { label: 'Grow', note: 'Used often — the most worth investing in.' },
  keep: { label: 'Keep', note: 'Used regularly — leave it as it is.' },
  improve: { label: 'Improve', note: 'Little used, or left behind — make it easier to find, or better.' },
  remove: { label: 'Remove', note: 'Never used since the tally started — a candidate to delete.' },
  none: { label: 'No verdict yet', note: 'The tally is too young to say anything yet.' },
})

/** The registry entry for an id, or null when the id is not declared. */
export function usageElement(id) {
  return USAGE_ELEMENTS.find((element) => element.id === id) ?? null
}

/** Whole days between an ISO stamp and `now`; Infinity when there is no stamp. */
function usageAgeDays(stamp, now) {
  const time = Date.parse(stamp ?? '')
  if (!Number.isFinite(time)) return Infinity
  const days = (now - time) / 86_400_000
  return days > 0 ? Math.floor(days) : 0
}

/** A count as a whole number, whatever the file holds. */
function usageCount(value) {
  const count = Number(value)
  if (!Number.isFinite(count) || count <= 0) return 0
  return Math.floor(count)
}

/** An ISO stamp the file may hold, or null. */
function usageStamp(value) {
  if (typeof value !== 'string' || value === '') return null
  return Number.isFinite(Date.parse(value)) ? value : null
}

/** The stored element map, whether the record or the map itself is handed in. */
function usageElements(usage) {
  if (usage && typeof usage === 'object' && usage.elements && typeof usage.elements === 'object') return usage.elements
  return {}
}

/**
 * The observation gate: both halves of it count.
 *
 * A week and twenty gestures, and only then does a count say anything about a
 * gesture — a feature nobody has had time to meet is not a feature nobody
 * wants. The two numbers are read as "and", not "or": twenty gestures in two
 * days on one tab is not a week of use.
 */
export function usageGate(usage, now = Date.now()) {
  const elements = usageElements(usage)
  const events = Object.values(elements).reduce((sum, record) => sum + usageCount(record?.count), 0)
  const startedAt = usageStamp(usage?.startedAt)
  const days = startedAt === null ? 0 : usageAgeDays(startedAt, now)
  return {
    startedAt,
    updatedAt: usageStamp(usage?.updatedAt),
    events,
    days,
    open: startedAt !== null && days >= USAGE_GATE_DAYS && events >= USAGE_GATE_EVENTS,
  }
}

/**
 * The verdict one element earns.
 *
 * The order is the ticket's, and it is the whole of the reading: below the gate
 * nothing is said; past it, silence comes before the count (a gesture left
 * behind is a candidate to delete whatever its past), then the thin counts, and
 * only then the two ways of being used a lot — a count, or a share of every
 * gesture the panel has seen.
 */
export function usageVerdict(row = {}, context = {}) {
  const now = context.now ?? Date.now()
  const total = Number.isFinite(context.total) ? context.total : 0
  const count = usageCount(row.count)
  const gate = usageGate(context.usage ?? { startedAt: context.startedAt, elements: context.elements }, now)
  if (!gate.open) return 'none'
  if (count === 0) return 'remove'
  if (usageAgeDays(usageStamp(row.lastUsed ?? row.last), now) > USAGE_STALE_DAYS) return 'improve'
  if (count <= USAGE_IMPROVE_COUNT) return 'improve'
  if (count >= USAGE_GROW_COUNT || (total > 0 && count / total >= USAGE_GROW_SHARE)) return 'grow'
  return 'keep'
}

/** The sentence the report prints under a verdict, numbers included. */
function usageReason({ count, lastUsed, verdict }, now) {
  if (verdict === 'none') return USAGE_VERDICTS.none.note
  if (verdict === 'remove') return 'Never used since the tally opened.'
  const gestures = `${count} gesture${count === 1 ? '' : 's'}`
  if (verdict === 'improve') {
    const idle = usageAgeDays(lastUsed, now)
    return Number.isFinite(idle) && idle > USAGE_STALE_DAYS ? `${gestures}, nothing for ${idle} days.` : `${gestures} — rarely used.`
  }
  if (verdict === 'grow') return `${gestures} — the most used.`
  return `${gestures}, a routine.`
}

/**
 * The distinct details of one element, most used first.
 *
 * A detail that does not fit is dropped rather than shortened: an empty one, a
 * control character or more than `USAGE_MAX_DETAIL` characters means a file
 * edited by hand, and the report stays readable anyway.
 */
function usageDetails(record, limit = USAGE_MAX_VALUES) {
  const stored = record?.values
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return []
  return Object.entries(stored)
    .filter(([detail]) => typeof detail === 'string' && detail !== '')
    .filter(([detail]) => detail.length <= USAGE_MAX_DETAIL && !/[\u0000-\u001f\u007f]/.test(detail))
    .map(([detail, count]) => ({ detail, count: usageCount(count) }))
    .sort((left, right) => right.count - left.count || left.detail.localeCompare(right.detail))
    .slice(0, limit)
}

/**
 * Everything the Usage tab shows, computed from one stored tally.
 *
 * Pure and total: a missing file, a broken record and an id that left the
 * registry all produce a report rather than an error — the tab's job is to say
 * what the panel has seen, not to refuse to speak. The sections keep the
 * registry's order and each one ranks its rows by count, so the same tally
 * always reads the same way. `retired` keeps the counts of ids this build no
 * longer declares, and they still count in the total: a gesture removed from
 * the panel is not a gesture that never happened.
 */
export function usageReport(usage, now = Date.now()) {
  const stored = usageElements(usage)
  const gate = usageGate(usage, now)
  const total = Object.values(stored).reduce((sum, record) => sum + usageCount(record?.count), 0)
  const context = { now, total, usage }

  const rows = USAGE_ELEMENTS.map((element) => {
    const record = stored[element.id]
    const count = usageCount(record?.count)
    const firstUsed = usageStamp(record?.firstUsed)
    const lastUsed = usageStamp(record?.lastUsed)
    const verdict = usageVerdict({ count, lastUsed }, context)
    return {
      id: element.id,
      label: element.label,
      section: element.section,
      count,
      firstUsed,
      lastUsed,
      verdict,
      verdictLabel: USAGE_VERDICTS[verdict].label,
      reason: usageReason({ count, lastUsed, verdict }, now),
      details: usageDetails(record),
    }
  })

  const ranked = rows.filter((row) => row.count > 0).sort((left, right) => right.count - left.count)
  const sectionOrder = [...new Set(USAGE_ELEMENTS.map((element) => element.section))]
  const sections = sectionOrder
    .map((title) => ({
      title,
      rows: rows
        .filter((row) => row.section === title && row.count > 0)
        .sort((left, right) => right.count - left.count),
    }))
    .filter((section) => section.rows.length > 0)

  const declared = new Set(USAGE_ELEMENTS.map((element) => element.id))
  const retired = Object.entries(stored)
    .filter(([id]) => !declared.has(id))
    .map(([id, record]) => ({
      id,
      label: id,
      count: usageCount(record?.count),
      firstUsed: usageStamp(record?.firstUsed),
      lastUsed: usageStamp(record?.lastUsed),
      details: usageDetails(record),
    }))
    .filter((row) => row.count > 0)
    .sort((left, right) => right.count - left.count || left.id.localeCompare(right.id))

  return {
    broken: usage?.broken === true,
    total,
    startedAt: gate.startedAt,
    updatedAt: gate.updatedAt,
    days: gate.days,
    gate,
    rows,
    ranked,
    top: ranked.slice(0, 5),
    sections,
    idle: rows.filter((row) => row.count === 0),
    retired,
  }
}

/** Distance between the trigger and its tooltip, in pixels. */
export const TIP_GAP = 8

/** Smallest distance the tooltip keeps from the panel's edges. */
export const TIP_MARGIN = 6

/**
 * Where the panel's one tooltip sits, from the boxes it has to live between.
 *
 * Pure on purpose: the placement is what breaks in silence — a bubble half
 * outside the panel, or one stuck behind its own trigger — and a real layout's
 * boxes cannot be built in a test. The tooltip opens above the trigger when the
 * panel leaves the room, below otherwise, then centres on the trigger and is
 * pulled back inside the panel's edges.
 *
 * Boxes are `DOMRect`-shaped (`top`, `left`, `width`, `height`); the answer is
 * relative to the panel, ready for `position: absolute`.
 */
export function placeTooltip(trigger, panel, tip, gap = TIP_GAP) {
  const above = trigger.top - panel.top - tip.height - gap
  const below = trigger.top - panel.top + trigger.height + gap
  const side = above >= TIP_MARGIN ? 'top' : 'bottom'
  const wanted = side === 'top' ? above : below
  // A tooltip wider or taller than the panel cannot be centred: the clamp
  // stops at the margin instead of inverting.
  const rightmost = Math.max(TIP_MARGIN, panel.width - tip.width - TIP_MARGIN)
  const lowest = Math.max(TIP_MARGIN, panel.height - tip.height - TIP_MARGIN)
  const centred = trigger.left - panel.left + (trigger.width - tip.width) / 2

  return {
    top: Math.min(Math.max(wanted, TIP_MARGIN), lowest),
    left: Math.min(Math.max(centred, TIP_MARGIN), rightmost),
    side,
  }
}

/** A task's reference in the list and the drawer: `#<id>`. */
export function taskRef(task) {
  return `#${task?.id ?? ''}`
}

/**
 * The tasks a query keeps: a number is a reference, the rest is read in the
 * title and the description.
 *
 * `12` and `#12` both find `#12` and never `#112`: a numeric query is the id
 * itself, not a substring of a longer one. Everything else is matched without
 * case or accent, like the outline's query. The order the store returned holds,
 * so the open tasks stay ahead of the done ones under a query too.
 */
export function filterTasks(tasks = [], query = '') {
  const needle = outlineQuery(query)
  if (needle === '') {
    return tasks
  }
  const digits = needle.startsWith('#') ? needle.slice(1) : needle
  if (/^\d+$/.test(digits)) {
    return tasks.filter((task) => String(task?.id ?? '') === digits)
  }
  return tasks.filter((task) => outlineHas(task?.title, needle) || outlineHas(task?.description, needle))
}

/**
 * The prompt a task's row sends: what the task is, and the fact that it has no
 * ticket and no mission.
 *
 * A personal task lives in `missions/tasks.yml` on this machine alone: the
 * panel is the only writer, and the task never records that a session opened
 * it. The session reads the task, works, and writes no tracker — so the prompt
 * asks for no store write either. The guardrail closes like every other
 * session's: no merge, no write on `main`.
 */
export function taskSessionPrompt(task = {}) {
  const title = String(task.title ?? '').trim()
  const description = typeof task.description === 'string' && task.description.trim() !== ''
    ? task.description.trim()
    : null
  const priority = typeof task.priority === 'string' && task.priority !== '' ? task.priority : null
  const due = typeof task.due === 'string' && task.due !== '' ? task.due : null
  const state = task.done === true ? 'terminée' : 'ouverte'
  return [
    `Travaille sur la tâche personnelle « ${title} ».`,
    '',
    description === null ? 'Description : aucune.' : `Description :\n${description}`,
    '',
    priority === null ? 'Priorité : aucune.' : `Priorité : ${priority}.`,
    `Échéance : ${due ?? 'aucune'}.`,
    `État : ${state}.`,
    '',
    'Cette tâche n’a ni ticket ni mission : elle vit dans `missions/tasks.yml`, sur ce poste seulement. Le panneau seul écrit ce fichier — ne l’écris pas, et n’écris rien vers un tracker.',
    '',
    'Garde-fou : tu ne merges jamais la PR et tu n’écris jamais sur main — le merge et la fermeture du ticket sont les gestes du demandeur, même s’il te le demande.',
  ].join('\n')
}
