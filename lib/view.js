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
 * within the dimension). Dimensions combine with AND, and with the search: a
 * dimension opens on several values at once. The search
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
 * tab is the first one: the missions list.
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
 * falling back to the resting tab. Any other unknown value falls back like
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
 * Every step of the path has a page, the workspace one has too: the stored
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
    return Boolean(row.upstream) && row.tracking === true
      && Number.isFinite(dirty) && dirty === 0 && Number.isFinite(ahead) && ahead === 0
  })
}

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
 * step session but not this one: the drawer opens it precisely in framing,
 * before the branch exists.
 */
export function freeSessionBlocker(mission = {}) {
  if (mission.state === 'done') return 'mission is done: a closed mission plays no session'
  return null
}

/**
 * The workflow step a mission is in, from its state label.
 *
 * The session prompt used to announce the whole chain (framing → execution →
 * review → closure), which invited one session to run several steps. A session
 * plays the step its ticket is in; `ready` and `in-progress` are both
 * execution (the review sends work back to `in-progress`), and `done` has no
 * session at all.
 */
export const STEP_BY_STATE = {
  'to-refine': 'framing',
  ready: 'execution',
  'in-progress': 'execution',
  'in-review': 'review',
  'ready-for-prod': 'closure',
}

/**
 * What a session does in each step, and when it stops.
 *
 * The brief is one sentence on purpose: it says the step and its exit, so the
 * session hands back instead of running the next step in the same context.
 */
export const STEP_BRIEFS = {
  framing:
    'You only do the framing: the brief in the ticket template, the branch and base declared, the journal and checklist opened; at the end, the ticket goes to ready and you stop.',
  'execution':
    'You only do the execution: start from the framing brief read on the ticket — acceptance criteria and plan — then open the branch from the base, work in small commits, run the targeted tests of your change during the session and the full suite once before the PR, open the PR toward the base with `Closes #N`, keep the journal and the checklist up to date; the internal blind review of the diff replays without a maximum number of passes: each refusal sends back to the fixes then to a fresh reading, and it stops when the reading validates; if a finding comes back identical, record the residual finding in the ticket and the journal — finding, targeted criterion, missing proof — and end in in-review; if a choice is missing, keep the least risky interpretation and record it in the ticket and the journal, then continue; if it validates, the ticket goes to in-review and you stop.',
  review:
    'You only do the review: the review of the diff is your colleagues\' and happened during execution; you record their validation on each PR (`gh pr view --json reviewDecision,reviews,comments`), citing the verdict and its date, you write the dated decision in the ticket, you set the ready-for-prod label and you stop; without a cited validation, you name the PR that lacks it and you do not move the labels.',
  'closure':
    'You only do the closure: prepare the delivery (PR approved, every criterion proven) and hand back; the requester merges, closes the ticket and deletes the branch, and you only record on their explicit word.',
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
  const places = pairs.map(({ branch, base }) => `${branch} on ${base}`).join(', ')
  return `\n\nThe mission is split into ${pairs.length} stacked PRs: ${places}. Each pair has its PR: the review, the feedback and the closure read every PR, not only the first; the review only sets ready-for-prod when each one is validated, naming the one that is missing.`
}

/** The folder holding the playbook, versioned with the method. */
export const PLAYBOOK_DIR = 'playbook'

const MISSIONS_REPO = 'missions'

/**
 * The playbook page of each step, relative to `playbook/`.
 *
 * The table is explicit on purpose: `execution` → `execution.md` and
 * `review` → `review.md` cannot be derived from the step name. This is the
 * contract `playbook/README.md` documents, and the page the session prompt
 * names — never its content.
 */
export const PLAYBOOK_STEP_FILES = {
  framing: 'framing.md',
  'execution': 'execution.md',
  review: 'review.md',
  'closure': 'closure.md',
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
  return page ? `Playbook to read: ${page}.` : null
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
    return `Open the ticket first: ${url ?? '(link unavailable)'} — through the tracker CLI, never the HTML page (truncated).`
  }
  const { owner, repo, number } = issue
  // The validation also reads the ticket's own metadata (author, dates); a step
  // session does not need them, and its prompt stays what it was.
  const fields = metadata
    ? 'number,title,state,body,labels,milestone,assignees,author,createdAt,updatedAt,comments'
    : 'number,title,state,body,labels,milestone,assignees,comments'
  return `Read the ticket first with the CLI, never its HTML page (truncated):\ngh issue view ${number} -R ${owner}/${repo} --json ${fields}`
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
  return `Read the ticket first through the panel route, never its HTML page (truncated):\ncurl -sS "$DSH_WEB_URL/missions/api/ticket?key=${key}"`
}

/**
 * The writes a validation session may make after the requester's accord, per
 * tracker. GitHub keeps `gh`; Jira goes through the panel's routes, one targeted
 * correction per validated line so the rest of the ADF stays intact.
 */
export function validationWritesBlock(mission = {}) {
  if (mission.tracker === 'jira') {
    return 'Writes after agreement, Jira:\n'
      + '- reread the ticket (the command above) for its `updated`; each targeted correction cites it;\n'
      + '- validated passage: `curl -sS -X POST "$DSH_WEB_URL/missions/api/ticket/body" -H \'content-type: application/json\' --data-binary @- <<\'JSON\'` — then, on standard input, the JSON line `{"key":"' + mission.key + '","expectedUpdated":"<updated>","find":"<exact passage>","replace":"<correction>"}` and the delimiter `JSON`;\n'
      + '  (the `find` is exact and fits in a single text node: the route answers 422 when it is missing or ambiguous, 409 when the ticket changed);\n'
      + '- dated comment: same route `/missions/api/ticket/comment` with `{"key":"' + mission.key + '","text":"..."}`, the same way on standard input.'
  }
  const issue = githubIssueRef(mission.url)
  const ref = issue ? `${issue.number} -R ${issue.owner}/${issue.repo}` : '<number> -R <owner>/<repo>'
  return 'Writes after agreement, GitHub:\n'
    + `- body: \`gh issue edit ${ref} --body-file -\` — reread the ticket just before, then paste the corrected body on standard input, ended by the delimiter;\n`
    + `- dated comment: \`gh issue comment ${ref} --body-file -\` — same standard input.`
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
    ? `Current step: ${step} (status ${mission.state}).`
    : `Current step: to be determined (status ${mission.state ?? 'unknown'}).`
  const places = pairs.length > 1
    ? `Branches: ${pairs.map(({ branch, base }) => `${branch} on ${base}`).join(', ')}.`
    : `Branch: ${mission.branch}; base: ${mission.base}.`
  return `Work on mission ${mission.key} — ${mission.title}.\n\n${ticketReadLine(mission.url)}\n${stepLine} ${brief}\n\nEach step plays in a new session: at the end of this one, stop; the next step will be a new session.${blocker === null ? `\n\n${places}${extra}` : ''}${playbookLine ? `\n\n${playbookLine}` : ''}${journalPath ? `\n\nMission journal: ${journalPath} — keep it up to date at every step.` : ''}${checklistPath ? `\n\nMission checklist: ${checklistPath} — tick every point with its proof.` : ''}\n\nGuardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester's gestures, even if they ask you to.`
}

/**
 * The prompt of the step session, taken verbatim from the drawer's old inline
 * string: the button, its label and its tests predate the extraction, and the
 * string is what they pin.
 */
export function missionSessionPrompt(mission = {}) {
  const step = missionStep(mission)
  const stepBrief =
    STEP_BRIEFS[step] ?? 'Read the ticket and the workflow before acting: this status does not say which step to play.'
  const worktree = step === 'execution' ? missionWorktreeLine(mission) : null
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
 * mission's worktree, so the commands are named. `<branch>` is replaced with
 * the mission's declared branch in `feedbackSessionPrompt`; the other
 * placeholders stay — the session resolves them from the PR it found.
 */
export const FEEDBACK_BRIEF =
  'You only do the PR feedback: find the PR of the branch with `gh pr list --head <branch> --state all` (if it returns nothing, say so and stop), then follow these five times in this order, for every repository. 1. Gather the feedback: the PR reviews and comments (`gh pr view <n> --json reviews,comments`), its inline discussion threads (`gh api repos/<owner>/<repo>/pulls/<n>/comments`), those of CodeRabbit and SonarQube, the CI (`gh pr checks <n>`) and the ticket itself (read with the CLI, comments included). 2. Look for the solution of each remark and classify it without widening the scope: fix / change the ticket / answer / out of scope. 3. Fix what can be fixed, in the mission worktree, on the branch — without commit, without push and without any answer. 4. Present the numbered list, one remark per line — file:line when it has one, finding, source, proposed solution, expected gesture —, then stop and wait for the requester\'s explicit validation, line by line: you only resume, in this same session, on their validation — no line goes out before they validated it, a refused line stays out of publication, and the list is presented again with what remains. 5. After the validation only, and for the validated lines only: one commit per subject (`<KEY>: <imperative>`), the push on the branch, an answer in each thread without resolving any — even fixed, it is the reviewer, and the reviewer alone, who closes their thread —, a remark without a thread (SonarQube, CI) is answered in the PR conversation or not at all, and the journal and the checklist are updated with the proofs. You do not merge the PR, you do not write on main, you do not touch the labels, you do not close the ticket and you stop after the validated publication.'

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
          'find the PR of the branch with `gh pr list --head <branch> --state all` (if it returns nothing, say so and stop)',
          'find the stack PRs with `gh pr list --head <branch> --state all`, once per branch of the `branches` list (if one returns nothing, say so and stop)',
        )
        .replace(
          'Fix what can be fixed, in the mission worktree, on the branch — without commit, without push',
          'Fix what can be fixed, in the mission worktree, on the branch of the PR at hand — without commit, without push',
        )
        .replace(
          'one remark per line — file:line when it has one, finding, source, proposed solution, expected gesture',
          'one remark per line — PR and branch, file:line when it has one, finding, source, proposed solution, expected gesture',
        )
        .replace(
          'the push on the branch',
          'the push of each branch at hand once its lines are validated',
        )
    : FEEDBACK_BRIEF.replace('<branch>', String(mission.branch ?? ''))
  const repoLine = mission.repo ? `\nProject repository: ${mission.repo}.` : ''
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
  'You only do the PR split: find the PR of the branch with `gh pr list --head <branch> --state all` (if it returns nothing, say so and stop), read its commits since the mission base (`git log --oneline <base>..<branch>`), propose a split into parts with, for each, the cut commit that ends it, and wait for an explicit confirmation before any gesture. Then create each part branch at the existing cut commit (`git branch <part> <commit>`), without a new commit and without force-push: the first part starts from the mission base, each part k from part k-1, and the original branch stays the last part; push the branches, open one PR for each previous part (the first toward the mission base, each following toward the previous part), then retarget the original PR toward the previous part: it stays the PR of the last part; then write the `branches:` list through the route (`POST /missions/api/branches`, body `{ "key", "folder", "project", "branches" }`) — never by hand in `mission.yml` — and record the split in the Review section of the journal. You do not merge, you do not close a PR or the ticket, you do not set any label, you do not approve anything, you do not write on main, and you stop.'

/** The prompt of the split session: the mission's envelope, the clone and the worktree. */
export function splitSessionPrompt(mission = {}) {
  const brief = SPLIT_BRIEF
    .replaceAll('<branch>', String(mission.branch ?? ''))
    .replaceAll('<base>', String(mission.base ?? ''))
  const repoLine = mission.repo ? `\nProject repository: ${mission.repo}.` : ''
  const worktree = missionWorktreeLine(mission)
  return sessionEnvelope(mission, brief, `${repoLine}${worktree ? `\n${worktree}` : ''}`)
}

/**
 * What a free session does: answer a question, and open every write but the
 * workflow.
 *
 * The drawer's session is asked before or beside the step, often in framing,
 * and must not advance the ticket: the brief closes the state, the labels,
 * the step and the closure. Everything else is open — a free session may hold
 * the journal, tick the checklist, write the ticket and work the repository,
 * so it can help without pretending to be the step. The mission guardrail
 * still applies: never merge, never write on `main`.
 */
export const FREE_BRIEF =
  'Free session: no workflow step is played and the ticket does not advance. Answer the question written after this message; if the message carries none, ask for it and stop.\n\n' +
  'You may write in the mission: the journal, the checklist, the ticket (body and comments) and the project repository (files, commits, push on the branch, opening the PR). What is forbidden is touching the workflow: no status or label change, no closing of the ticket, and you play no step. You never merge the PR and you never write on main — the merge and the closing of the ticket are the requester\'s gestures.\n\n' +
  'You answer, then you stop.'

/**
 * The places a read-only session must not have to guess: the project's clone,
 * the declared branch and base, and the mission's worktree when it derives.
 *
 * A split mission lists every pair, and its worktree carries the original
 * branch, the last part. Null when nothing is declared: a mission in framing
 * has no clone, no branch and no worktree yet.
 */
function missionPlacesBlock(mission = {}) {
  const pairs = missionPairs(mission)
  const branchLine = pairs.length > 1
    ? `Branches: ${pairs.map(({ branch, base }) => `${branch} on ${base}`).join(', ')}.`
    : mission.branch && mission.base
      ? `Branch: ${mission.branch}; base: ${mission.base}.`
      : null
  const places = [
    mission.repo ? `Project repository: ${mission.repo}.` : null,
    branchLine,
    missionWorktreeLine(mission),
    pairs.length > 1 ? 'The worktree carries the original branch, the last part.' : null,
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
 * mission in framing keeps its free session before the branch exists.
 */
export function freeSessionPrompt(mission = {}) {
  const journalPath = missionJournalPath(mission)
  const checklistPath = missionChecklistPath(mission)
  const page = `${PLAYBOOK_DIR}/${PLAYBOOK_WORKSPACE}`
  const placesBlock = missionPlacesBlock(mission)
  const playbookBlock = `\n\n${playbookReadLine(page)}`
  const journalBlock = journalPath
    ? `\n\nMission journal: ${journalPath} — keep it up to date.`
    : ''
  const checklistBlock = checklistPath
    ? `\n\nMission checklist: ${checklistPath} — tick every point with its proof.`
    : ''
  return `Work on mission ${mission.key} — ${mission.title}.\n\n${ticketReadLine(mission.url)}\nTicket status: ${mission.state ?? 'unknown'} (information only).${placesBlock}${playbookBlock}${journalBlock}${checklistBlock}\n\n${FREE_BRIEF}`
}

export const BLIND_REVIEW_BRIEF =
  'You only do the blind review of the diff: you fix nothing and write nothing before your verdict. This reading replaces neither the in-review review nor the execution, and sets no state. You form your verdict on three sources only — the ticket, the PR and its diff, the playbook pages —, and you read neither the journal, nor the checklist, nor the session history before this verdict. Follow these five times in this order. ' +
  '1. Read the ticket with the CLI, never its HTML page: it is the framing brief — objective, scope (inside and outside), scenarios and acceptance criteria. ' +
  '2. <prReads> ' +
  '3. Read the pages that carry the rules and the standards: `<pageWorkspace>` — the fourteen interdictions and the global standard, PR titles and commit messages in English — and `<pageExecution>` — code, test and commit rules, repository sheet —, <repoPage>. Each finding cites the violated rule with its page and section; a finding without a cited rule is not a finding. ' +
  '4. Return a verdict "validated" or "refused". A refusal gives one finding per line — file:line, severity (blocking / major / minor), rule cited with its page and section, proof, proposed correction — and checks the ticket acceptance criteria one by one against the scenario that covers them, as well as the scope and the tests reread on the PR head. "No finding" is a valid answer, with its reading proofs: ticket read, PR and head read, pages read, checks run. ' +
  '5. After the verdict only, and to record the verdict alone, <writes> You write no code, no commit, no push, no review or PR comment, no ticket body or comment, no status, label or field; you do not merge and you do not write on main: those gestures are the requester\'s. You stop.'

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
  const branch = mission.branch ?? '<branch>'
  const base = mission.base ?? '<base>'
  const worktree = missionWorktree(mission)
  const place = `Move into the mission worktree${worktree ? ` (\`cd ${worktree}\`)` : ''}: if the worktree is missing or not on the branch, say so and stop without writing.`
  const backToClone = missionsRoot
    ? ` For the writes of time 5 and the reading of the pages of time 3, move into the \`${MISSIONS_REPO}\` clone (\`cd ${missionsRoot}\`): the journal, the checklist and the playbook are there.`
    : ' For the writes of time 5 and the reading of the pages of time 3, move into the `${MISSIONS_REPO}` clone: the journal, the checklist and the playbook are there.'
  const reading = pairs.length > 1
    ? `${place} Find the stack PRs with \`gh pr list --head <branch> --state all\`, once per branch of the \`branches\` list: if one returns nothing, say so, write neither journal nor checklist, touch nothing and stop; otherwise read each PR (\`gh pr view <n>\`) and its diff (\`gh pr diff <n>\`), and its commits since its base (\`git log --oneline <base>..<branch>\`) — the verdict covers every PR of the stack, not only the first.${backToClone}`
    : `${place} Find the PR of the branch with \`gh pr list --head ${branch} --state all\`. If it returns nothing, say that no PR exists, write neither journal nor checklist, touch nothing and stop. Otherwise read the PR (\`gh pr view <n>\`) and its diff (\`gh pr diff <n>\`), and the commits since the ${base} base (\`git log --oneline ${base}..${branch}\`).${backToClone}`
  const playbookRoot = missionsRoot ? `${missionsRoot}/${PLAYBOOK_DIR}` : PLAYBOOK_DIR
  const repoPage = mission.project
    ? `and the repository sheet \`${playbookRoot}/${mission.project}.md\` when it exists`
    : 'without another repository sheet'
  const writes = journalPath && checklistPath
    ? `add the section \`Blind review — <date>\` to the journal \`${journalPath}\` and its proof block to the checklist \`${checklistPath}\` — verdict, PR and head read, pages read, findings, checks run.`
    : 'add the section `Blind review — <date>` to the mission journal and its proof block to the checklist — verdict, PR and head read, pages read, findings, checks run.'
  const brief = BLIND_REVIEW_BRIEF
    .replace('<pageWorkspace>', `${playbookRoot}/${PLAYBOOK_WORKSPACE}`)
    .replace('<pageExecution>', missionsRoot ? `${missionsRoot}/${playbookFile('execution')}` : playbookFile('execution'))
    .replace('<prReads>', reading)
    .replace('<repoPage>', repoPage)
    .replace('<writes>', writes)
  return `Work on mission ${mission.key} — ${mission.title}.\n\n${ticketReadLine(mission.url)}${missionPlacesBlock(mission)}\n\n${brief}`
}

/**
 * What a test-check session does: read the ticket's main scenarios, the tests
 * the mission wrote since its base and the playbook pages that carry the test
 * rules, run the repository's bounded suite, present numbered findings and
 * stop. After the requester's line-by-line validation only, the validated
 * lines are corrected on the mission branch — one commit per subject —, the
 * bounded suite is re-run, the branch is pushed, and the journal and the
 * checklist record the verdict, the validated lines and the suite result.
 *
 * The rules are textual on purpose: a finding without a cited rule (page and
 * section) is not a finding, and "no finding" is a valid answer with its
 * evidence. The brief forbids reading the journal and the checklist before the
 * verdict, and names their paths in the final-writes clause alone: the check is
 * formed on the ticket, the branch and the playbook, never on what execution
 * believed it did.
 */
export const TESTS_BRIEF =
  'You only do the test check of the mission branch: you read the ticket, the branch and the tests the mission wrote, you run the bounded suite, you present numbered findings, and you write nothing on the branch before the requester\'s line-by-line validation. This check replaces neither the in-review review nor the execution, sets no state and publishes nothing. You form your findings on three sources only — the ticket, the branch and its diff, the playbook pages —, and you read neither the journal, nor the checklist, nor the session history before the verdict. Follow these five times in this order. ' +
  '1. Read the ticket with the CLI, never its HTML page: it is the framing brief — its main scenarios are the coverage you check, its acceptance criteria are not one test each. ' +
  '2. <testsReads> ' +
  '3. Read the pages that carry the test rules: `<pageWorkspace>` — the fourteen interdictions and the global standard — and `<pageExecution>` — code, test and commit rules, repository sheet —, <repoPage>. A finding cites its rule with its page and section; a finding without a cited rule is not a finding. ' +
  '4. Run the suite as the sheet bounds it: <suiteRun> A red suite is a finding. Then check the tests the mission wrote, rule by rule: each main scenario of the ticket has exactly one `it` covering it, and a scenario without its `it` is a finding; no test exists per acceptance criterion; every name is English and starts `should`; every body follows Given / When / Then in three blocks; no test covers a shape variant or an edge case with no observable effect; an observed defect keeps its regression test. For each finding, cite `file:line`, the rule with its page and section, the evidence and the proposed correction, and give it a severity (blocking / major / minor). Present a numbered list, one finding per line, then stop and wait for the requester\'s explicit validation, line by line: no test file, no commit and no push before their accord; a refused line stays out; the list is presented again with what remains. "No finding" is a valid answer, with its reading proofs: ticket read, branch head read, test files read, suite result. ' +
  '5. After the requester\'s validation, and for the validated lines only, correct those tests in the mission worktree, one commit per subject (`<KEY>: <imperative in English>`), re-run the bounded suite, and push the mission branch only — a push in `in-review` moves the PR head under the colleagues\' review, say so when you push. Then <writes> This verdict is written for a validated list and for a "no finding" alike; with no finding or no validated line, you commit nothing and push nothing. You correct test files alone: no production code, no ticket body or comment, no label, no status, no field, no PR review or comment; you do not merge, you do not write on main — the merge and the closing of the ticket are the requester\'s gestures. You stop.'

/**
 * The prompt of the test-check session: the mission's identity, the ticket read
 * with the CLI, its places — repository, branch/base pairs, worktree —, then
 * the brief. It composes beside `blindReviewPrompt` rather than
 * `sessionEnvelope`, for the same reason: the check plays no step and writes
 * no envelope line inviting the journal or the checklist before its verdict.
 *
 * The `missions` clone is named for the playbook pages, the journal and the
 * checklist: the mission's repository may be another clone, and those files
 * never leave the method's clone.
 */
export function testsSessionPrompt(mission = {}, { workspaceRoot = null } = {}) {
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
  const base = mission.base ?? '<base>'
  const worktree = missionWorktree(mission)
  const place = `Move into the mission worktree${worktree ? ` (\`cd ${worktree}\`)` : ''}: if it is missing or not on the branch, say so and stop without writing.`
  const reading = pairs.length > 1
    ? `${place} The mission is split, and this worktree carries its last part: check that branch against its base (\`git diff --name-status <base>...HEAD\`, filtered on the repository's test paths), and check each other pair from the checkout that carries it; a pair whose checkout is missing is said, without writing. Read those test files whole, with their \`it\` names, their bodies and their line numbers, and name the branch head you checked (\`git rev-parse HEAD\`). If the diff adds or modifies no test, say so and stop without writing.`
    : `${place} Read the tests the mission added or modified since the ${base} base (\`git diff --name-status ${base}...HEAD\`, filtered on the repository's test paths); if the diff adds or modifies no test, say so and stop without writing. Read those test files whole, with their \`it\` names, their bodies and their line numbers, and name the branch head you checked (\`git rev-parse HEAD\`).`
  const backToClone = missionsRoot
    ? ` For the writes of time 5 and the reading of the pages of time 3, move into the \`${MISSIONS_REPO}\` clone (\`cd ${missionsRoot}\`): the playbook is there.`
    : ` For the writes of time 5 and the reading of the pages of time 3, move into the \`${MISSIONS_REPO}\` clone: the playbook is there.`
  const playbookRoot = missionsRoot ? `${missionsRoot}/${PLAYBOOK_DIR}` : PLAYBOOK_DIR
  const repoPage = mission.project
    ? `and the repository sheet \`${playbookRoot}/${mission.project}.md\` when it exists`
    : 'without another repository sheet'
  const suiteRun = 'the repository sheet names the command (`npm test` for `missions`), so run it from the mission worktree and cite its result as evidence — pass and fail counts, failing test names —, and say a suite that cannot be run with its reason. Where the sheet keeps the suite in CI (`manager`: `yarn test` stays in CI), do not run it: read `gh pr checks` and say that the suite was not run in the session; without a PR, read no `gh pr checks` and say that the suite was neither run nor read, with its reason.'
  const writes = journalPath && checklistPath
    ? `add the section \`Test check — <date>\` to the journal \`${journalPath}\` and its proof block to the checklist \`${checklistPath}\` — verdict, validated lines, suite result, corrections.`
    : 'add the section `Test check — <date>` to the mission journal and its proof block to the checklist — verdict, validated lines, suite result, corrections.'
  const brief = TESTS_BRIEF
    .replace('<testsReads>', `${reading}${backToClone}`)
    .replace('<pageWorkspace>', `${playbookRoot}/${PLAYBOOK_WORKSPACE}`)
    .replace('<pageExecution>', missionsRoot ? `${missionsRoot}/${playbookFile('execution')}` : playbookFile('execution'))
    .replace('<repoPage>', repoPage)
    .replace('<suiteRun>', suiteRun)
    .replace('<writes>', writes)
    .replace('<KEY>', String(mission.key ?? '<KEY>'))
  return `Work on mission ${mission.key} — ${mission.title}.\n\n${ticketReadLine(mission.url)}${missionPlacesBlock(mission)}\n\n${brief}`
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
  'You only do the validation of the mission need: you read the ticket — title, metadata, description and comments —, you probe the need, you note the incoherences, the omissions and the gaps, you propose one correction per finding and you write nothing before the requester\'s explicit validation. Nothing else is read to judge: no local file (mission, journal, checklist), no repository, no branch, no PR; no technical check, no code. Follow these five times in this order. ' +
  '1. Read the ticket with the command above — the GitHub CLI, the panel route for Jira —, never its HTML page: title, metadata, description and comments. It is the only source: the need is judged on what the ticket says, not on what the repository carries. ' +
  '2. Probe the need: is the problem real, observed, stated with facts, and for whom? What happens today without the mission, and what will be true at the end, for whom? Is the need necessary now, bounded, and not already covered by a cited decision or path? Do the objective, the scope (inside and outside), the acceptance criteria and the estimate hold together? An unproven need, an intention without a fact, an objective that does not say what will change are findings. ' +
  '3. Judge the ticket\'s consistency with itself: are the acceptance criteria verifiable and not contradictory among themselves and with the described paths? Are the missing decisions named? Do the milestone, the labels, the state, the comments and the description say the same thing? A ticket written differently but complete is not a finding; a compliant ticket that contradicts itself is one. No finding bears on form alone — titles, section order, bullets. ' +
  '4. Present a numbered list, one finding per line — nature (incoherence / omission / gap / risk), severity (blocking / major / minor), proof (ticket quote, metadata, comment), proposed correction, expected gesture (correct the ticket / decide). "No finding" is a valid answer, with its reading proofs (title, metadata, description, comments read): in that case, you stop without writing anything. Otherwise, stop and wait for the requester\'s explicit validation, line by line: no line applies before they validated it, a refused line stays out, and the list is presented again with what remains. Before that agreement, no ticket write, no comment, no code, no commit, no push. ' +
  '5. After the validation only, and for the validated lines only: correct the ticket body with the gesture named above (the rest of the body preserved), post a dated comment that records the validation — the findings, those fixed, those remaining. No code touched, no commit, no push, no PR; no label, no status, no ticket field moved; the merge and the closing remain the requester\'s gestures.'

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
  return `Work on mission ${mission.key} — ${mission.title}.\n\n${readLine}\n${validationMetadataLine(mission)}\n\n${validationWritesBlock(mission)}\n\n${VALIDATION_BRIEF}`
}

/** The row's metadata, as information: type, priority, points, epic, blocked. */
function validationMetadataLine(mission = {}) {
  const parts = [`Ticket status: ${mission.state ?? 'unknown'} (information only)`]
  if (mission.type) parts.push(`Type: ${mission.type}`)
  if (mission.priority) parts.push(`Priority: ${mission.priority}`)
  if (mission.points !== null && mission.points !== undefined) parts.push(`Estimate: ${mission.points}`)
  if (mission.epic) parts.push(`Epic: ${mission.epic}`)
  if (mission.blocked) parts.push('Blocked: yes')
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
  const name = repository.name ?? '(unknown repository)'
  const path = repository.path ?? '(unknown path)'
  const branch = repository.branch || '(detached HEAD)'
  return `Work on the conflicts of repository ${name} — resolve those of its current branch.\n\nPath: ${path}.\nCurrent branch: ${branch}.\n\nInspect the repository state first with \`git status\` and \`git diff --name-only --diff-filter=U\`: the files they list are the conflicts in progress (merge, rebase or cherry-pick). If there is nothing to resolve, say so and stop, without any git gesture.\n\nOtherwise, resolve each conflict keeping the intent of both sides, without overwriting the work in progress and without \`--ours\` or \`--theirs\`, mark the resolved files (\`git add\`) and finish the operation started. You run neither \`git merge --abort\`, nor \`git rebase --abort\`, nor \`git stash\` without asking.\n\nGuardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester's gestures, even if they ask you to.\n\nWhen the branch is clean, summarize what you resolved and stop.`
}

/**
 * A squash session's prompt: the checkout it runs in, the mission its branch
 * declares, the reads, and the one commit the branch keeps.
 *
 * A repository drawer carries no mission, so the prompt finds it by the branch
 * it names — `missions/<key>/mission.yml` declares it — and stops when no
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
  const name = repository.name ?? '(unknown repository)'
  const path = repository.path ?? '(unknown path)'
  const branch = repository.branch || '(detached HEAD)'
  return `Work on folding repository ${name} into a single commit — fold its current branch onto its base.\n\nPath: ${path}.\nCurrent branch: ${branch}.\n\nFirst find the mission that declares this branch: walk missions/*/mission.yml and keep the one whose branch field equals exactly ${branch}, or whose branches list carries a pair whose branch equals exactly ${branch}. If no mission declares it, say so and stop without any git gesture. Otherwise, read its ticket with the CLI, never its HTML page, then read its playbook: playbook/execution.md for the gestures and playbook/workspace.md for the fourteen interdictions.\n\nThen fold the branch onto its declared base (the base field for a one-pair mission, the base of its pair in the branches list for a split mission), capturing the tip before any gesture:\n\n- \`git fetch origin\`;\n- \`git rev-parse HEAD\`: its output is the old head, the branch tip before the reset; it is what the proof and the lease wait for;\n- \`git merge-base origin/<base> HEAD\`: its output is the reset target, not the old head;\n- read the commits to fold with \`git log --oneline <reset target>..HEAD\`;\n- \`git reset --soft <reset target>\`, then a single commit: its title comes from \`gh pr view --json title --jq .title\` if a PR exists, otherwise from the subject of the last local commit; prefix it with '<key>: ' only if it is not already, then \`git commit -m '<title>'\`.\n\nBefore pushing, prove the tree does not move: \`git diff <old head> HEAD\` must output nothing.\n\nThen:\n\n- \`npm test\`;\n- \`node tools/build.mjs\`, then \`git diff --exit-code lib/client.js\` must output nothing;\n- update the mission journal, the checklist and the PR body (with \`Closes #N\`);\n- \`git push --force-with-lease=<branch>:<old head>\` — once, on this branch only. If the remote head moved, if the branch is not reducible or if it already has only one commit above the base, stop and say so without touching the history.\n\nGuardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester's gestures, even if they ask you to. You touch neither the labels, nor the ticket status, nor another branch, and you do not request a review.\n\nWhen it is done, summarize the commit obtained and stop.`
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
  return `Mission worktree: ${worktree} — the ${mission.repo} clone keeps its base, reserved for manual tests.`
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

/** Approximate width of a label, in pixels, to reserve its place. */
const labelWidthOf = (text) => String(text ?? '').length * GRAPH_LABEL_CHAR

/**
 * The endpoints of an arc: the entry, the model's points in file order,
 * then the exits that are not already there. A missing model returns an
 * empty list, so a render can wait for the draft without crashing.
 */
export function endPoints(model) {
  if (!model) return []
  const kind = model.kind === 'statuses' ? 'state' : 'step'
  const points = []
  const add = (id, pointKind) => {
    if (typeof id !== 'string' || !id) return
    if (points.some((point) => point.id === id)) return
    points.push({ id, kind: pointKind })
  }
  add(model.entry, 'state')
  for (const node of model.nodes ?? []) add(node.id, kind)
  for (const state of model.exit ?? []) add(state, 'state')
  return points
}

export function layoutWorkflow(model = {}) {
  const statuses = model.kind === 'statuses'
  const nodes = Array.isArray(model.nodes) ? model.nodes.filter((node) => node && node.id) : []
  const edges = Array.isArray(model.edges) ? model.edges.filter((edge) => edge && edge.from && edge.to) : []
  const entry = typeof model.entry === 'string' ? model.entry : null
  const exits = Array.isArray(model.exit) ? model.exit.filter((state) => typeof state === 'string') : []

  // Every endpoint that gets a box: the entry state, the points of the model,
  // the exits. A status workflow's points are states, not gestures.
  const shape = new Map()
  if (entry) shape.set(entry, { kind: 'state', label: entry, size: GRAPH_STATE, rank: -1 })
  nodes.forEach((node, index) => {
    shape.set(node.id, {
      kind: statuses ? 'state' : 'step',
      label: node.label ?? node.id,
      size: statuses ? GRAPH_STATE : GRAPH_GESTURE,
      rank: index,
    })
  })
  exits.forEach((state, index) => {
    if (!shape.has(state)) shape.set(state, { kind: 'state', label: state, size: GRAPH_STATE, rank: 1000 + index })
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
    if (!level.has(id)) level.set(id, value.kind === 'step' ? maxLevel + 1 : 0)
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

  // A step that offers several exits carries a decision diamond: the outgoing
  // arcs start from it and its conditions stack to its right. The count only
  // covers the arcs actually drawn.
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
    [...outGoing].filter(([id, count]) => count >= 2 && shape.get(id)?.kind === 'step').map(([id]) => id),
  )

  // A row without a decision keeps exactly its pitch; a row with a decision
  // grows just enough that the diamond, its labels and the next row never
  // walk on each other.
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

  // The diamond centers under its step, eight pixels from its box: it is a
  // reading marker, not a model node, and it moves nothing else.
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

  // The order of a diamond's labels: the leftmost target first, then the
  // identifier. Two computations of the same model give the same drawing.
  const stack = new Map()
  for (const id of decisionOf.keys()) {
    const arcs = edges
      .filter((edge) => edge.from === id && byId.has(edge.to) && !back.has(`${edge.from}\u0000${edge.to}`) && edge.when)
      .sort((a, b) => byId.get(a.to).x - byId.get(b.to).x || String(a.to).localeCompare(String(b.to)))
    arcs.forEach((edge, index) => stack.set(`${edge.from}\u0000${edge.to}`, index))
  }

  const links = []
  let backIndex = 0
  // The last line occupied by a back edge, arrival row by arrival row: two
  // back edges reaching the same row stack.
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
      // The label sits in the margin, at the height of the row it joins.
      // Two back edges reaching the same row share the same baseline: the
      // second drops one text line, and so on. A single back edge keeps
      // exactly the bf9e191 line; the stacking stays in the row band, without
      // touching the boxes or the frame. A back edge without a condition draws
      // nothing: it occupies no line.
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
        // A choice's conditions stack to the right of the diamond: three
        // branches do not overlap, and each keeps its whole text.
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
  while (taken.has(`gesture-${index}`)) index += 1
  return `gesture-${index}`
}

/* ------------------------------------------------------------------------- *
 * Repositories: what the workspace root holds, read-only
 * ------------------------------------------------------------------------- */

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
 * title written in upper case, and `declare` finds `Declare`.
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
  { id: 'mission.test-session', label: 'Check the tests', section: 'Mission drawer' },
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
  { id: 'repository.tab.worktrees', label: 'Worktrees section', section: 'Repositories' },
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
  const state = task.done === true ? 'done' : 'open'
  return [
    `Work on the personal task "${title}".`,
    '',
    description === null ? 'Description: none.' : `Description:\n${description}`,
    '',
    priority === null ? 'Priority: none.' : `Priority: ${priority}.`,
    `Due: ${due ?? 'none'}.`,
    `State: ${state}.`,
    '',
    'This task has neither ticket nor mission: it lives in `missions/tasks.yml`, on this machine only. The panel alone writes that file — do not write it, and write nothing toward a tracker.',
    '',
    'Guardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester\'s gestures, even if they ask you to.',
  ].join('\n')
}
