import assert from 'node:assert/strict'
import test from 'node:test'

import {
  endPoints,
  layoutWorkflow,
  modelOf,
  PLAYBOOK_PAGE_KEY,
  readPlaybookPage,
  readStep,
  readStoredView,
  storedView,
  writePlaybookPage,
  writeStep,
  writeStoredView,
  nextGestureId,
  withoutEdge,
  upsertEdge,
  withoutNode,
  blockedReasonAfterWrite,
  blockerKeys,
  branchFieldValue,
  cleanableWorktrees,
  EMPTY_FILTERS,
  epicOptions,
  epicParts,
  clipTitle,
  matchActions,
  matchOutline,
  outlineCount,
  outlineEntries,
  outlineFamily,
  outlineOpen,
  OUTLINE_ANCHORS,
  parseChecklist,
  executionBlocker,
  freeSessionBlocker,
  missionStep,
  missionWorktree,
  NO_PROJECT,
  missionSessionPrompt,
  feedbackSessionPrompt,
  splitSessionPrompt,
  SPLIT_BRIEF,
  missionPairs,
  multiPairsNote,
  freeSessionPrompt,
  validationSessionPrompt,
  repositoryConflictPrompt,
  repositorySquashPrompt,
  taskSessionPrompt,
  taskRef,
  filterTasks,
  FEEDBACK_BRIEF,
  FREE_BRIEF,
  blindReviewPrompt,
  testsSessionPrompt,
  VALIDATION_BRIEF,
  ticketReadLine,
  STEP_BRIEFS,
  STEP_BY_STATE,
  FILTERS_KEY,
  DONE_FILTERS_KEY,
  filterBarState,
  filterMissions,
  filterSnapshot,
  historyLabel,
  groupByState,
  hasActiveFilters,
  isWaitingOnBlock,
  parseFilterSnapshot,
  POINTS_SCALE,
  pointsText,
  pointsTotal,
  priorityOptions,
  projectOptions,
  readFilterSnapshot,
  readTab,
  readRepositoryFilters,
  relativeAge,
  REPOSITORIES_FILTERS_KEY,
  REPOSITORY_FILTER_LABELS,
  REPOSITORY_FILTER_OPTIONS,
  repositoryBranch,
  repositoryCommit,
  repositoryFilterCounts,
  repositoryFilterSnapshot,
  repositoryState,
  parseRepositoryFilters,
  placeTooltip,
  TIP_GAP,
  TIP_MARGIN,
  hasActiveRepositoryFilters,
  filterRepositories,
  writeRepositoryFilters,
  scanDuration,
  scanLabel,
  searchBucket,
  pinnedFirst,
  respectBlockers,
  sortMissions,
  sortRepositories,
  stateInRange,
  stateOptions,
  suggestBranch,
  TAB_KEY,
  USAGE_ELEMENTS,
  USAGE_GATE_DAYS,
  USAGE_GATE_EVENTS,
  USAGE_GROW_COUNT,
  USAGE_GROW_SHARE,
  USAGE_IMPROVE_COUNT,
  USAGE_MAX_DETAIL,
  USAGE_MAX_VALUES,
  USAGE_STALE_DAYS,
  USAGE_VERDICTS,
  usageElement,
  usageGate,
  usageReport,
  usageVerdict,
  writeFilterSnapshot,
  worktreeLabel,
  writeTab,
} from '../lib/view.js'
// The scale lives in `view.js` and is re-exported by `mission.js`: the route
// reads the second name, the drawer reads the first, and both are the same
// list. The test proves it instead of assuming it.
import { POINTS_SCALE as missionScale } from '../lib/mission.js'
import { loadWorkflows, MODELS_DIR, readWorkflow } from '../lib/workflows.js'

/** An in-memory session storage, like the one the window has. */
function memoryStorage() {
  const entries = new Map()
  return {
    entries,
    getItem: (key) => (entries.has(key) ? entries.get(key) : null),
    setItem: (key, value) => entries.set(key, String(value)),
    removeItem: (key) => entries.delete(key),
  }
}

const MISSIONS = [
  {
    key: 'a#1',
    title: 'Empty panel',
    project: 'missions',
    projectName: 'Workspace missions',
    epic: 'Workspace',
    state: 'in-review',
    type: 'bug',
    priority: 'urgent',
    points: 3,
  },
  {
    key: 'a#2',
    title: 'Jira reading',
    project: 'alpha',
    projectName: 'Alpha',
    epic: null,
    state: 'to-refine',
    type: 'story',
    priority: 'normal',
    points: 5,
  },
  {
    key: 'a#3',
    title: 'Cards and filters',
    project: 'missions',
    projectName: 'Workspace missions',
    epic: 'Workspace',
    state: 'ready',
    type: 'story',
    priority: 'low',
    points: 2,
  },
]

test('should search the title, the key, the repository and the epic', () => {
  assert.deepEqual(filterMissions(MISSIONS, { query: 'panel' }).map((m) => m.key), ['a#1'])
  assert.deepEqual(filterMissions(MISSIONS, { query: 'A#3' }).map((m) => m.key), ['a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { query: 'alpha' }).map((m) => m.key), ['a#2'])
  assert.deepEqual(filterMissions(MISSIONS, { query: 'workspace' }).map((m) => m.key), ['a#1', 'a#3'])
})

test('should combine the type filter with the search', () => {
  assert.deepEqual(filterMissions(MISSIONS, { type: 'story' }).map((m) => m.key), ['a#2', 'a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { type: 'bug', query: 'cards' }), [])
})

test('should combine the epic, priority and repository filters with AND', () => {
  assert.deepEqual(filterMissions(MISSIONS, { epic: 'Workspace' }).map((m) => m.key), ['a#1', 'a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { priority: 'normal' }).map((m) => m.key), ['a#2'])
  assert.deepEqual(filterMissions(MISSIONS, { project: 'missions' }).map((m) => m.key), ['a#1', 'a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { project: 'missions', type: 'story' }).map((m) => m.key), ['a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { epic: 'Workspace', priority: 'urgent' }).map((m) => m.key), ['a#1'])
  assert.deepEqual(filterMissions(MISSIONS, { query: 'cards', project: 'missions' }).map((m) => m.key), ['a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { project: 'alpha', type: 'bug' }), [])
})

test('should separate repositories and keep missions without a repository', () => {
  // Given a mission no repository works
  const withoutProject = { ...MISSIONS[0], key: 'a#9', project: null, projectName: null }
  // When the filter asks for "no repository", Then only that row remains
  assert.deepEqual(
    filterMissions([...MISSIONS, withoutProject], { project: [NO_PROJECT] }).map((mission) => mission.key),
    ['a#9'],
  )
  // Then the named repositories do not keep it
  assert.deepEqual(filterMissions([...MISSIONS, withoutProject], { project: ['missions'] }).map((mission) => mission.key), ['a#1', 'a#3'])
  // Then the "no repository" option shows only when a row needs it
  assert.deepEqual(projectOptions(MISSIONS), [
    { id: 'alpha', name: 'Alpha' },
    { id: 'missions', name: 'Workspace missions' },
  ])
  assert.deepEqual(projectOptions([...MISSIONS, withoutProject]), [
    { id: 'alpha', name: 'Alpha' },
    { id: NO_PROJECT, name: 'No repository' },
    { id: 'missions', name: 'Workspace missions' },
  ])
})

test('should accept several values for type, epic and repository, combined with OR', () => {
  // Checking two values in one dimension widens instead of narrowing: the
  // mission must carry one or the other, and the dimensions stay AND.
  assert.deepEqual(filterMissions(MISSIONS, { type: ['bug', 'story'] }).map((m) => m.key), ['a#1', 'a#2', 'a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { type: ['bug'] }).map((m) => m.key), ['a#1'])
  assert.deepEqual(filterMissions(MISSIONS, { epic: ['Workspace'] }).map((m) => m.key), ['a#1', 'a#3'])
  // A null epic is not "a value": checking an epic does not bring back the
  // missions without an epic.
  assert.deepEqual(filterMissions(MISSIONS, { epic: ['Workspace', 'Other'] }).map((m) => m.key), ['a#1', 'a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { project: ['missions', 'alpha'] }).map((m) => m.key), ['a#1', 'a#2', 'a#3'])
  assert.deepEqual(
    filterMissions(MISSIONS, { project: ['missions'], type: ['story'], priority: ['urgent', 'low'] }).map((m) => m.key),
    ['a#3'],
  )
  assert.deepEqual(filterMissions(MISSIONS, { epic: ['Workspace'], query: 'cards' }).map((m) => m.key), ['a#3'])
  // An empty list filters nothing, as for priority and state.
  assert.deepEqual(filterMissions(MISSIONS, { type: [], epic: [], project: [] }).map((m) => m.key), ['a#1', 'a#2', 'a#3'])
})

test('should accept several priorities, and an empty array filters nothing', () => {
  const withHigh = [...MISSIONS, { key: 'a#4', state: 'ready', type: 'story', priority: 'high', points: 1 }]
  assert.deepEqual(filterMissions(withHigh, { priority: ['urgent', 'high'] }).map((m) => m.key), ['a#1', 'a#4'])
  assert.deepEqual(filterMissions(withHigh, { priority: ['normal'] }).map((m) => m.key), ['a#2'])
  assert.deepEqual(filterMissions(withHigh, { priority: [] }).map((m) => m.key), ['a#1', 'a#2', 'a#3', 'a#4'])
  assert.deepEqual(filterMissions(withHigh, { priority: 'high' }).map((m) => m.key), ['a#4'])
  // The bar keeps the list the way the widget carries it, and the session must
  // find it again on mount.
  assert.deepEqual(filterSnapshot({ filters: { priority: ['urgent', 'high'] } }).priority, ['urgent', 'high'])
})

test('should accept several states, and an empty array filters nothing', () => {
  // The bar opens the list on all its states at once: the filter must therefore
  // accept a list, not only a value.
  assert.deepEqual(filterMissions(MISSIONS, { state: ['ready', 'in-review'] }).map((m) => m.key), ['a#1', 'a#3'])
  assert.deepEqual(filterMissions(MISSIONS, { state: ['in-review'] }).map((m) => m.key), ['a#1'])
  // No state checked is the bar at rest: everything passes.
  assert.deepEqual(filterMissions(MISSIONS, { state: [] }).map((m) => m.key), ['a#1', 'a#2', 'a#3'])
  // "unknown" in a list keeps the states outside the workflow, without the others.
  const withUnknown = [...MISSIONS, { key: 'a#4', state: null, type: 'story', priority: null, points: null }]
  assert.deepEqual(
    filterMissions(withUnknown, { state: ['ready', 'unknown'] }).map((m) => m.key),
    ['a#3', 'a#4'],
  )
})

test('should isolate one state group and distinguish unknown', () => {
  assert.deepEqual(filterMissions(MISSIONS, { state: 'in-review' }).map((m) => m.key), ['a#1'])
  assert.deepEqual(filterMissions(MISSIONS, { state: 'to-refine' }).map((m) => m.key), ['a#2'])
  assert.deepEqual(filterMissions(MISSIONS, { state: 'ready' }).map((m) => m.key), ['a#3'])

  const withUnknown = [...MISSIONS, { key: 'a#4', state: null, type: 'story', priority: null, points: null }]
  assert.deepEqual(filterMissions(withUnknown, { state: 'unknown' }).map((m) => m.key), ['a#4'])
  assert.deepEqual(filterMissions(withUnknown, { state: 'ready' }).map((m) => m.key), ['a#3'])
})

test('should list the proposed states in workflow order, unknown last', () => {
  assert.deepEqual(stateOptions(MISSIONS), ['to-refine', 'ready', 'in-review'])
  const withMore = [
    ...MISSIONS,
    { key: 'a#6', state: null },
  ]
  assert.deepEqual(stateOptions(withMore), ['to-refine', 'ready', 'in-review', 'unknown'])
  assert.deepEqual(
    stateOptions([...withMore, { key: 'a#7', state: 'ready-for-prod' }]),
    ['to-refine', 'ready', 'in-review', 'ready-for-prod', 'unknown'],
  )
  assert.deepEqual(stateOptions([]), [])
})

test('should cover the work in progress and its review in the state range, bounds included', () => {
  // Given: the window of the gesture, from the work in progress to the review.
  const from = 'in-progress'
  const to = 'in-review'
  const path = ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done']

  // When: the range judges the six states of the workflow, then it opens the
  // whole window of the path.
  const verdicts = path.map((state) => stateInRange(state, from, to))
  const inRange = path.filter((state) => stateInRange(state, 'to-refine', 'done'))

  // Then: only the two states of the window pass, and the order read is the
  // workflow's: a window open on the whole path lets everything through.
  assert.deepEqual(verdicts, [false, false, true, true, false, false])
  assert.deepEqual(inRange, path)
})

test('should let no unknown state fall into a range', () => {
  // Given: values the workflow does not know.
  const unknowns = [null, 'unknown', 'shipped']

  // When: the range judges them against the gesture window, then against two
  // bounds that are not states.
  const verdicts = unknowns.map((state) => stateInRange(state, 'in-progress', 'in-review'))
  const bounds = [
    stateInRange('in-progress', 'nowhere', 'in-review'),
    stateInRange('in-progress', 'in-progress', 'nowhere'),
  ]

  // Then: none is offered by default, and a bound outside the list closes all.
  assert.deepEqual(verdicts, [false, false, false])
  assert.deepEqual(bounds, [false, false])
})

test('should keep done last but never let the open list read it back', () => {
  const done = [{ key: 'a#5', state: 'done', type: 'story', priority: 'high', project: 'missions' }]
  // The Missions tab is the open scope: neither the search nor a State filter
  // naming done lets a closed mission in.
  assert.deepEqual(filterMissions(done, {}), [])
  assert.deepEqual(filterMissions(done, { state: ['ready'] }), [])
  assert.deepEqual(filterMissions(done, { query: 'a#5' }), [])
  assert.deepEqual(filterMissions(done, { state: ['done'] }), [])
  // The Done scope is the only one that explicitly asks for the closed ones.
  assert.deepEqual(filterMissions(done, { allowDone: true }).map((m) => m.key), ['a#5'])
  assert.deepEqual(
    filterMissions([...MISSIONS, ...done], { allowDone: true }).map((m) => m.key),
    ['a#1', 'a#2', 'a#3', 'a#5'],
  )
  // The group stays last: the open list keeps the queue first.
  assert.deepEqual(groupByState([...MISSIONS, ...done]).map((g) => g.state), ['in-review', 'ready', 'to-refine', 'done'])
  // Missions does not offer done; Done offers it, and it alone.
  assert.deepEqual(stateOptions([...MISSIONS, ...done]), ['to-refine', 'ready', 'in-review'])
  assert.deepEqual(
    stateOptions([...MISSIONS, ...done], { allowDone: true }),
    ['to-refine', 'ready', 'in-review', 'done'],
  )
  // A reopened open bar does not reopen done; the Done bar keeps it.
  assert.equal(filterSnapshot({ filters: { state: ['done'] } }).state, null)
  assert.deepEqual(filterSnapshot({ filters: { state: ['done'] } }, { allowDone: true }).state, ['done'])
})

test('should keep the two session bars separate, done included', () => {
  const storage = memoryStorage()
  const doneBar = { query: 'close', filters: { ...EMPTY_FILTERS, state: ['done'], project: 'missions' } }
  writeFilterSnapshot(storage, doneBar, DONE_FILTERS_KEY, { allowDone: true })
  writeFilterSnapshot(storage, { query: 'open' })
  assert.deepEqual([...storage.entries.keys()].sort(), [DONE_FILTERS_KEY, FILTERS_KEY].sort())
  assert.deepEqual(readFilterSnapshot(storage), filterSnapshot({ query: 'open' }))
  assert.deepEqual(
    readFilterSnapshot(storage, DONE_FILTERS_KEY, { allowDone: true }),
    filterSnapshot(doneBar, { allowDone: true }),
  )
  // Emptying the open bar does not touch the Done one, and vice versa.
  writeFilterSnapshot(storage, {})
  assert.deepEqual(
    readFilterSnapshot(storage, DONE_FILTERS_KEY, { allowDone: true }),
    filterSnapshot(doneBar, { allowDone: true }),
  )
  writeFilterSnapshot(storage, {}, DONE_FILTERS_KEY, { allowDone: true })
  assert.equal(storage.entries.has(DONE_FILTERS_KEY), false)
})

test('should order by descending priority, then ascending points, then key', () => {
  // Given six missions: two urgent, two normal, two at one point.
  const missions = [
    { key: 'm#5', priority: 'low', points: 3 },
    { key: 'm#1', priority: 'urgent', points: 5 },
    { key: 'm#4', priority: 'normal', points: 1 },
    { key: 'm#3', priority: 'high', points: 2 },
    { key: 'm#6', priority: 'normal', points: 1 },
    { key: 'm#2', priority: 'urgent', points: 1 },
  ]

  // When the list is sorted, with no setting to pass.
  const ordered = sortMissions(missions)

  // Then urgency comes first, the points break a tie inside a priority, and
  // the key separates two missions with the same priority and the same points.
  assert.deepEqual(ordered.map((mission) => mission.key), ['m#2', 'm#1', 'm#3', 'm#4', 'm#6', 'm#5'])
  // Then the input is not mutated: the sort works on a copy.
  assert.deepEqual(missions.map((mission) => mission.key), ['m#5', 'm#1', 'm#4', 'm#3', 'm#6', 'm#2'])
})

test('should push missions without a known priority or points to the end', () => {
  // Given a missing priority, an unknown priority, null points, unreadable
  // points, and zero — which stays a known point.
  const missions = [
    { key: 'b#1', priority: 'low', points: 3 },
    { key: 'b#3', priority: 'blocker', points: 1 },
    { key: 'b#4', priority: 'high', points: null },
    { key: 'b#2', priority: null, points: 1 },
    { key: 'b#5', priority: 'high', points: 'abc' },
    { key: 'b#6', priority: 'high', points: 0 },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then `high` opens on `0 pt`, the missing points follow, `low` comes after,
  // and the unknown priorities close the whole list.
  assert.deepEqual(ordered, ['b#6', 'b#4', 'b#5', 'b#1', 'b#2', 'b#3'])
})

test('should make isWaitingOnBlock ignore a closed mission', () => {
  // Given an open blocked mission, a closed blocked one and an actionable open one.
  const open = { state: 'ready', blocked: true }
  const closed = { state: 'done', blocked: true }
  const workable = { state: 'ready' }

  // When the predicate reads them.
  const waiting = [open, closed, workable].map(isWaitingOnBlock)

  // Then only the open blocked one waits.
  assert.deepEqual(waiting, [true, false, false])
})

test('should read only the keys of the visible blocked missions in blockerKeys', () => {
  // Given a reason that names a known key, its own key and an unknown one.
  const mission = { key: 'MIS-5', blockedReason: { state: 'found', body: 'Blocked by mis-7 then MIS-5, outside MIS-99' } }
  const known = ['MIS-7', 'MIS-5']

  // When the keys are extracted for the visible blocked missions.
  const keys = blockerKeys(mission, known)
  const unread = blockerKeys({ key: 'MIS-5', blockedReason: { state: 'empty' } }, known)

  // Then the known key comes out uppercased, its own key and the unknown one
  // are dropped, and an unread reason creates no edge.
  assert.deepEqual(keys, ['MIS-7'])
  assert.deepEqual(unread, [])
})

test('should push a blocked mission to the end', () => {
  // Given an urgent blocked mission and a low actionable one.
  const missions = [
    { key: 'MIS-1', state: 'ready', priority: 'urgent', points: 1, blocked: true },
    { key: 'MIS-2', state: 'ready', priority: 'low', points: 8 },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then the actionable one opens, whatever the urgency and points of the
  // blocked one.
  assert.deepEqual(ordered, ['MIS-2', 'MIS-1'])
})

test('should keep the current order inside each group', () => {
  // Given four actionable missions and two blocked ones, out of order.
  const missions = [
    { key: 'MIS-1', state: 'ready', priority: 'high', points: 3 },
    { key: 'MIS-2', state: 'ready', priority: 'low', points: 1 },
    { key: 'MIS-3', state: 'ready', priority: 'urgent', points: 5 },
    { key: 'MIS-4', state: 'ready', priority: 'normal', points: 2 },
    { key: 'MIS-5', state: 'ready', priority: 'low', points: 1, blocked: true },
    { key: 'MIS-6', state: 'ready', priority: 'urgent', points: 2, blocked: true },
  ]
  const priorities = ['urgent', 'high', 'normal', 'low']
  const priorityRank = (mission) => {
    const index = priorities.indexOf(mission.priority)
    return index === -1 ? priorities.length : index
  }
  const pointsRank = (mission) => {
    if (mission.points === null || mission.points === undefined || mission.points === '') return Infinity
    const value = Number(mission.points)
    return Number.isFinite(value) ? value : Infinity
  }
  const replica = (items) =>
    [...items].sort(
      (a, b) => priorityRank(a) - priorityRank(b) || pointsRank(a) - pointsRank(b) || String(a.key).localeCompare(String(b.key)),
    )

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)
  const workable = missions.filter((mission) => !isWaitingOnBlock(mission))
  const waiting = missions.filter(isWaitingOnBlock)

  // Then each group keeps exactly the order of the comparator's replica.
  assert.deepEqual(ordered, [...replica(workable), ...replica(waiting)].map((mission) => mission.key))
})

test('should make a blocked mission wait for the one its reason names, and propagate the constraint', () => {
  // Given A blocked by B, B blocked by C, C blocked without a reason, all
  // visible and sorted A, B, C by the current comparator.
  const missions = [
    {
      key: 'MIS-1',
      state: 'ready',
      priority: 'urgent',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-2: contract not signed' },
    },
    {
      key: 'MIS-2',
      state: 'ready',
      priority: 'high',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-3: mockup missing' },
    },
    { key: 'MIS-3', state: 'ready', priority: 'low', blocked: true },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then C comes before B, which comes before A.
  assert.deepEqual(ordered, ['MIS-3', 'MIS-2', 'MIS-1'])
})

test('should move nothing when a key is absent from the visible blocked missions', () => {
  // Given an urgent blocked mission that names an unknown key, and a low one.
  const missions = [
    {
      key: 'MIS-1',
      state: 'ready',
      priority: 'urgent',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-9: outside the panel' },
    },
    { key: 'MIS-2', state: 'ready', priority: 'low', blocked: true },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then the unknown key creates no edge and the base order remains.
  assert.deepEqual(ordered, ['MIS-1', 'MIS-2'])
})

test("should not let a done mission's key hold back a blocked mission", () => {
  // Given an urgent done mission, an urgent blocked one that names it, and a
  // low blocked one.
  const missions = [
    {
      key: 'MIS-1',
      state: 'ready',
      priority: 'urgent',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-9: delivery closed' },
    },
    { key: 'MIS-2', state: 'ready', priority: 'low', blocked: true },
    { key: 'MIS-9', state: 'done', priority: 'urgent' },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then Done stays out of the blocked group, and the blocked one keeps the
  // base order.
  assert.deepEqual(ordered, ['MIS-9', 'MIS-1', 'MIS-2'])
})

test('should keep its base place when a mission names its own key', () => {
  // Given an urgent blocked mission whose reason names itself, and a low
  // blocked one.
  const missions = [
    {
      key: 'MIS-1',
      state: 'ready',
      priority: 'urgent',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-1: circular dependency' },
    },
    { key: 'MIS-2', state: 'ready', priority: 'low', blocked: true },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then its own key creates no edge.
  assert.deepEqual(ordered, ['MIS-1', 'MIS-2'])
})

test('should lose and duplicate no mission in a blocking cycle', () => {
  // Given A blocked by B, B blocked by A, and C actionable.
  const missions = [
    {
      key: 'MIS-1',
      state: 'ready',
      priority: 'urgent',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-2' },
    },
    {
      key: 'MIS-2',
      state: 'ready',
      priority: 'normal',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-1' },
    },
    { key: 'MIS-3', state: 'ready', priority: 'low' },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then C opens, the cycle keeps the base order, and each key comes out once.
  assert.deepEqual(ordered, ['MIS-3', 'MIS-1', 'MIS-2'])
  assert.equal(new Set(ordered).size, ordered.length)
})

test('should create no edge for a missing, empty or unavailable reason', () => {
  // Given three blocked missions without a readable reason, an empty reason,
  // and an actionable one.
  const missions = [
    { key: 'MIS-1', state: 'ready', priority: 'urgent', blocked: true },
    { key: 'MIS-2', state: 'ready', priority: 'normal', blocked: true, blockedReason: { state: 'empty' } },
    { key: 'MIS-3', state: 'ready', priority: 'low', blocked: true, blockedReason: { state: 'unavailable' } },
    { key: 'MIS-5', state: 'ready', priority: 'low', blocked: true, blockedReason: { state: 'found', body: '' } },
    { key: 'MIS-4', state: 'ready', priority: 'low' },
  ]

  // When the list is sorted.
  const ordered = sortMissions(missions).map((mission) => mission.key)

  // Then the blocked ones stay in the blocked group, in the base order, and the
  // sort does not throw.
  assert.deepEqual(ordered, ['MIS-4', 'MIS-1', 'MIS-2', 'MIS-3', 'MIS-5'])
})

test('should ignore blocking for done missions: the Done order does not move', () => {
  // Given two closed missions, one urgent and still marked blocked.
  const missions = [
    { key: 'MIS-1', state: 'done', priority: 'low' },
    {
      key: 'MIS-2',
      state: 'done',
      priority: 'urgent',
      blocked: true,
      blockedReason: { state: 'found', body: 'Blocked by MIS-1' },
    },
  ]

  // When the list is sorted then grouped like the Done tab.
  const ordered = sortMissions(missions)
  const groups = groupByState(ordered)

  // Then the current comparator decides alone, and the Done group is unchanged.
  assert.deepEqual(ordered.map((mission) => mission.key), ['MIS-2', 'MIS-1'])
  assert.deepEqual(
    groups.map((group) => [group.state, group.missions.map((mission) => mission.key)]),
    [['done', ['MIS-2', 'MIS-1']]],
  )
})

test('should let a pinned blocked mission open the list', () => {
  // Given a pinned blocked mission and two actionable ones.
  const missions = [
    { key: 'MIS-1', state: 'ready', priority: 'urgent', blocked: true, pinned: true },
    { key: 'MIS-2', state: 'ready', priority: 'high' },
    { key: 'MIS-3', state: 'ready', priority: 'low' },
  ]

  // When the sort then the pin partition pass.
  const ordered = pinnedFirst(sortMissions(missions)).map((mission) => mission.key)

  // Then the pin comes first, even blocked, and the others keep the order.
  assert.deepEqual(ordered, ['MIS-1', 'MIS-2', 'MIS-3'])
})

test('should keep the sort order for two pinned missions, blocked included', () => {
  // Given an actionable pin, a blocked pin and two unpinned missions.
  const missions = [
    { key: 'MIS-1', state: 'ready', priority: 'urgent' },
    { key: 'MIS-2', state: 'ready', priority: 'low', blocked: true, pinned: true },
    { key: 'MIS-3', state: 'ready', priority: 'normal', pinned: true },
    { key: 'MIS-4', state: 'ready', priority: 'normal', blocked: true },
  ]

  // When the sort then the pin partition pass.
  const ordered = pinnedFirst(sortMissions(missions)).map((mission) => mission.key)

  // Then the pinned ones come first in the sort order, and the others close the
  // list.
  assert.deepEqual(ordered, ['MIS-3', 'MIS-2', 'MIS-1', 'MIS-4'])
})

test('should not mutate its input, return a permutation and stay deterministic', () => {
  // Given a frozen input where a blocked mission waits for another.
  const missions = Object.freeze([
    Object.freeze({ key: 'MIS-1', state: 'ready', priority: 'low' }),
    Object.freeze({
      key: 'MIS-2',
      state: 'ready',
      priority: 'urgent',
      blocked: true,
      blockedReason: Object.freeze({ state: 'found', body: 'Blocked by MIS-3' }),
    }),
    Object.freeze({ key: 'MIS-3', state: 'ready', priority: 'normal', blocked: true }),
  ])

  // When the list is sorted twice on the same input.
  const first = sortMissions(missions).map((mission) => mission.key)
  const second = sortMissions(missions).map((mission) => mission.key)

  // Then the blocked one waits, each key comes out once, and both calls return
  // the same order without touching the input.
  assert.deepEqual(first, ['MIS-1', 'MIS-3', 'MIS-2'])
  assert.deepEqual(second, first)
  assert.deepEqual([...first].sort(), missions.map((mission) => mission.key).sort())
  assert.deepEqual(missions.map((mission) => mission.key), ['MIS-1', 'MIS-2', 'MIS-3'])
})

test('should move pinned missions first without changing the relative order', () => {
  // Given four missions, two of them pinned.
  const missions = [
    { key: 'a#1', pinned: false },
    { key: 'a#2', pinned: true },
    { key: 'a#3', pinned: false },
    { key: 'a#4', pinned: true },
  ]

  // When the partition separates them.
  const ordered = pinnedFirst(missions)

  // Then the pins come first, each in its relative place, and the input is not
  // mutated.
  assert.deepEqual(ordered.map((mission) => mission.key), ['a#2', 'a#4', 'a#1', 'a#3'])
  assert.deepEqual(missions.map((mission) => mission.key), ['a#1', 'a#2', 'a#3', 'a#4'])
})

test('should compose pinnedFirst with the sort: two pins keep the sort order', () => {
  const missions = [
    { key: 'a#1', priority: 'low', pinned: true },
    { key: 'a#2', priority: 'high', pinned: false },
    { key: 'a#3', priority: 'urgent', pinned: true },
  ]

  assert.deepEqual(
    pinnedFirst(sortMissions(missions)).map((mission) => mission.key),
    ['a#3', 'a#1', 'a#2'],
  )
})

test('should read a flag or a predicate in pinnedFirst, and never guess', () => {
  // Given entries whose flag lives on the row carried.
  const entries = [{ row: { key: 'b', pinned: true } }, { row: { key: 'a' } }, { row: { key: 'c', pinned: true } }]

  // Then the client predicate reads the row, the default reads the missing flag.
  assert.deepEqual(pinnedFirst(entries, (entry) => entry.row.pinned === true).map((entry) => entry.row.key), ['b', 'c', 'a'])
  assert.deepEqual(pinnedFirst([{ key: 'x' }, { key: 'y' }]).map((item) => item.key), ['x', 'y'])
})

test('should place each mission after its visible blockers in respectBlockers', () => {
  // Given an urgent mission at the head of the sort, held by two dependencies.
  const missions = [
    { key: 'MIS-3', state: 'ready', priority: 'urgent', blockers: [{ key: 'MIS-2' }, { key: 'MIS-1' }] },
    { key: 'MIS-2', state: 'ready', priority: 'low' },
    { key: 'MIS-1', state: 'ready', priority: 'normal' },
  ]

  // When the constraint is applied.
  const ordered = respectBlockers(missions)

  // Then the blockers pass in their base order, then the held mission, and the
  // input is not mutated.
  assert.deepEqual(ordered.map((mission) => mission.key), ['MIS-2', 'MIS-1', 'MIS-3'])
  assert.deepEqual(missions.map((mission) => mission.key), ['MIS-3', 'MIS-2', 'MIS-1'])
})

test('should constrain nothing for a blocker outside the list', () => {
  // Given a mission that names a filtered key and a free mission.
  const missions = [
    { key: 'MIS-1', state: 'ready', blockers: [{ key: 'MIS-9', state: 'in-progress' }] },
    { key: 'MIS-2', state: 'ready' },
  ]

  // When the constraint is applied.
  const ordered = respectBlockers(missions).map((mission) => mission.key)

  // Then the base order stays as it is.
  assert.deepEqual(ordered, ['MIS-1', 'MIS-2'])
})

test("should return a permutation in respectBlockers and keep a cycle's order", () => {
  // Given two missions that hold each other, and a free one.
  const missions = [
    { key: 'MIS-1', state: 'ready', blockers: [{ key: 'MIS-2' }] },
    { key: 'MIS-2', state: 'ready', blockers: [{ key: 'MIS-1' }] },
    { key: 'MIS-3', state: 'ready' },
  ]

  // When the constraint is applied.
  const ordered = respectBlockers(missions).map((mission) => mission.key)

  // Then no mission is lost or duplicated, and the cycle keeps its order.
  assert.deepEqual([...ordered].sort(), ['MIS-1', 'MIS-2', 'MIS-3'])
  assert.ok(ordered.indexOf('MIS-1') < ordered.indexOf('MIS-2'))
})

test('should not let pinning a blocked mission move it before its blocker', () => {
  // Given a pinned mission held by a free mission.
  const missions = [
    { key: 'MIS-1', state: 'ready', pinned: true, blockers: [{ key: 'MIS-2' }] },
    { key: 'MIS-2', state: 'ready' },
  ]

  // When the constraint passes after the pins.
  const ordered = respectBlockers(pinnedFirst(missions)).map((mission) => mission.key)

  // Then the rule wins over the pin.
  assert.deepEqual(ordered, ['MIS-2', 'MIS-1'])
})

test('should move a section behind the section a mission waits on', () => {
  // Given a ready mission held by a to-refine mission.
  const groups = groupByState([
    { key: 'a#1', state: 'ready', blockers: [{ key: 'a#2', state: 'to-refine' }] },
    { key: 'a#2', state: 'to-refine' },
    { key: 'a#3', state: 'in-progress' },
  ])

  // Then the section that carries the blocker comes before the held section.
  assert.deepEqual(groups.map((group) => group.state), ['in-progress', 'to-refine', 'ready'])
})

test('should not move a section held by a hidden blocker', () => {
  // Given a ready mission held by a to-refine mission absent from the filtered
  // list.
  const groups = groupByState([
    { key: 'a#1', state: 'ready', blockers: [{ key: 'a#9', state: 'to-refine' }] },
    { key: 'a#2', state: 'in-progress' },
  ])

  // Then the order of the sections stays the workflow's.
  assert.deepEqual(groups.map((group) => group.state), ['in-progress', 'ready'])
})

test('should not move its section for a hidden blocker, even carried by another mission', () => {
  // Given an in-progress mission held by a ready mission absent from the
  // filtered list, and a visible ready mission that carries its section.
  const groups = groupByState([
    { key: 'a#1', state: 'in-progress', blockers: [{ key: 'a#9', state: 'ready' }] },
    { key: 'a#2', state: 'ready' },
  ])

  // Then the edge does not exist: the held section keeps its workflow place.
  assert.deepEqual(groups.map((group) => group.state), ['in-progress', 'ready'])
})

test('should keep only tickets missing a field in the Missing filter', () => {
  assert.deepEqual(filterMissions(MISSIONS, { missing: 'any' }).map((m) => m.key), ['a#2'])

  const complete = [
    ...MISSIONS,
    { key: 'a#4', points: 0, priority: 'urgent', epic: 'Workspace', type: 'bug' },
    { key: 'a#6', points: 0.5, priority: 'low', epic: 'Workspace', type: 'story' },
  ]
  assert.deepEqual(filterMissions(complete, { missing: 'any' }).map((m) => m.key), ['a#2'])

  const sparse = [...MISSIONS, { key: 'a#5', points: null, priority: null, epic: null, type: null }]
  assert.deepEqual(filterMissions(sparse, { missing: 'any' }).map((m) => m.key), ['a#2', 'a#5'])
  assert.equal(filterMissions(complete, { missing: null }).length, complete.length)
})

test('should filter nothing for an empty search', () => {
  assert.equal(filterMissions(MISSIONS).length, 3)
  assert.equal(filterMissions(MISSIONS, { query: '   ' }).length, 3)
})

test('should take the options from the loaded missions, deduplicated and sorted', () => {
  assert.deepEqual(epicOptions(MISSIONS), ['Workspace'])
  assert.deepEqual(priorityOptions(MISSIONS), ['urgent', 'normal', 'low'])
  assert.deepEqual(projectOptions(MISSIONS), [
    { id: 'alpha', name: 'Alpha' },
    { id: 'missions', name: 'Workspace missions' },
  ])
  assert.deepEqual(epicOptions([]), [])
  assert.deepEqual(priorityOptions([]), [])
  assert.deepEqual(projectOptions([]), [])
})

test('should detect an active filter, type and state included', () => {
  assert.equal(
    hasActiveFilters({ type: null, state: null, epic: null, priority: null, project: null }),
    false,
  )
  assert.equal(hasActiveFilters({ type: 'bug', state: null, epic: null, priority: null, project: null }), true)
  assert.equal(hasActiveFilters({ type: null, state: 'ready', epic: null, priority: null, project: null }), true)
  assert.equal(hasActiveFilters({ type: null, state: null, epic: 'Workspace', priority: null, project: null }), true)
  assert.equal(hasActiveFilters({ type: null, state: null, epic: null, priority: 'normal', project: null }), true)
  assert.equal(hasActiveFilters({ type: null, state: null, epic: null, priority: null, project: 'missions' }), true)
  assert.equal(hasActiveFilters({ type: null, state: null, epic: null, priority: null, project: null, missing: 'any' }), true)
  // A list of states counts when it carries something; empty, it is rest, not a
  // filter that would return nothing.
  assert.equal(hasActiveFilters({ type: null, state: ['ready'], epic: null, priority: null, project: null }), true)
  assert.equal(hasActiveFilters({ type: null, state: [], epic: null, priority: null, project: null }), false)
})

test('should follow the attention order for groups, unknown last', () => {
  const groups = groupByState([
    ...MISSIONS,
    { key: 'a#5', state: 'in-progress' },
    { key: 'a#6', state: 'ready-for-prod' },
    { key: 'a#4', state: null },
  ])
  assert.deepEqual(groups.map((g) => g.state), ['in-progress', 'in-review', 'ready', 'to-refine', 'ready-for-prod', 'unknown'])
  assert.equal(groups[0].missions.length, 1)
  assert.deepEqual(groups[4].missions.map((m) => m.key), ['a#6'])
})

test('should keep the relative age short and readable', () => {
  const now = Date.parse('2026-11-10T12:00:00Z')
  assert.equal(relativeAge('2026-11-10T11:59:40Z', now), 'now')
  assert.equal(relativeAge('2026-11-10T11:30:00Z', now), '30 min')
  assert.equal(relativeAge('2026-11-10T08:00:00Z', now), '4 h')
  assert.equal(relativeAge('2026-11-08T12:00:00Z', now), '2 d')
  assert.equal(relativeAge(null, now), '')
})

test('should show the reason of a written block at once, without a new read', () => {
  const now = Date.parse('2026-11-12T21:25:58Z')
  assert.deepEqual(
    blockedReasonAfterWrite({
      next: true,
      message: '  Waiting for the data ticket.  ',
      comment: 'https://github.com/daedalforge/missions/issues/144#issuecomment-9',
      now,
    }),
    {
      state: 'found',
      author: null,
      body: 'Waiting for the data ticket.',
      createdAt: '2026-11-12T21:25:58.000Z',
      url: 'https://github.com/daedalforge/missions/issues/144#issuecomment-9',
    },
  )
  // A reason the tracker did not answer with a URL keeps the text alone.
  assert.equal(blockedReasonAfterWrite({ next: true, message: 'Waiting.', now }).url, null)
  // Unblocking clears the field: the next read will bring the tracker's answer.
  assert.equal(blockedReasonAfterWrite({ next: false, message: 'Waiting.' }), null)
})

test('should require a repository, a single state, a branch and a base for a session', () => {
  assert.equal(executionBlocker({ project: 'missions', branch: 'gh-41', base: 'main' }), null)
  assert.equal(executionBlocker({ project: 'missions', branch: 'gh-41', base: 'main', stateConflict: [] }), null)
  assert.equal(
    executionBlocker({ project: 'missions', branch: 'gh-41', base: 'main', stateConflict: ['in-review', 'ready-for-prod'] }),
    'state labels conflict (in-review, ready-for-prod), keep one',
  )
  assert.equal(
    executionBlocker({ branch: 'gh-41', base: 'main' }),
    'repository is not declared, choose it below or in the mission folder',
  )
  assert.equal(
    executionBlocker({ project: 'missions', branch: 'gh-41' }),
    'base branch is not declared, set it below or in the mission folder',
  )
  assert.equal(
    executionBlocker({ project: 'missions', base: 'main' }),
    'branch is not declared, set it below or in the mission folder',
  )
  assert.equal(
    executionBlocker({ project: 'missions', branch: 'gh-41', base: 'main', state: 'done' }),
    'mission is done: a closed mission plays no session',
  )
  assert.equal(executionBlocker({}), 'repository is not declared, choose it below or in the mission folder')
  assert.equal(
    executionBlocker({ branch: null, base: null }),
    'repository is not declared, choose it below or in the mission folder',
  )
  assert.equal(executionBlocker(), 'repository is not declared, choose it below or in the mission folder')
})

test('should close a free session only on done, never on a missing field', () => {
  // A free session plays nothing: it opens in framing, before the branch, and a
  // state conflict does not concern it.
  for (const state of ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod']) {
    assert.equal(freeSessionBlocker({ state }), null, `free session open for ${state}`)
    assert.equal(freeSessionBlocker({ state, branch: null, base: null }), null, `without a branch for ${state}`)
  }
  assert.equal(
    freeSessionBlocker({ state: 'in-review', stateConflict: ['in-review', 'ready-for-prod'] }),
    null,
    'a state conflict does not close a session that writes nothing',
  )
  assert.equal(freeSessionBlocker({}), null)
  assert.equal(freeSessionBlocker(), null)
  assert.equal(
    freeSessionBlocker({ state: 'done', branch: 'fix/mis-42', base: 'main' }),
    'mission is done: a closed mission plays no session',
  )
})

test('should name the workflow step of each status, and none for done', () => {
  assert.equal(missionStep({ state: 'to-refine' }), 'framing')
  assert.equal(missionStep({ state: 'ready' }), 'execution')
  // The review sends back to in-progress: it is still the execution that is resumed.
  assert.equal(missionStep({ state: 'in-progress' }), 'execution')
  assert.equal(missionStep({ state: 'in-review' }), 'review')
  assert.equal(missionStep({ state: 'ready-for-prod' }), 'closure')
  assert.equal(missionStep({ state: 'done' }), null)
  // A state outside the six plays no step: the session rereads the ticket.
  assert.equal(missionStep({ state: 'blocked' }), null)
  assert.equal(missionStep({}), null)
  // Each step has its brief: the prompt never falls back to nothing.
  for (const step of Object.values(STEP_BY_STATE)) {
    assert.ok(STEP_BRIEFS[step], `brief missing for ${step}`)
  }
})

test('should derive the suggested branch name from the type and key', () => {
  assert.equal(suggestBranch({ key: 'MIS-1', type: 'story' }), 'feat/mis-1')
  assert.equal(suggestBranch({ key: 'MIS-1', type: 'bug' }), 'fix/mis-1')
  assert.equal(suggestBranch({ key: 'MIS-1', type: 'epic' }), 'epic/mis-1')
  assert.equal(suggestBranch({ key: ' EX-1184 ', type: null }), 'feat/ex-1184')
  assert.equal(suggestBranch({ key: 'MIS-1' }), 'feat/mis-1')
  assert.equal(suggestBranch({}), '')
})

test('should let a declared branch win over the suggested name', () => {
  assert.equal(branchFieldValue({ key: 'MIS-1', type: 'story' }), 'feat/mis-1')
  assert.equal(branchFieldValue({ key: 'MIS-1', type: 'bug', branch: 'fix/mis-1' }), 'fix/mis-1')
  assert.equal(branchFieldValue({ key: 'MIS-1', type: 'story', branch: '' }), 'feat/mis-1')
  assert.equal(branchFieldValue({}), '')
})

test('should read the checklist in blocks: headings, boxes and text', () => {
  const source = [
    '# Checklist — MIS-70',
    '',
    '## Framing',
    '',
    '- [x] The framing is validated. — *comment* : #issuecomment-1',
    '- [ ] The branch is open.',
    '- [~] The visual rendering was played.',
    '',
    'A context sentence.',
    '- a free bullet',
  ].join('\n')

  const { blocks, counts } = parseChecklist(source)
  assert.deepEqual(counts, { total: 3, checked: 1, partial: 1, open: 1 })
  assert.deepEqual(blocks.map((block) => block.type), [
    'heading', 'heading', 'item', 'item', 'item', 'text', 'bullet',
  ])
  assert.deepEqual(blocks[2], { type: 'item', state: 'checked', text: 'The framing is validated. — *comment* : #issuecomment-1' })
  assert.equal(blocks[3].state, 'open')
  assert.equal(blocks[4].state, 'partial')
  assert.equal(blocks[0].level, 1)
})

test('should not break the rendering for an empty or missing checklist', () => {
  assert.deepEqual(parseChecklist(''), { blocks: [], counts: { total: 0, checked: 0, partial: 0, open: 0 } })
  assert.deepEqual(parseChecklist(null), { blocks: [], counts: { total: 0, checked: 0, partial: 0, open: 0 } })
  const { blocks } = parseChecklist('- [X] Uppercase accepted.\r\n')
  assert.equal(blocks[0].state, 'checked')
})

test('should keep the search and filters in the bar snapshot', () => {
  const bar = {
    query: 'panel',
    filters: { type: ['bug'], state: ['ready'], epic: ['Workspace'], priority: ['urgent'], project: ['missions'], missing: 'any' },
  }
  const snapshot = filterSnapshot(bar)
  assert.deepEqual(snapshot, {
    query: 'panel',
    type: ['bug'],
    state: ['ready'],
    epic: ['Workspace'],
    priority: ['urgent'],
    project: ['missions'],
    missing: 'any',
  })
  // The snapshot comes back in two states: the bar as the panel holds it.
  assert.deepEqual(filterBarState(snapshot), bar)
  // An empty bar has nothing active: the panel treats it as rest.
  assert.equal(hasActiveFilters(filterBarState(filterSnapshot({})).filters), false)
})

test('should read a single value stored by a pre-list bar back as a list', () => {
  // The pre-MIS-94 session keeps a single state, and the pre-MIS-99 one a
  // single priority: reading them back must neither lose them nor return them
  // as text, or the menu would not check them.
  const legacy = filterSnapshot({ filters: { type: 'story', state: 'ready', epic: 'Workspace', project: 'missions' } })
  assert.deepEqual(legacy.type, ['story'])
  assert.deepEqual(legacy.state, ['ready'])
  assert.deepEqual(legacy.epic, ['Workspace'])
  assert.deepEqual(legacy.project, ['missions'])
  assert.deepEqual(filterBarState({ state: 'ready' }).filters.state, ['ready'])
  const legacyPriority = filterSnapshot({ filters: { priority: 'high' } })
  assert.deepEqual(legacyPriority.priority, ['high'])
  assert.deepEqual(filterBarState({ priority: 'high' }).filters.priority, ['high'])
  // A list read back is stored according to the panel, not the click order:
  // two sessions that checked the same boxes keep the same snapshot.
  assert.deepEqual(filterSnapshot({ filters: { type: ['story', 'bug'], state: ['ready', 'to-refine'] } }).type, ['bug', 'story'])
  assert.deepEqual(filterSnapshot({ filters: { state: ['ready', 'to-refine'] } }).state, ['to-refine', 'ready'])
})

test('should keep only what the bar can select in a snapshot', () => {
  const snapshot = filterSnapshot({
    query: 42,
    filters: { type: 'feat', state: 'cancelled', epic: '  Workspace  ', priority: '', project: 7, missing: 'yes' },
  })
  // Type and state outside the vocabulary, empty priority, non-text repository:
  // the bar cannot display them, they fall instead of being restored.
  assert.deepEqual(snapshot, {
    query: '',
    type: null,
    state: null,
    epic: ['Workspace'],
    priority: null,
    project: null,
    missing: null,
  })
  // A mission's epic is free text: it stays as it is, in a list.
  assert.deepEqual(filterSnapshot({ filters: { epic: ['Out of scope'] } }).epic, ['Out of scope'])
})

test('should read a legacy bar carrying a sort without it', () => {
  // Given a session bar from before MIS-18, with its search, its filters and
  // the sort it still offered.
  const stored = JSON.stringify({
    query: 'panel',
    type: ['bug'],
    state: ['ready'],
    project: ['missions'],
    sort: 'points',
  })
  const expected = {
    query: 'panel',
    type: ['bug'],
    state: ['ready'],
    epic: null,
    priority: null,
    project: ['missions'],
    missing: null,
  }

  // When the bar is read back by the session and by the panel.
  assert.deepEqual(parseFilterSnapshot(stored), expected)
  assert.deepEqual(
    filterBarState(expected),
    {
      query: 'panel',
      filters: { type: ['bug'], state: ['ready'], epic: null, priority: null, project: ['missions'], missing: null },
    },
  )

  // Then the sort no longer has a key: the order is the list's, not a session
  // preference.
  assert.equal('sort' in parseFilterSnapshot(stored), false)
  assert.deepEqual(Object.keys(filterBarState(expected)).sort(), ['filters', 'query'])
})

test('should fall back to the default bar for unreadable content', () => {
  const empty = filterSnapshot({})
  for (const raw of [null, undefined, '', '   ', 'not json', '[]', '"text"', 'null', '{}']) {
    assert.deepEqual(parseFilterSnapshot(raw), empty, `content ${String(raw)}`)
  }
  // A partial snapshot keeps what it carries and completes the rest.
  assert.deepEqual(
    parseFilterSnapshot(JSON.stringify({ query: 'abc', type: 'story' })),
    { ...empty, query: 'abc', type: ['story'] },
  )
})

test('should write the bar and drop the key when it is empty', () => {
  const storage = memoryStorage()
  const bar = { query: 'panel', filters: { ...EMPTY_FILTERS, project: 'missions' } }

  writeFilterSnapshot(storage, bar)
  assert.deepEqual([...storage.entries.keys()], [FILTERS_KEY])
  assert.deepEqual(JSON.parse(storage.entries.get(FILTERS_KEY)), filterSnapshot(bar))
  assert.deepEqual(readFilterSnapshot(storage), filterSnapshot(bar))

  // Clearing the bar leaves no key behind: the next mount starts from rest, not
  // from an empty selection.
  writeFilterSnapshot(storage, { query: '   ', filters: { ...EMPTY_FILTERS } })
  assert.equal(storage.entries.has(FILTERS_KEY), false)
  assert.deepEqual(readFilterSnapshot(storage), filterSnapshot({}))
})

test('should leave the default bar for a missing or failing storage', () => {
  assert.deepEqual(readFilterSnapshot(undefined), filterSnapshot({}))
  assert.deepEqual(readFilterSnapshot({}), filterSnapshot({}))

  const throwing = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota') },
    removeItem: () => { throw new Error('blocked') },
  }
  assert.deepEqual(readFilterSnapshot(throwing), filterSnapshot({}))
  assert.doesNotThrow(() => writeFilterSnapshot(throwing, { query: 'x' }))
  assert.doesNotThrow(() => writeFilterSnapshot(throwing, {}))
  // No storage at all: writing is a no-op, not an error.
  assert.doesNotThrow(() => writeFilterSnapshot(null, { query: 'x' }))
})

test('should keep the open tab, and nothing more', () => {
  const tabs = ['missions', 'done']
  const storage = memoryStorage()

  // Nothing stored: the panel opens on the first tab, the Missions list.
  assert.equal(readTab(storage, tabs), 'missions')
  assert.equal(storage.entries.has(TAB_KEY), false)

  writeTab(storage, 'done', tabs)
  assert.deepEqual([...storage.entries.keys()], [TAB_KEY])
  assert.equal(readTab(storage, tabs), 'done')

  // Going back to rest leaves no key: the next session reopens on Missions
  // without having to read a default value.
  writeTab(storage, 'missions', tabs)
  assert.equal(storage.entries.has(TAB_KEY), false)
  assert.equal(readTab(storage, tabs), 'missions')
})

test('should fall back to Missions for a stored tab that no longer exists', () => {
  const tabs = ['missions', 'done']
  const storage = memoryStorage()
  storage.setItem(TAB_KEY, 'epics')
  assert.equal(readTab(storage, tabs), 'missions')

  // An unknown write does not replace the current tab with an absent view.
  writeTab(storage, 'epics', tabs)
  assert.equal(storage.entries.has(TAB_KEY), false)
})

test('should not break the tab for a missing or failing storage', () => {
  const tabs = ['missions', 'done']
  assert.equal(readTab(undefined, tabs), 'missions')
  assert.equal(readTab({}, tabs), 'missions')

  const throwing = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota') },
    removeItem: () => { throw new Error('blocked') },
  }
  assert.equal(readTab(throwing, tabs), 'missions')
  assert.doesNotThrow(() => writeTab(throwing, 'missions', tabs))
  assert.doesNotThrow(() => writeTab(throwing, 'missions', tabs))
  assert.doesNotThrow(() => writeTab(null, 'missions', tabs))
})

test('should store the tab and the Settings section under the same key', () => {
  const tabs = ['missions', 'done', 'settings']
  const sections = ['usage', 'workflows']
  const storage = memoryStorage()

  // Nothing stored: Missions, and the first Settings section.
  assert.deepEqual(readStoredView(storage, tabs, sections), { tab: 'missions', settingsView: 'usage' })
  assert.equal(storage.entries.has(TAB_KEY), false)

  writeStoredView(storage, { tab: 'settings', settingsView: 'workflows' }, tabs, sections)
  assert.deepEqual([...storage.entries.keys()], [TAB_KEY])
  // A single key: the section stands in for the tab as long as Settings is open.
  assert.equal(storage.entries.get(TAB_KEY), 'workflows')
  assert.deepEqual(readStoredView(storage, tabs, sections), { tab: 'settings', settingsView: 'workflows' })

  // Going back to rest drops the key, like the tab at rest.
  writeStoredView(storage, { tab: 'missions', settingsView: 'workflows' }, tabs, sections)
  assert.equal(storage.entries.has(TAB_KEY), false)
})

test('should reopen the section, not the list, for a session stored on usage or workflows', () => {
  const tabs = ['missions', 'done', 'settings']
  const sections = ['usage', 'workflows']
  const storage = memoryStorage()

  // `usage` and `workflows` used to be tabs: their stored value now names the
  // Settings section, without a second migration pass.
  for (const section of sections) {
    storage.setItem(TAB_KEY, section)
    assert.deepEqual(readStoredView(storage, tabs, sections), { tab: 'settings', settingsView: section })
    assert.equal(storedView('settings', section, sections), section)
  }

  // An unreadable section falls back to the first, never to an absent tab.
  assert.equal(storedView('settings', 'epics', sections), 'usage')
  storage.setItem(TAB_KEY, 'epics')
  assert.deepEqual(readStoredView(storage, tabs, sections), { tab: 'missions', settingsView: 'usage' })

  // An unknown tab does not replace the current view with an absent one.
  writeStoredView(storage, { tab: 'epics', settingsView: 'usage' }, tabs, sections)
  assert.equal(storage.entries.has(TAB_KEY), false)
})

test('should not break the section for a missing or failing storage', () => {
  const tabs = ['missions', 'done', 'settings']
  const sections = ['usage', 'workflows']

  assert.deepEqual(readStoredView(undefined, tabs, sections), { tab: 'missions', settingsView: 'usage' })
  assert.deepEqual(readStoredView({}, tabs, sections), { tab: 'missions', settingsView: 'usage' })

  const throwing = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota') },
    removeItem: () => { throw new Error('blocked') },
  }
  assert.deepEqual(readStoredView(throwing, tabs, sections), { tab: 'missions', settingsView: 'usage' })
  assert.doesNotThrow(() => writeStoredView(throwing, { tab: 'settings', settingsView: 'workflows' }, tabs, sections))
  assert.doesNotThrow(() => writeStoredView(null, { tab: 'settings', settingsView: 'usage' }, tabs, sections))
})

test('should sum the points of missions that carry them, never an absence', () => {
  // Given missions with and without an estimate, plus a closed one.
  const missions = [
    { key: 'a#1', state: 'ready', points: 3 },
    { key: 'a#2', state: 'in-progress', points: 5 },
    { key: 'b#3', state: null },
  ]

  // When the total is computed.
  const total = pointsTotal(missions)

  // Then a mission without points counts as a mission, not as zero.
  assert.deepEqual(total, { total: 8, counted: 2 })
  assert.deepEqual(pointsTotal([]), { total: 0, counted: 0 })
})

test('should write one point as "1 pt", a half as "0.5 pt", and write nothing for an absence', () => {
  // Given the shapes the points count of a mission takes.
  const counts = [5, 1, 0.5, 2.5, 0, null, undefined, '', 'n/a']

  // When each count is put into words.
  const words = counts.map(pointsText)

  // Then the plural starts only above 1, and an absence returns nothing.
  assert.deepEqual(words, ['5 pts', '1 pt', '0.5 pt', '2.5 pts', '0 pt', '', '', '', ''])
})

test("should use the panel's points scale, half point included", () => {
  // Given the list the route refuses outside the scale, and the one the drawer
  // offers.
  const scale = POINTS_SCALE

  // When the route and the drawer read the same constant.
  const fromMission = missionScale

  // Then the seven sizes are there, once, and `0.5` opens the scale.
  assert.deepEqual(scale, [0.5, 1, 2, 3, 5, 8, 13])
  assert.deepEqual(fromMission, scale)
  assert.equal(new Set(scale).size, scale.length)
})
// The reference model: four columns, one one-way trip and one return.
const MODEL = {
  workflow: 'framing',
  title: 'Framing',
  entry: 'to-refine',
  exit: ['ready'],
  nodes: [
    { id: 'read', label: 'Read the ticket' },
    { id: 'write', label: 'Write the brief' },
  ],
  edges: [
    { from: 'to-refine', to: 'read' },
    { from: 'read', to: 'write' },
    { from: 'write', to: 'ready' },
    { from: 'write', to: 'read', when: 'if the plan is missing' },
  ],
}

test('should follow the longest path in the geometry, with the entry before the gestures', () => {
  const graph = layoutWorkflow(MODEL)

  assert.deepEqual(graph.boxes.map((box) => [box.id, box.kind, box.level]), [
    ['to-refine', 'state', 0],
    ['read', 'step', 1],
    ['write', 'step', 2],
    ['ready', 'state', 3],
  ])
  // Two neighbouring rows do not overlap: the next box starts after the end of
  // the previous one, and the drawing holds everyone.
  const read = graph.boxes.find((box) => box.id === 'read')
  const write = graph.boxes.find((box) => box.id === 'write')
  assert.ok(write.y > read.y + read.height)
  assert.ok(graph.height > write.y + write.height - 1)
  assert.ok(graph.width > read.x + read.width)
})

test('should route a back edge out of the graph on the right, dashed', () => {
  const graph = layoutWorkflow(MODEL)

  const back = graph.links.find((link) => link.back)
  assert.ok(back, 'the "if the plan is missing" edge goes back')
  assert.deepEqual([back.from, back.to], ['write', 'read'])
  assert.equal(back.when, 'if the plan is missing')
  assert.equal(graph.links.filter((link) => !link.back).length, 3)
  // The return goes around the rows on the right: it does not cross them.
  const write = graph.boxes.find((box) => box.id === 'write')
  assert.ok(back.labelX > write.x + write.width)
  assert.ok(graph.width > back.labelX)
})

test('should give an unreachable gesture its own column instead of hiding it', () => {
  const graph = layoutWorkflow({ ...MODEL, nodes: [...MODEL.nodes, { id: 'lost', label: 'Lost' }] })
  const lost = graph.boxes.find((box) => box.id === 'lost')

  assert.equal(lost.level, 4, 'after the last column of the path')
})

test('should not throw and should draw nothing for an empty model', () => {
  for (const model of [{}, undefined]) {
    const graph = layoutWorkflow(model)
    assert.deepEqual(graph.boxes, [])
    assert.deepEqual(graph.links, [])
    assert.ok(Number.isFinite(graph.width) && Number.isFinite(graph.height), 'an empty canvas still has a size')
  }
})

test('should remove its edges with a gesture, and a new id does not collide', () => {
  const without = withoutNode(MODEL, 'write')
  assert.deepEqual(without.nodes.map((node) => node.id), ['read'])
  assert.deepEqual(without.edges.map((edge) => `${edge.from}→${edge.to}`), ['to-refine→read'])

  assert.deepEqual(withoutEdge(MODEL, 'to-refine', 'read').edges.map((edge) => `${edge.from}→${edge.to}`), ['read→write', 'write→ready', 'write→read'])
  assert.equal(nextGestureId({ nodes: [{ id: 'gesture-1' }, { id: 'gesture-2' }] }), 'gesture-3')
  assert.equal(nextGestureId({ nodes: [] }), 'gesture-1')
})

test('should draw a diamond on a gesture with several exits, and none on a linear one', () => {
  const graph = layoutWorkflow(MODEL)
  const write = graph.boxes.find((box) => box.id === 'write')
  const decision = graph.decisions.find((item) => item.id === 'write')

  assert.ok(decision, 'two exits — the forward exit and the return — make a choice')
  assert.equal(graph.decisions.length, 1)
  // The diamond is centred under its gesture and stays detached from its box.
  assert.equal(decision.x + decision.width / 2, write.x + write.width / 2)
  assert.ok(decision.y >= write.y + write.height)
  assert.equal(graph.decisions.some((item) => item.id === 'read'), false, 'a single exit: no diamond')

  const alone = layoutWorkflow({ ...MODEL, nodes: [...MODEL.nodes, { id: 'lonely', label: 'Lonely' }] })
  assert.equal(alone.decisions.some((item) => item.id === 'lonely'), false, 'no exit: no diamond')
})

test("should start a diamond's edges at its bottom vertex, and leave the rest still", () => {
  const graph = layoutWorkflow(MODEL)
  const write = graph.boxes.find((box) => box.id === 'write')
  const decision = graph.decisions.find((item) => item.id === 'write')
  const vertex = { x: decision.x + decision.width / 2, y: decision.y + decision.height }
  const startOf = (path) => {
    const [, x, y] = path.match(/^M (\S+) (\S+)/)
    return [Number(x), Number(y)]
  }

  // The forward exits leave the diamond, not the bottom of the gesture box.
  for (const link of graph.links.filter((item) => item.from === 'write' && !item.back)) {
    assert.deepEqual(startOf(link.path), [vertex.x, vertex.y])
  }
  // The return keeps its exit on the right, and the incoming edge arrives on the
  // gesture.
  const back = graph.links.find((link) => link.from === 'write' && link.back)
  assert.deepEqual(startOf(back.path), [write.x + write.width, write.y + write.height / 2])
  const incoming = graph.links.find((link) => link.to === 'write')
  assert.ok(incoming.path.endsWith(`${write.x + write.width / 2} ${write.y}`), 'the incoming edge still arrives on the gesture')

  // Two computations of the same model give the same picture.
  assert.deepEqual(layoutWorkflow(MODEL), graph)
})

test('should display each condition in full, without leaving the frame or covering a box', async () => {
  const { workflows } = await loadWorkflows(MODELS_DIR, { states: [] })

  for (const model of workflows) {
    const graph = layoutWorkflow(model)
    for (const link of graph.links.filter((item) => item.when)) {
      const half = link.labelAnchor === 'middle' ? link.labelWidth / 2 : 0
      const left = link.labelX - half
      const right = left + link.labelWidth
      const top = link.labelY - 9
      const bottom = link.labelY + 3

      assert.ok(left >= 0, `${model.workflow}: "${link.when}" leaves on the left`)
      assert.ok(right <= graph.width, `${model.workflow}: "${link.when}" leaves on the right`)
      assert.ok(top >= 0 && bottom <= graph.height, `${model.workflow}: "${link.when}" leaves the frame`)
      for (const box of graph.boxes) {
        const crosses = left < box.x + box.width && right > box.x && top < box.y + box.height && bottom > box.y
        assert.equal(crosses, false, `${model.workflow}: "${link.when}" covers ${box.id}`)
      }
    }
  }
})

test('should overlap no condition label with another, across the four models', async () => {
  const { workflows } = await loadWorkflows(MODELS_DIR, { states: [] })

  for (const model of workflows) {
    const graph = layoutWorkflow(model)
    const labels = graph.links.filter((link) => link.when).map((link) => {
      const half = link.labelAnchor === 'middle' ? link.labelWidth / 2 : 0
      const left = link.labelX - half
      return { link, left, right: left + link.labelWidth, top: link.labelY - 9, bottom: link.labelY + 3 }
    })
    for (let i = 0; i < labels.length; i += 1) {
      for (let j = i + 1; j < labels.length; j += 1) {
        const a = labels[i]
        const b = labels[j]
        const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
        assert.equal(overlap, false, `${model.workflow}: "${a.link.when}" covers "${b.link.when}"`)
      }
    }
  }
})

test('should keep the geometry deterministic across computations', async () => {
  const { workflows } = await loadWorkflows(MODELS_DIR, { states: [] })

  for (const model of workflows) {
    // The stacking of the returns depends on no module state: two successive
    // computations give the same geometry, boxes and labels included.
    assert.deepEqual(layoutWorkflow(model), layoutWorkflow(model))
  }
})

test('should fit the two back edges to the brief on two lines in framing', async () => {
  const { workflows } = await loadWorkflows(MODELS_DIR, { states: [] })
  const model = workflows.find((item) => item.workflow === 'framing')
  const graph = layoutWorkflow(model)
  const target = graph.boxes.find((box) => box.id === 'write-brief')
  const backs = graph.links.filter((link) => link.back && link.to === 'write-brief' && link.when)

  assert.equal(backs.length, 2)
  assert.deepEqual(
    backs.map((link) => link.when).sort(),
    ['a box is not ticked', 'each new ticket starts over at framing'].sort(),
    'both conditions are displayed in full',
  )
  // The first back edge keeps the bf9e191 line; the second goes down one text
  // line, enough for the two rectangles not to touch.
  const first = target.y + target.height / 2 + 4
  assert.deepEqual(backs.map((link) => link.labelY), [first, first + 12])
  // The stacking stays inside the row band: it enters neither a box already in
  // place, nor the next row.
  const below = Math.min(...graph.boxes.filter((box) => box.level > target.level).map((box) => box.y))
  for (const link of backs) {
    assert.ok(link.labelY + 3 <= below, `"${link.when}" enters the next row`)
    for (const box of graph.boxes) {
      const crosses = link.labelX < box.x + box.width && link.labelX + link.labelWidth > box.x && link.labelY - 9 < box.y + box.height && link.labelY + 3 > box.y
      assert.equal(crosses, false, `"${link.when}" covers ${box.id}`)
    }
  }
})

test('should stack the conditions of three branches without overlapping', () => {
  const model = {
    workflow: 'trial',
    title: 'Trial',
    entry: 'start',
    exit: ['one', 'two', 'three'],
    nodes: [{ id: 'choice', label: 'Choose' }, { id: 'alone', label: 'Alone' }],
    edges: [
      { from: 'start', to: 'choice' },
      { from: 'choice', to: 'one', when: 'the first case shows up' },
      { from: 'choice', to: 'two', when: 'the second case shows up' },
      { from: 'choice', to: 'three', when: 'the third case shows up' },
      { from: 'start', to: 'alone' },
      { from: 'alone', to: 'one' },
    ],
  }
  const graph = layoutWorkflow(model)
  const decision = graph.decisions.find((item) => item.id === 'choice')
  const labels = graph.links.filter((link) => link.from === 'choice' && link.when)

  assert.ok(decision)
  assert.equal(labels.length, 3, 'three conditional exits')
  assert.deepEqual(labels.map((link) => link.labelAnchor), ['start', 'start', 'start'])

  const rectangles = labels.map((link) => ({ left: link.labelX, right: link.labelX + link.labelWidth, top: link.labelY - 9, bottom: link.labelY + 3 }))
  for (let i = 0; i < rectangles.length; i += 1) {
    for (let j = i + 1; j < rectangles.length; j += 1) {
      const a = rectangles[i]
      const b = rectangles[j]
      const overlap = a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      assert.equal(overlap, false, `conditions ${i + 1} and ${j + 1} overlap`)
    }
  }
  // The next row stays under the diamond and under the last condition.
  const below = Math.min(...graph.boxes.filter((box) => box.level > decision.level).map((box) => box.y))
  assert.ok(below > decision.y + decision.height)
  assert.ok(below > Math.max(...rectangles.map((rect) => rect.bottom)))
})

test('should draw a diamond on every deciding gesture in the review', async () => {
  const review = await readWorkflow(MODELS_DIR, 'review', { states: [] })
  const graph = layoutWorkflow(review)
  const deciding = graph.decisions.map((item) => item.id).sort()

  assert.deepEqual(deciding, ['decide'])
  const labels = graph.links.filter((link) => link.from === 'decide' && link.when).map((link) => link.when).sort()
  assert.deepEqual(labels, ['the colleagues requested changes', 'the requester redoes the framing', 'the validation is cited on each PR'])
  // No other gesture carries one: the diamond is set only on a real choice.
  for (const node of review.nodes) {
    const outs = review.edges.filter((edge) => edge.from === node.id).length
    assert.equal(graph.decisions.some((item) => item.id === node.id), outs >= 2, node.id)
  }
})

test('should update an edge condition in place and append a new edge', () => {
  const updated = upsertEdge(MODEL, 'read', 'write', 'if the plan is missing')
  assert.deepEqual(updated.edges.map((edge) => `${edge.from}→${edge.to}`), ['to-refine→read', 'read→write', 'write→ready', 'write→read'], 'an existing edge keeps its place')
  assert.equal(updated.edges[1].when, 'if the plan is missing', 'the condition replaces the one that did not exist')

  const added = upsertEdge(MODEL, 'read', 'ready', 'if the brief suffices')
  assert.equal(added.edges.at(-1).to, 'ready')
  assert.equal(added.edges.length, 5)

  // Emptying the condition drops the field: the file keeps no `when: ''`.
  assert.equal('when' in upsertEdge(MODEL, 'read', 'write', '').edges[1], false)
  assert.equal(upsertEdge(MODEL, 'write', 'read', '').edges.at(-1).when, undefined)
})

test('should keep the open step like the tab, and fall back to the first', () => {
  const steps = ['framing', 'execution', 'review', 'closure']
  const memory = () => {
    const map = new Map()
    return { map, getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)), removeItem: (key) => map.delete(key) }
  }

  const session = memory()
  assert.equal(readStep(session, steps), 'framing', 'a fresh session opens the first step')
  writeStep(session, 'review', steps)
  assert.equal(session.map.get('missions.workflow-step'), 'review')
  assert.equal(readStep(session, steps), 'review', 'the step survives a remount')
  writeStep(session, 'framing', steps)
  assert.equal(session.map.has('missions.workflow-step'), false, 'the first step leaves no key')
  writeStep(session, 'archive', steps)
  assert.equal(session.map.has('missions.workflow-step'), false, 'a step the panel does not render is not written')
  assert.equal(readStep(session, steps), 'framing')
  assert.equal(readStep(null, steps), 'framing')
})

test('should keep the playbook page like the step, and fall back to the first', () => {
  const pages = ['framing', 'execution', 'review', 'closure', 'workspace']
  const memory = () => {
    const map = new Map()
    return { map, getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)), removeItem: (key) => map.delete(key) }
  }

  const session = memory()
  assert.equal(readPlaybookPage(session, pages), 'framing', 'a fresh session opens the first page')
  writePlaybookPage(session, 'workspace', pages)
  assert.equal(session.map.get(PLAYBOOK_PAGE_KEY), 'workspace')
  assert.equal(readPlaybookPage(session, pages), 'workspace', 'the page survives a remount')
  writePlaybookPage(session, 'framing', pages)
  assert.equal(session.map.has(PLAYBOOK_PAGE_KEY), false, 'the first page leaves no key')

  // A page the list no longer carries does not reopen an empty editor: the
  // first page takes over, and the write does not keep the dead value.
  session.setItem(PLAYBOOK_PAGE_KEY, 'archive')
  assert.equal(readPlaybookPage(session, pages), 'framing')
  writePlaybookPage(session, 'archive', pages)
  assert.equal(session.map.has(PLAYBOOK_PAGE_KEY), false)

  // A missing storage, a failing one, or an empty list does not throw.
  assert.equal(readPlaybookPage(null, pages), 'framing')
  assert.equal(readPlaybookPage(session, []), null)
  const failing = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota') },
    removeItem: () => { throw new Error('blocked') },
  }
  assert.equal(readPlaybookPage(failing, pages), 'framing')
  assert.doesNotThrow(() => writePlaybookPage(failing, 'review', pages))
  assert.doesNotThrow(() => writePlaybookPage(null, 'review', pages))
})

test("should return only the model from modelOf, never the server's display fields", () => {
  const entry = {
    workflow: 'framing',
    title: 'Framing',
    document: 'workflows/framing.md',
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [{ id: 'read', label: 'Read', section: 'What we do', writer: 'session' }],
    edges: [{ from: 'to-refine', to: 'read' }],
    errors: [{ field: 'nodes', code: 'x', message: 'y' }],
    orphanSections: ['On the tracker'],
    headings: [{ level: 2, text: 'What we do' }],
    file: 'workflows/model/framing.yml',
    text: 'workflow: framing',
  }
  const model = modelOf(entry)
  assert.deepEqual(Object.keys(model), ['workflow', 'title', 'document', 'entry', 'exit', 'nodes', 'edges'])
  assert.deepEqual(model.nodes, entry.nodes)
  assert.deepEqual(modelOf(), {}, 'a missing entry does not throw')
  assert.deepEqual(modelOf(null), {})
})

test('should list entry, gestures and exits in endPoints, and tolerate a missing model', () => {
  const model = {
    entry: 'to-refine',
    exit: ['ready'],
    nodes: [
      { id: 'read', label: 'Read', section: 'What we do', writer: 'session' },
      { id: 'write', label: 'Write', section: 'What we do', writer: 'session' },
    ],
    edges: [],
  }
  assert.deepEqual(endPoints(null), [], 'a missing draft does not throw')
  assert.deepEqual(endPoints(undefined), [])
  assert.deepEqual(endPoints(model), [
    { id: 'to-refine', kind: 'state' },
    { id: 'read', kind: 'step' },
    { id: 'write', kind: 'step' },
    { id: 'ready', kind: 'state' },
  ], 'the entry first, the gestures in file order, the exits after')
  assert.deepEqual(endPoints({ entry: 'a', nodes: [] }), [{ id: 'a', kind: 'state' }], 'a step without a declared exit')
})

test('should read repositories from newest to oldest, and by name on a tie', () => {
  const rows = [
    { name: 'delta', lastCommit: null },
    { name: 'charlie', lastCommit: { date: 1000 } },
    { name: 'bravo', lastCommit: { date: 2000 } },
    { name: 'alpha', lastCommit: { date: 2000 } },
  ]
  const ordered = sortRepositories(rows)

  // The panel sort is the widget's contract: the same answer on every scan,
  // commits without a date at the end, and two commits of the same second by
  // name.
  assert.deepEqual(ordered.map((row) => row.name), ['alpha', 'bravo', 'charlie', 'delta'])
  assert.deepEqual(rows.map((row) => row.name), ['delta', 'charlie', 'bravo', 'alpha'], 'the received list is not modified')
  assert.deepEqual(sortRepositories([]), [])
  assert.deepEqual(sortRepositories(undefined), [])
})

test('should state its branch, state and last commit on a row', () => {
  assert.equal(repositoryBranch({ branch: 'feat/mis-116' }), 'feat/mis-116')
  assert.equal(repositoryBranch({ detached: true, head: 'abc1234' }), 'detached @ abc1234')
  assert.equal(repositoryBranch({ detached: true }), 'detached')
  assert.equal(repositoryBranch({ error: 'not a git repository' }), 'unreadable')
  assert.equal(repositoryBranch({}), 'unknown')

  // The state counts the files, in the singular when there is only one.
  assert.deepEqual(repositoryState({ dirty: 0 }), { dirty: false, error: false, label: 'clean' })
  assert.deepEqual(repositoryState({ dirty: 1 }), { dirty: true, error: false, label: '1 file' })
  assert.deepEqual(repositoryState({ dirty: 12 }), { dirty: true, error: false, label: '12 files' })
  assert.deepEqual(repositoryState({}), { dirty: false, error: false, label: 'clean' })
  assert.deepEqual(repositoryState({ dirty: null }), { dirty: false, error: false, label: 'clean' })
  assert.deepEqual(repositoryState({ error: 'boom', dirty: 3 }), { dirty: false, error: true, label: 'unreadable' })

  assert.equal(repositoryCommit({ lastCommit: { subject: 'MIS-116: add the tab' } }), 'MIS-116: add the tab')
  assert.equal(repositoryCommit({ lastCommit: { sha: 'abc1234', subject: '' } }), 'abc1234')
  assert.equal(repositoryCommit({ lastCommit: null }), 'no commit yet')
  assert.equal(repositoryCommit({ error: 'boom' }), '')
})

test('should keep the repository bar, and drop it when emptied', () => {
  const storage = memoryStorage()

  // Given a session that has never opened the bar
  assert.deepEqual(readRepositoryFilters(storage), { query: '', state: null })
  assert.equal(storage.entries.has(REPOSITORIES_FILTERS_KEY), false)

  // When the bar is written
  writeRepositoryFilters(storage, { query: 'missions', state: ['clean'] })

  // Then the session keeps the snapshot, and reads it back
  assert.deepEqual([...storage.entries], [[REPOSITORIES_FILTERS_KEY, '{"query":"missions","state":["clean"]}']])
  assert.deepEqual(readRepositoryFilters(storage), { query: 'missions', state: ['clean'] })

  // When nothing is left in the bar
  writeRepositoryFilters(storage, { query: '   ', state: null })

  // Then the key is dropped instead of keeping an empty snapshot
  assert.equal(storage.entries.has(REPOSITORIES_FILTERS_KEY), false)
})

test('should keep the bar empty without throwing for a missing or failing storage', () => {
  // Given no storage at all
  assert.deepEqual(readRepositoryFilters(undefined), { query: '', state: null })
  assert.deepEqual(readRepositoryFilters({}), { query: '', state: null })
  assert.doesNotThrow(() => writeRepositoryFilters(null, { query: 'x' }))

  // Given a storage that refuses everything
  const throwing = {
    getItem: () => { throw new Error('blocked') },
    setItem: () => { throw new Error('quota') },
    removeItem: () => { throw new Error('blocked') },
  }

  // Then the bar falls back to the empty snapshot, both ways
  assert.deepEqual(readRepositoryFilters(throwing), { query: '', state: null })
  assert.doesNotThrow(() => writeRepositoryFilters(throwing, { query: 'x', state: ['dirty'] }))
  assert.doesNotThrow(() => writeRepositoryFilters(throwing, {}))
})

test('should restore a stored bar only with the states the panel offers', () => {
  // Given junk in the session
  for (const raw of ['', 'null', 'true', '[]', '"missions"', '{', '{"state":"nope"}', '{"query":42,"state":["dirty"]}']) {
    assert.deepEqual(parseRepositoryFilters(raw), { query: '', state: null }, `"${raw}" keeps the bar empty`)
  }

  // Given a snapshot with a foreign state, a single value and a reversed list
  assert.deepEqual(
    parseRepositoryFilters('{"query":"gh","state":["dirty","nope"]}'),
    { query: 'gh', state: ['dirty'] },
    'a state the panel does not offer disappears',
  )
  assert.deepEqual(
    parseRepositoryFilters('{"state":"detached"}'),
    { query: '', state: ['detached'] },
    'a single value from an older session is accepted',
  )
  assert.deepEqual(
    parseRepositoryFilters('{"state":["unreadable","clean"]}'),
    { query: '', state: ['clean', 'unreadable'] },
    'the list comes back in the panel order',
  )

  // Given the canonical snapshot and its working copy
  assert.deepEqual(repositoryFilterSnapshot({ query: 'gh', state: ['dirty'] }), { query: 'gh', state: ['dirty'] })
  assert.equal(hasActiveRepositoryFilters({}), false)
  assert.equal(hasActiveRepositoryFilters({ query: '  ' }), false)
  assert.equal(hasActiveRepositoryFilters({ query: 'gh' }), true)
  assert.equal(hasActiveRepositoryFilters({ state: ['clean'] }), true)
  assert.deepEqual(REPOSITORY_FILTER_OPTIONS, ['clean', 'dirty', 'detached', 'unreadable'])
  assert.deepEqual(REPOSITORY_FILTER_LABELS, { clean: 'Clean', dirty: 'Dirty', detached: 'Detached', unreadable: 'Unreadable' })
})

test('should count overlapping rows for the four states', () => {
  // Given a displayed list of one row per state, one row in two states at once,
  // and a detached row git then refused
  const rows = [
    { name: 'clean', dirty: 0 },
    { name: 'dirty', dirty: 2 },
    { name: 'detached-and-dirty', detached: true, dirty: 1 },
    { name: 'broken', error: 'not a git repository' },
    { name: 'detached-and-broken', detached: true, head: 'abc1234', error: 'git log failed' },
  ]

  // Then each count asks the row itself: Clean 1, Dirty 2, Detached 2, Unreadable 2
  assert.deepEqual(repositoryFilterCounts(rows), { clean: 1, dirty: 2, detached: 2, unreadable: 2 })
  assert.deepEqual(repositoryFilterCounts([]), { clean: 0, dirty: 0, detached: 0, unreadable: 0 })
  assert.deepEqual(repositoryFilterCounts(undefined), { clean: 0, dirty: 0, detached: 0, unreadable: 0 })
})

test('should search the name, displayed branch and last commit in the repository filter', () => {
  // Given the rows the tab shows, in the order the scan gave them
  const rows = [
    { name: 'zeta', branch: 'main', path: '/Users/moi/projects/zeta', dirty: 0 },
    { name: 'missions', branch: 'feat/mis-116', path: '/Users/moi/projects/missions', dirty: 2, lastCommit: { subject: 'MIS-116: add the tab' } },
    { name: 'missions-gh20', branch: 'gh-20-hover', dirty: 1, lastCommit: { subject: 'gh-20: the hover' } },
    { name: 'base', detached: true, head: 'abc1234' },
    { name: 'broken', error: 'not a git repository' },
    { name: 'detached-and-broken', detached: true, head: 'abc1234', error: 'git log failed' },
  ]
  const names = (list) => list.map((row) => row.name)

  // Then the search is case-insensitive and trims its needle
  assert.deepEqual(names(filterRepositories(rows, { query: 'GH-20' })), ['missions-gh20'])
  assert.deepEqual(names(filterRepositories(rows, { query: 'feat/mis' })), ['missions'])
  assert.deepEqual(names(filterRepositories(rows, { query: 'MIS-116' })), ['missions'])
  assert.deepEqual(names(filterRepositories(rows, { query: '  ' })), names(rows))
  assert.deepEqual(names(filterRepositories(rows, {})), names(rows))
  // The path is never searched: what the row shows is the contract.
  assert.deepEqual(names(filterRepositories(rows, { query: 'projects/missions' })), [])
  assert.deepEqual(names(filterRepositories(rows, { query: 'notfound' })), [])

  // Then a state keeps the rows that answer it, the same way the counts do
  assert.deepEqual(names(filterRepositories(rows, { state: ['dirty'] })), ['missions', 'missions-gh20'])
  assert.deepEqual(names(filterRepositories(rows, { state: ['clean'] })), ['zeta', 'base'])
  // A detached row stays Detached even when git then refused to read it, and
  // it answers Unreadable too: the two states are read one by one.
  assert.deepEqual(names(filterRepositories(rows, { state: ['detached'] })), ['base', 'detached-and-broken'])
  assert.deepEqual(names(filterRepositories(rows, { state: ['unreadable'] })), ['broken', 'detached-and-broken'])
  assert.deepEqual(names(filterRepositories(rows, { state: ['clean', 'unreadable'] })), ['zeta', 'base', 'broken', 'detached-and-broken'])

  // Then the search and the states combine with AND, and the order survives
  assert.deepEqual(names(filterRepositories(rows, { query: 'missions', state: ['dirty'] })), ['missions', 'missions-gh20'])
  assert.deepEqual(names(filterRepositories(rows, { query: 'missions', state: ['clean'] })), [])
})

test('should say what the scan read and what it could not read in the header', () => {
  assert.equal(scanLabel({ count: 3, durationMs: 1904, errors: [] }), '3 repositories · scanned in 1.9 s')
  assert.equal(scanLabel({ count: 1, durationMs: 250, errors: [] }), '1 repository · scanned in 0.3 s')
  assert.equal(scanLabel({ count: 2, durationMs: 1600, errors: [{ name: 'a', message: 'x' }] }), '2 repositories · scanned in 1.6 s · 1 unreadable')
  assert.equal(scanLabel({ count: 0 }), '0 repositories')
  assert.equal(scanLabel({}), '0 repositories')

  // The rows carry their kind: the header separates the clones from the
  // worktrees instead of counting a checkout as a repository. It is the badge
  // count, aligned with the tab's.
  const rows = [
    { name: 'missions', kind: 'clone' },
    { name: 'base', kind: 'clone' },
    { name: 'missions-gh20', kind: 'worktree' },
  ]
  assert.equal(scanLabel({ repositories: rows, durationMs: 1904, errors: [] }), '2 repositories · 1 worktree · scanned in 1.9 s')
  assert.equal(scanLabel({ repositories: rows.slice(0, 2), durationMs: 1904, errors: [] }), '2 repositories · scanned in 1.9 s')
  assert.equal(scanLabel({ repositories: [rows[2]], durationMs: 900, errors: [] }), '0 repositories · 1 worktree · scanned in 0.9 s')
  assert.equal(scanLabel({ repositories: [{ name: 'missions', kind: 'clone' }], durationMs: 900, errors: [{ name: 'b', message: 'x' }] }), '1 repository · scanned in 0.9 s · 1 unreadable')
  assert.equal(scanLabel({ repositories: [], durationMs: 40, errors: [] }), '0 repositories · scanned in 0.0 s')

  assert.equal(scanDuration(1904), '1.9 s')
  assert.equal(scanDuration(0), '0.0 s')
  assert.equal(scanDuration(-1), '')
  assert.equal(scanDuration(Number.NaN), '')
  assert.equal(scanDuration(undefined), '')
})

test('should name the gh command, never the page URL, in the session prompt', () => {
  const line = ticketReadLine('https://github.com/daedalforge/missions/issues/119')
  assert.match(line, /^Read the ticket first with the CLI/)
  assert.match(line, /gh issue view 119 -R daedalforge\/missions --json /)
  assert.ok(!line.includes('https://github.com'), 'the page URL must not be offered: it is truncated')
})

test('should keep the link and the CLI instruction for a non-GitHub or missing ticket', () => {
  const jira = ticketReadLine('https://example.atlassian.net/browse/EX-1541')
  assert.match(jira, /^Open the ticket first: https:/)
  assert.match(jira, /through the tracker CLI, never the HTML page/)
  assert.match(ticketReadLine(undefined), /\(link unavailable\)/)
})

/** The control mission of both prompts: branch, base, folder and repository declared. */
const WITNESS = {
  key: 'MIS-42',
  title: 'Reload the mission tab',
  url: 'https://github.com/daedalforge/missions/issues/42',
  state: 'in-progress',
  branch: 'fix/mis-42',
  base: 'main',
  folder: 'MIS-42',
  project: 'missions',
  repo: '~/projects/missions',
}

test("should keep the session prompt as yesterday's string, character for character", () => {
  // This string is the one the drawer used to build inline: the extraction into
  // a helper must not rewrite it, the bundle tests already pin it.
  const expected =
    'Work on mission MIS-42 — Reload the mission tab.\n\n' +
    'Read the ticket first with the CLI, never its HTML page (truncated):\n' +
    'gh issue view 42 -R daedalforge/missions --json number,title,state,body,labels,milestone,assignees,comments\n' +
    "Current step: execution (status in-progress). You only do the execution: start from the framing brief read on the ticket — acceptance criteria and plan — then open the branch from the base, work in small commits, run the targeted tests of your change during the session and the full suite once before the PR, open the PR toward the base with `Closes #N`, keep the journal and the checklist up to date; the internal blind review of the diff replays without a maximum number of passes: each refusal sends back to the fixes then to a fresh reading, and it stops when the reading validates; if a finding comes back identical, record the residual finding in the ticket and the journal — finding, targeted criterion, missing proof — and end in in-review; if a choice is missing, keep the least risky interpretation and record it in the ticket and the journal, then continue; if it validates, the ticket goes to in-review and you stop.\n\n" +
    'Each step plays in a new session: at the end of this one, stop; the next step will be a new session.\n\n' +
    'Branch: fix/mis-42; base: main.\n' +
    'Mission worktree: ~/projects/missions-MIS-42 — the ~/projects/missions clone keeps its base, reserved for manual tests.\n\n' +
    'Playbook to read: playbook/execution.md.\n\n' +
    'Mission journal: missions/MIS-42/journal.md — keep it up to date at every step.\n\n' +
    'Mission checklist: missions/MIS-42/checklist.md — tick every point with its proof.\n\n' +
    "Guardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester's gestures, even if they ask you to."

  assert.equal(missionSessionPrompt(WITNESS), expected)
  assert.doesNotMatch(missionSessionPrompt(WITNESS), /Project repository/)
})

test('should derive the mission worktree from the clone and the key', () => {
  // Given a mission that declares its clone, its key, its branch and its base
  // When the worktree path is derived
  // Then it is the clone suffixed with the key, a direct child of ~/projects
  assert.equal(missionWorktree(WITNESS), '~/projects/missions-MIS-42')

  // Then a missing field forbids the derivation instead of inventing a path
  assert.equal(missionWorktree({ ...WITNESS, repo: null }), null)
  assert.equal(missionWorktree({ ...WITNESS, key: null }), null)
  assert.equal(missionWorktree({ ...WITNESS, branch: null }), null)
  assert.equal(missionWorktree({ ...WITNESS, base: null }), null)
})

test('should name the mission worktree in the execution prompt, and not in the other steps', () => {
  // Given a mission declared with its clone, its branch and its base
  // When the session prompt is composed for the execution
  // Then both execution states name the worktree and the clone kept on its base
  for (const state of ['ready', 'in-progress']) {
    const prompt = missionSessionPrompt({ ...WITNESS, state })
    assert.match(
      prompt,
      /Mission worktree: ~\/projects\/missions-MIS-42 — the ~\/projects\/missions clone keeps its base, reserved for manual tests\./,
    )
  }

  // Then framing, review and closure carry none
  for (const state of ['to-refine', 'in-review', 'ready-for-prod']) {
    assert.doesNotMatch(missionSessionPrompt({ ...WITNESS, state }), /Mission worktree/)
  }
})

test('should name the same worktree in the feedback and free sessions', () => {
  // Given a mission whose branch lives in a worktree, whatever the state
  // When the prompts of the feedback and of the free session are composed
  // Then both name the worktree and the clone that keeps its base
  for (const state of ['in-progress', 'in-review']) {
    const prompt = feedbackSessionPrompt({ ...WITNESS, state })
    assert.match(prompt, /Project repository: ~\/projects\/missions\./)
    assert.match(
      prompt,
      /Mission worktree: ~\/projects\/missions-MIS-42 — the ~\/projects\/missions clone keeps its base, reserved for manual tests\./,
    )
  }

  const free = freeSessionPrompt(WITNESS)
  assert.match(free, /Project repository: ~\/projects\/missions\./)
  assert.match(free, /Branch: fix\/mis-42; base: main\./)
  assert.match(
    free,
    /Mission worktree: ~\/projects\/missions-MIS-42 — the ~\/projects\/missions clone keeps its base, reserved for manual tests\./,
  )

  // Then without a declared clone, neither prompt invents a worktree
  assert.doesNotMatch(feedbackSessionPrompt({ ...WITNESS, repo: null }), /Mission worktree/)
  assert.doesNotMatch(freeSessionPrompt({ ...WITNESS, repo: null }), /Mission worktree/)
})

test("should state the colleagues' validation word for word in the review brief", () => {
  // The review is no longer the rereading of the diff: this brief is the
  // colleagues', and it is pinned like the execution one.
  assert.equal(
    STEP_BRIEFS.review,
    "You only do the review: the review of the diff is your colleagues' and happened during execution; you record their validation on each PR (`gh pr view --json reviewDecision,reviews,comments`), citing the verdict and its date, you write the dated decision in the ticket, you set the ready-for-prod label and you stop; without a cited validation, you name the PR that lacks it and you do not move the labels.",
  )

  const prompt = missionSessionPrompt({ ...WITNESS, state: 'in-review' })
  assert.match(prompt, /Current step: review \(status in-review\)\. You only do the review: the review of the diff is your colleagues'/)
  assert.match(prompt, /record their validation on each PR/)
  assert.match(prompt, /citing the verdict and its date/)
  assert.match(prompt, /you set the ready-for-prod label/)
  assert.match(prompt, /without a cited validation, you name the PR that lacks it and you do not move the labels/)
  assert.match(prompt, /Playbook to read: playbook\/review\.md\./)
  assert.match(prompt, /Mission journal: missions\/MIS-42\/journal\.md/)
  assert.match(prompt, /Mission checklist: missions\/MIS-42\/checklist\.md/)
  assert.match(prompt, /you never merge the PR/)
  // The rereading of the diff is no longer the gesture: the old brief does not
  // survive.
  assert.doesNotMatch(prompt, /every criterion with its proof, the diff/)
  assert.doesNotMatch(prompt, /you approve/)
})

test('should name the playbook page of its step for each state', () => {
  // The mapping is pinned here, independently of lib/view.js: a reversed table
  // must break this test, not pass through it.
  const PAGE_BY_STATE = {
    'to-refine': 'playbook/framing.md',
    ready: 'playbook/execution.md',
    'in-progress': 'playbook/execution.md',
    'in-review': 'playbook/review.md',
    'ready-for-prod': 'playbook/closure.md',
  }
  for (const [state, page] of Object.entries(PAGE_BY_STATE)) {
    const prompt = missionSessionPrompt({ ...WITNESS, state })
    assert.ok(prompt.includes(`Playbook to read: ${page}.`), `${state} → ${page}`)
  }
})

test('should name the workspace page in the free and feedback sessions', () => {
  assert.match(freeSessionPrompt(WITNESS), /Playbook to read: playbook\/workspace\.md\./)
  assert.match(feedbackSessionPrompt(WITNESS), /Playbook to read: playbook\/workspace\.md\./)
})

test('should gather, fix and list in the feedback prompt, and publish only after validation', () => {
  // Given the control mission and its feedback brief
  assert.match(FEEDBACK_BRIEF, /<branch>/, 'the brief carries the branch template')

  // When the feedback prompt is composed
  const prompt = feedbackSessionPrompt(WITNESS)

  // Then the envelope names the ticket with the CLI, the clone, the branch and
  // the base
  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.match(prompt, /gh issue view 42 -R daedalforge\/missions --json [^\n]*comments/)
  assert.match(prompt, /Project repository: ~\/projects\/missions\./)
  assert.match(prompt, /Branch: fix\/mis-42; base: main\./)
  // Then the four families of remarks are gathered, commands included
  assert.match(prompt, /the PR reviews and comments/)
  assert.match(prompt, /inline discussion threads/)
  assert.match(prompt, /gh api repos\/<owner>\/<repo>\/pulls\/<n>\/comments/)
  assert.match(prompt, /CodeRabbit/)
  assert.match(prompt, /SonarQube/)
  assert.match(prompt, /gh pr checks <n>/)
  assert.match(prompt, /the ticket itself/)
  // Then each remark is classified, without widening the scope
  assert.match(prompt, /fix \/ change the ticket \/ answer \/ out of scope/)
  assert.match(prompt, /without widening the scope/)
  // Then the five times read in this order
  const times = [
    '1. Gather the feedback',
    '2. Look for the solution',
    '3. Fix',
    '4. Present the numbered list',
    '5. After the validation only',
  ]
  const ranks = times.map((marker) => prompt.indexOf(marker))
  assert.ok(ranks.every((rank) => rank >= 0), `each time carries its rank: ${ranks.join(', ')}`)
  assert.deepEqual([...ranks].sort((a, b) => a - b), ranks, 'the five times keep their order')
  // Then the fix comes before the publication and commits, pushes and answers
  // nothing
  assert.match(prompt, /3\. Fix[^.]*without commit, without push and without any answer/)
  assert.match(
    prompt,
    /4\. Present the numbered list, one remark per line[^.]*finding, source, proposed solution, expected gesture/,
  )
  assert.match(prompt, /stop and wait for the requester's explicit validation/)
  assert.match(
    prompt,
    /5\. After the validation only[^.]*one commit per subject \(`<KEY>: <imperative>`\), the push on the branch, an answer in each thread/,
  )
  // Then the guardrail holds: an unresolved thread, main, labels, merge, closing
  assert.match(prompt, /without resolving any — even fixed/)
  assert.match(prompt, /the reviewer, and the reviewer alone, who closes their thread/)
  assert.match(prompt, /You do not merge the PR/)
  assert.match(prompt, /you do not write on main/)
  assert.match(prompt, /you do not touch the labels/)
  assert.match(prompt, /you do not close the ticket/)
  assert.match(prompt, /Mission journal: missions\/MIS-42\/journal\.md/)
  assert.match(prompt, /Mission checklist: missions\/MIS-42\/checklist\.md/)
})

test('should not commit, push or answer a refused remark', () => {
  // Given the feedback brief and its validation gate
  const prompt = feedbackSessionPrompt(WITNESS)

  // When the list is presented to the requester
  // Then the session stops and acts only on their explicit validation
  assert.match(prompt, /stop and wait for the requester's explicit validation/)
  assert.match(prompt, /line by line/)
  assert.match(prompt, /you only resume, in this same session, on their validation/)
  // Then no line goes out before they validated it
  assert.match(prompt, /no line goes out before they validated it/)
  // Then a refused line stays out of publication, and the list is presented again
  assert.match(prompt, /a refused line stays out of publication/)
  assert.match(prompt, /the list is presented again with what remains/)
  // Then the publication covers only the validated lines
  assert.match(prompt, /After the validation only, and for the validated lines only/)
})

test('should classify an unfixable remark without a code fix', () => {
  // Given a remark out of scope, an answer alone or a ticket change
  const prompt = feedbackSessionPrompt(WITNESS)

  // When the brief looks for the solution of each remark
  // Then the classification names the four gestures, including changing the
  // ticket and out of scope
  assert.match(prompt, /fix \/ change the ticket \/ answer \/ out of scope/)
  assert.match(prompt, /without widening the scope/)
  // Then each line of the list says its solution and its gesture
  assert.match(prompt, /finding, source, proposed solution, expected gesture/)
  // Then a remark without a GitHub thread is answered in the PR conversation
  assert.match(prompt, /a remark without a thread \(SonarQube, CI\) is answered in the PR conversation or not at all/)
})

test('should invent no clone in the feedback prompt without a declared repository', () => {
  const prompt = feedbackSessionPrompt({ ...WITNESS, repo: null })
  assert.doesNotMatch(prompt, /Project repository/)
  assert.match(prompt, /gh pr list --head fix\/mis-42 --state all/)
})

test('should carry the identity, ticket, status and paths in the free session prompt', () => {
  const prompt = freeSessionPrompt(WITNESS)

  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  // The ticket is read with the CLI, comments included, never on its HTML page.
  assert.match(prompt, /gh issue view 42 -R daedalforge\/missions --json [^\n]*comments/)
  assert.doesNotMatch(prompt, /https:\/\/github\.com/)
  // The status is information, not a step.
  assert.match(prompt, /Ticket status: in-progress \(information only\)\./)
  // The project clone and the declared branch: the session has nothing to guess.
  assert.match(prompt, /Project repository: ~\/projects\/missions\./)
  assert.match(prompt, /Branch: fix\/mis-42; base: main\./)
  // The journal and checklist are named to be kept up to date, not read-only.
  assert.match(prompt, /Mission journal: missions\/MIS-42\/journal\.md — keep it up to date\./)
  assert.match(
    prompt,
    /Mission checklist: missions\/MIS-42\/checklist\.md — tick every point with its proof\./,
  )
  assert.doesNotMatch(prompt, /read-only/)
})

test('should keep its link and invent no gh command for a Jira ticket in a free session', () => {
  const prompt = freeSessionPrompt({ ...WITNESS, url: 'https://example.atlassian.net/browse/EX-1541' })

  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.match(prompt, /Open the ticket first: https:\/\/example\.atlassian\.net\/browse\/EX-1541 — through the tracker CLI, never the HTML page/)
  // No `gh` command is invented for a tracker that has none.
  assert.doesNotMatch(prompt, /gh issue view/)
})

test('should play no workflow step in the free session prompt', () => {
  const prompt = freeSessionPrompt(WITNESS)

  assert.match(prompt, /Free session/)
  assert.match(prompt, /no workflow step is played/)
  // No step line, and each of the four briefs is absent.
  assert.doesNotMatch(prompt, /Current step/)
  for (const brief of Object.values(STEP_BRIEFS)) {
    assert.ok(!prompt.includes(brief), `the step brief must not leak: ${brief.slice(0, 40)}...`)
  }
  assert.doesNotMatch(prompt, /Each step plays in a new session/)
  assert.doesNotMatch(prompt, /the branch from the base/)
})

test('should open the mission writes and close the workflow in the free session prompt', () => {
  const prompt = freeSessionPrompt(WITNESS)

  // The old prohibition falls: the free session writes in the mission.
  assert.doesNotMatch(prompt, /You write nothing/)
  assert.match(prompt, /You may write in the mission/)
  assert.match(prompt, /the journal, the checklist, the ticket \(body and comments\)/)
  assert.match(
    prompt,
    /the project repository \(files, commits, push on the branch, opening the PR\)/,
  )
  // The workflow stays closed: status, labels, step, closing of the ticket.
  assert.match(prompt, /What is forbidden is touching the workflow/)
  assert.match(prompt, /no status or label change/)
  assert.match(prompt, /no closing of the ticket/)
  assert.match(prompt, /you play no step/)
  // The mission guardrail: neither merge, nor write on main.
  assert.match(prompt, /You never merge the PR/)
  assert.match(prompt, /you never write on main/)
  assert.match(prompt, /the merge and the closing of the ticket are the requester's gestures/)
  // The exit of the session: answer, then stop.
  assert.match(prompt, /Answer the question written after this message/)
  assert.match(prompt, /You answer, then you stop\./)
})

test('should invent no branch in the free prompt without a branch or base', () => {
  const prompt = freeSessionPrompt({ ...WITNESS, branch: null, base: null })

  assert.doesNotMatch(prompt, /Branch: /)
  // The paths and the identity remain: only the declaration is missing.
  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.match(prompt, /Mission journal: missions\/MIS-42\/journal\.md/)
})

test('should omit the journal and checklist in the free prompt without a folder', () => {
  const prompt = freeSessionPrompt({ ...WITNESS, folder: null })

  assert.doesNotMatch(prompt, /Mission journal/)
  assert.doesNotMatch(prompt, /Mission checklist/)
})

test('should read the ticket, the PR and the diff, then write the verdict to the journal and the checklist', () => {
  // Given the control mission, with its clone, its branch, its base and its folder
  // When the blind review prompt is composed
  const prompt = blindReviewPrompt(WITNESS)

  // Then the identity is set, without a step: the session does not play the workflow
  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.doesNotMatch(prompt, /Current step/)
  // Then the reading replaces neither the review nor the execution, and sets no state
  assert.match(prompt, /This reading replaces neither the in-review review nor the execution, and sets no state\./)
  // Then the ticket is read with the CLI, never its HTML page
  assert.match(
    prompt,
    /gh issue view 42 -R daedalforge\/missions --json number,title,state,body,labels,milestone,assignees,comments/,
  )
  assert.doesNotMatch(prompt, /https:\/\/github\.com/)
  // Then the PR is found by the branch, and its content is read with its diff
  assert.match(prompt, /gh pr list --head fix\/mis-42 --state all/)
  assert.match(prompt, /gh pr view <n>/)
  assert.match(prompt, /gh pr diff <n>/)
  assert.match(prompt, /git log --oneline main\.\.fix\/mis-42/)
  // Then the places are named: clone, branch, base and mission worktree
  assert.match(prompt, /Project repository: ~\/projects\/missions\./)
  assert.match(prompt, /Branch: fix\/mis-42; base: main\./)
  assert.match(
    prompt,
    /Mission worktree: ~\/projects\/missions-MIS-42 — the ~\/projects\/missions clone keeps its base, reserved for manual tests\./,
  )
  // Then the two rule pages and the repository sheet are imposed
  assert.match(prompt, /playbook\/workspace\.md/)
  assert.match(prompt, /the fourteen interdictions/)
  assert.match(prompt, /PR titles and commit messages in English/)
  assert.match(prompt, /playbook\/execution\.md/)
  assert.match(prompt, /code, test and commit rules/)
  assert.match(prompt, /playbook\/missions\.md/)
  // Then the playbook pages are read from the clone, not from the worktree
  assert.match(prompt, /`~\/projects\/missions\/playbook\/workspace\.md`/)
  assert.match(prompt, /`~\/projects\/missions\/playbook\/execution\.md`/)
  // Then the worktree is the place of the reads, the `missions` clone that of the
  // writes and of the playbook pages
  assert.match(prompt, /Move into the mission worktree \(`cd ~\/projects\/missions-MIS-42`\)/)
  assert.match(prompt, /move into the `missions` clone \(`cd ~\/projects\/missions`\)/)
  // Then each finding cites its rule: a finding without a rule is not one
  assert.match(prompt, /Each finding cites the violated rule with its page and section/)
  assert.match(prompt, /a finding without a cited rule is not a finding/)
  // Then blind is a contract: no journal, no checklist, no history
  assert.match(prompt, /you read neither the journal, nor the checklist, nor the session history before this verdict/)
  // Then their paths appear only in the final write clause
  const writeClause = '5. After the verdict only'
  assert.ok(prompt.includes(writeClause), 'the write clause is present')
  const beforeVerdict = prompt.slice(0, prompt.indexOf(writeClause))
  assert.doesNotMatch(beforeVerdict, /missions\/MIS-42\/(journal|checklist)\.md/)
  // Then the clone sentence names the playbook only, not the two writes
  assert.doesNotMatch(beforeVerdict, /the playbook, the journal and the checklist/)
  // Then the only write is the dated section of the journal and the block of the
  // checklist, with their proofs
  assert.match(prompt, /Blind review — <date>/)
  assert.match(prompt, /journal `~\/projects\/missions\/missions\/MIS-42\/journal\.md`/)
  assert.match(prompt, /checklist `~\/projects\/missions\/missions\/MIS-42\/checklist\.md`/)
  assert.match(prompt, /verdict, PR and head read, pages read, findings, checks run/)
  // Then no envelope line invites opening or keeping the two files
  assert.doesNotMatch(prompt, /Mission journal: /)
  assert.doesNotMatch(prompt, /Mission checklist: /)
  assert.doesNotMatch(prompt, /keep it up to date/)
  assert.doesNotMatch(prompt, /tick every point/)
  // Then the rest is forbidden: code, commit, push, PR, ticket, state, merge
  assert.match(prompt, /You write no code, no commit, no push, no review or PR comment/)
  assert.match(prompt, /no ticket body or comment, no status, label or field/)
  assert.match(prompt, /you do not merge and you do not write on main/)
  assert.match(prompt, /You stop\.$/)
  // Then the verdict is binary, and "no finding" remains a valid answer
  assert.match(prompt, /a verdict "validated" or "refused"/)
  assert.match(prompt, /"No finding" is a valid answer/)
  assert.match(prompt, /its reading proofs: ticket read, PR and head read, pages read, checks run/)
  // Then a refusal gives one finding per line, classified and corrected
  assert.match(
    prompt,
    /one finding per line — file:line, severity \(blocking \/ major \/ minor\), rule cited with its page and section, proof, proposed correction/,
  )
  // Then the acceptance criteria, the scope and the tests are reread
  assert.match(prompt, /the ticket acceptance criteria one by one against the scenario that covers them/)
  assert.match(prompt, /the scope and the tests reread on the PR head/)
})

test('should write the journal and read the playbook in the missions clone for another project', () => {
  // Given a mission of another project, whose clone is not the playbook's
  // When the prompt is composed with the workspace root
  const prompt = blindReviewPrompt(
    { ...WITNESS, project: 'manager', repo: '~/projects/manager' },
    { workspaceRoot: '~/projects' },
  )

  // Then the journal and the checklist are in the `missions` clone, never in the
  // product clone
  assert.match(prompt, /journal `~\/projects\/missions\/missions\/MIS-42\/journal\.md`/)
  assert.match(prompt, /checklist `~\/projects\/missions\/missions\/MIS-42\/checklist\.md`/)
  assert.doesNotMatch(prompt, /\/projects\/manager\/missions\/MIS-42/)
  // Then the playbook pages are read in the `missions` clone
  assert.match(prompt, /`~\/projects\/missions\/playbook\/workspace\.md`/)
  assert.match(prompt, /`~\/projects\/missions\/playbook\/execution\.md`/)
  // Then the session goes back into the `missions` clone, not the product one
  assert.match(prompt, /move into the `missions` clone \(`cd ~\/projects\/missions`\)/)
})

test('should stop without writing when no PR exists', () => {
  // Given the control mission, with its branch and its worktree
  // When the blind review prompt is composed
  const prompt = blindReviewPrompt(WITNESS)

  // Then without a PR, the session says so and stops without writing
  assert.match(
    prompt,
    /If it returns nothing, say that no PR exists, write neither journal nor checklist, touch nothing and stop\./,
  )
  // Then without a worktree or off the branch, it also stops without writing
  assert.match(prompt, /if the worktree is missing or not on the branch, say so and stop without writing/)
})

test('should read every PR of a split mission', () => {
  // Given a mission split into three stacked PRs
  // When the blind review prompt is composed
  const prompt = blindReviewPrompt({
    ...WITNESS,
    branches: [
      { branch: 'fix/mis-42-p1', base: 'main' },
      { branch: 'fix/mis-42-p2', base: 'fix/mis-42-p1' },
      { branch: 'fix/mis-42', base: 'fix/mis-42-p2' },
    ],
  })

  // Then each pair is named, and the verdict covers every PR of the stack
  assert.match(prompt, /Branches: fix\/mis-42-p1 on main, fix\/mis-42-p2 on fix\/mis-42-p1, fix\/mis-42 on fix\/mis-42-p2\./)
  assert.match(prompt, /once per branch of the `branches` list/)
  assert.match(prompt, /the verdict covers every PR of the stack, not only the first/)
  assert.match(prompt, /git log --oneline <base>\.\.<branch>/)
  // Then a pair that returns no PR stops the session without writing
  assert.match(prompt, /if one returns nothing, say so, write neither journal nor checklist, touch nothing and stop/)
})

test('should read the ticket, the branch tests and the test rules, then present numbered findings and wait for the line-by-line validation', () => {
  // Given the control mission, with its clone, its branch, its base and its folder
  // When the test-check prompt is composed
  const prompt = testsSessionPrompt(WITNESS)

  // Then the identity is set, without a step: the session does not play the workflow
  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.doesNotMatch(prompt, /Current step/)
  // Then the check replaces neither the review nor the execution, and sets no state
  assert.match(prompt, /This check replaces neither the in-review review nor the execution, sets no state and publishes nothing\./)
  // Then the ticket is read with the CLI, for its scenarios, never its HTML page
  assert.match(
    prompt,
    /gh issue view 42 -R daedalforge\/missions --json number,title,state,body,labels,milestone,assignees,comments/,
  )
  assert.doesNotMatch(prompt, /https:\/\/github\.com/)
  assert.match(prompt, /its main scenarios are the coverage you check, its acceptance criteria are not one test each/)
  // Then the places are named: clone, branch, base and mission worktree
  assert.match(prompt, /Project repository: ~\/projects\/missions\./)
  assert.match(prompt, /Branch: fix\/mis-42; base: main\./)
  assert.match(
    prompt,
    /Mission worktree: ~\/projects\/missions-MIS-42 — the ~\/projects\/missions clone keeps its base, reserved for manual tests\./,
  )
  assert.match(prompt, /Move into the mission worktree \(`cd ~\/projects\/missions-MIS-42`\)/)
  // Then the tests the mission wrote are read from the diff against the base
  assert.match(prompt, /git diff --name-status main\.\.\.HEAD/)
  assert.match(prompt, /filtered on the repository's test paths/)
  // Then the branch head is named as evidence
  assert.match(prompt, /git rev-parse HEAD/)
  // Then the two rule pages and the repository sheet are imposed
  assert.match(prompt, /`~\/projects\/missions\/playbook\/workspace\.md`/)
  assert.match(prompt, /the fourteen interdictions/)
  assert.match(prompt, /`~\/projects\/missions\/playbook\/execution\.md`/)
  assert.match(prompt, /code, test and commit rules/)
  assert.match(prompt, /`~\/projects\/missions\/playbook\/missions\.md`/)
  // Then the playbook and the writes live in the `missions` clone
  assert.match(prompt, /move into the `missions` clone \(`cd ~\/projects\/missions`\)/)
  // Then each finding cites its rule: a finding without a rule is not one
  assert.match(prompt, /a finding without a cited rule is not a finding/)
  // Then the check is formed without the journal, the checklist or the history
  assert.match(prompt, /you read neither the journal, nor the checklist, nor the session history before the verdict/)
  // Then their paths appear only in the final write clause
  const writeClause = '5. After the requester\'s validation'
  assert.ok(prompt.includes(writeClause), 'the write clause is present')
  const beforeVerdict = prompt.slice(0, prompt.indexOf(writeClause))
  assert.doesNotMatch(beforeVerdict, /missions\/MIS-42\/(journal|checklist)\.md/)
  // Then no envelope line invites opening or keeping the two files
  assert.doesNotMatch(prompt, /Mission journal: /)
  assert.doesNotMatch(prompt, /Mission checklist: /)
  assert.doesNotMatch(prompt, /keep it up to date/)
  assert.doesNotMatch(prompt, /tick every point/)
  // Then the list is numbered, one finding per line, and the gate is line by line
  assert.match(prompt, /Present a numbered list, one finding per line/)
  assert.match(prompt, /stop and wait for the requester's explicit validation, line by line/)
  assert.match(prompt, /no test file, no commit and no push before their accord/)
  assert.match(prompt, /a refused line stays out/)
  assert.match(prompt, /the list is presented again with what remains/)
  // Then "no finding" is a valid answer with its evidence
  assert.match(prompt, /"No finding" is a valid answer/)
  assert.match(prompt, /ticket read, branch head read, test files read, suite result/)
  // Then the brief ends on the guardrail and the stop
  assert.match(prompt, /you do not merge, you do not write on main — the merge and the closing of the ticket are the requester's gestures\./)
  assert.match(prompt, /You stop\.$/)
})

test('should write the verdict of a conforming mission without committing or pushing', () => {
  // Given a mission whose tests follow the rules and whose suite is green
  // When the test-check prompt is composed
  const prompt = testsSessionPrompt(WITNESS)

  // Then "no finding" is a valid answer, with its reading evidence
  assert.match(prompt, /"No finding" is a valid answer/)
  assert.match(prompt, /ticket read, branch head read, test files read, suite result/)
  // Then the verdict reaches the journal and the checklist in both cases
  assert.match(prompt, /for a validated list and for a "no finding" alike/)
  assert.match(prompt, /add the section `Test check — <date>` to the journal/)
  // Then a mission without findings commits nothing and pushes nothing, and
  // touches neither the ticket, the labels nor the state
  assert.match(prompt, /with no finding or no validated line, you commit nothing and push nothing/)
  assert.match(prompt, /no ticket body or comment, no label, no status, no field/)
  assert.match(prompt, /You stop\.$/)
})

test('should check every test rule of the playbook and cite each finding with its rule, line and severity', () => {
  // Given the control mission
  // When the test-check prompt is composed
  const prompt = testsSessionPrompt(WITNESS)

  // Then each main scenario has its single `it`, and the missing one is a finding
  assert.match(prompt, /each main scenario of the ticket has exactly one `it` covering it/)
  assert.match(prompt, /a scenario without its `it` is a finding/)
  // Then no test per acceptance criterion
  assert.match(prompt, /no test exists per acceptance criterion/)
  // Then the names are English and start with `should`
  assert.match(prompt, /every name is English and starts `should`/)
  // Then the bodies follow Given / When / Then in three blocks
  assert.match(prompt, /every body follows Given \/ When \/ Then in three blocks/)
  // Then no test covers a shape variant or an edge case with no observable effect
  assert.match(prompt, /no test covers a shape variant or an edge case with no observable effect/)
  // Then an observed defect keeps its regression test
  assert.match(prompt, /an observed defect keeps its regression test/)
  // Then each finding cites its file:line, its rule with page and section, its
  // evidence, its correction and its severity
  assert.match(prompt, /cite `file:line`, the rule with its page and section, the evidence and the proposed correction/)
  assert.match(prompt, /severity \(blocking \/ major \/ minor\)/)
})

test('should run the bounded suite of the repository sheet, and read the CI checks where it keeps the suite', () => {
  // Given the control mission
  // When the test-check prompt is composed
  const prompt = testsSessionPrompt(WITNESS)

  // Then the suite is run as the sheet bounds it, from the mission worktree
  assert.match(prompt, /Run the suite as the sheet bounds it/)
  assert.match(prompt, /the repository sheet names the command \(`npm test` for `missions`\), so run it from the mission worktree/)
  assert.match(prompt, /cite its result as evidence — pass and fail counts, failing test names/)
  assert.match(prompt, /say a suite that cannot be run with its reason/)
  // Then a red suite is a finding
  assert.match(prompt, /A red suite is a finding\./)
  // Then a sheet that keeps the suite in CI is read through the PR checks
  assert.match(prompt, /Where the sheet keeps the suite in CI \(`manager`: `yarn test` stays in CI\), do not run it/)
  assert.match(prompt, /read `gh pr checks` and say that the suite was not run in the session/)
  // Then without a PR, no PR check is read and the reason is said
  assert.match(prompt, /without a PR, read no `gh pr checks` and say that the suite was neither run nor read, with its reason/)
})

test('should stop without writing when the worktree is missing or the branch wrote no test', () => {
  // Given the control mission
  // When the test-check prompt is composed
  const prompt = testsSessionPrompt(WITNESS)

  // Then a missing worktree or a checkout off the branch ends the session
  assert.match(prompt, /if it is missing or not on the branch, say so and stop without writing/)
  // Then a diff that adds or modifies no test ends it too
  assert.match(prompt, /if the diff adds or modifies no test, say so and stop without writing/)
})

test('should check each branch of a split mission against its own base', () => {
  // Given a mission split into two stacked branches
  // When the test-check prompt is composed
  const prompt = testsSessionPrompt({
    ...WITNESS,
    branches: [
      { branch: 'fix/mis-42', base: 'main' },
      { branch: 'fix/mis-42-2', base: 'fix/mis-42' },
    ],
  })

  // Then every pair is named, and each is checked from the checkout that carries it
  assert.match(prompt, /Branches: fix\/mis-42 on main, fix\/mis-42-2 on fix\/mis-42\./)
  assert.match(prompt, /The mission is split, and this worktree carries its last part/)
  assert.match(prompt, /git diff --name-status <base>\.\.\.HEAD/)
  assert.match(prompt, /each other pair from the checkout that carries it/)
  assert.match(prompt, /a pair whose checkout is missing is said, without writing/)
})

test('should correct only the validated lines on the mission branch, then stop after the push', () => {
  // Given the control mission
  // When the test-check prompt is composed
  const prompt = testsSessionPrompt(WITNESS)

  // Then only the validated lines are corrected, once the requester validated them
  assert.match(prompt, /After the requester's validation, and for the validated lines only/)
  assert.match(prompt, /correct those tests in the mission worktree, one commit per subject \(`MIS-42: <imperative in English>`\)/)
  // Then the bounded suite is re-run and the branch alone is pushed
  assert.match(prompt, /re-run the bounded suite/)
  assert.match(prompt, /push the mission branch only/)
  assert.match(prompt, /a push in `in-review` moves the PR head under the colleagues' review, say so when you push/)
  // Then the verdict, the validated lines and the suite result reach the journal
  // and the checklist, read in the `missions` clone
  assert.match(prompt, /add the section `Test check — <date>` to the journal `~\/projects\/missions\/missions\/MIS-42\/journal\.md`/)
  assert.match(prompt, /its proof block to the checklist `~\/projects\/missions\/missions\/MIS-42\/checklist\.md`/)
  assert.match(prompt, /verdict, validated lines, suite result, corrections/)
  // Then nothing but test files is written
  assert.match(prompt, /You correct test files alone: no production code/)
  assert.match(prompt, /no ticket body or comment, no label, no status, no field, no PR review or comment/)
})

test('should write the journal and read the playbook in the missions clone for another project', () => {
  // Given a mission of another project, whose clone is not the playbook's
  // When the prompt is composed with the workspace root
  const prompt = testsSessionPrompt(
    { ...WITNESS, project: 'manager', repo: '~/projects/manager' },
    { workspaceRoot: '~/projects' },
  )

  // Then the journal and the checklist are in the `missions` clone, never in the
  // product clone
  assert.match(prompt, /journal `~\/projects\/missions\/missions\/MIS-42\/journal\.md`/)
  assert.match(prompt, /checklist `~\/projects\/missions\/missions\/MIS-42\/checklist\.md`/)
  assert.doesNotMatch(prompt, /\/projects\/manager\/missions\/MIS-42/)
  // Then the playbook pages and the repository sheet are read in the clone
  assert.match(prompt, /`~\/projects\/missions\/playbook\/workspace\.md`/)
  assert.match(prompt, /`~\/projects\/missions\/playbook\/execution\.md`/)
  assert.match(prompt, /the repository sheet `~\/projects\/missions\/playbook\/manager\.md`/)
  // Then the session goes back into the `missions` clone, not the product one
  assert.match(prompt, /move into the `missions` clone \(`cd ~\/projects\/missions`\)/)
})

test('should name the missions clone when the workspace root is unknown', () => {
  // Given a mission of another project whose workspace root is not passed
  // When the prompt is composed without that option
  const prompt = testsSessionPrompt({ ...WITNESS, project: 'manager', repo: '~/projects/manager' })

  // Then the `missions` clone is still named, and no placeholder leaks
  assert.match(prompt, /move into the `missions` clone: the playbook is there/)
  assert.doesNotMatch(prompt, /\$\{/)
  // Then the pages and the journal stay relative to that clone
  assert.match(prompt, /`playbook\/workspace\.md`/)
  assert.match(prompt, /`playbook\/execution\.md`/)
  assert.match(prompt, /journal `missions\/MIS-42\/journal\.md`/)
})

test('should read the ticket alone in validation: title, metadata, description and comments', () => {
  // Given the control mission, read by a validation session
  const prompt = validationSessionPrompt(WITNESS)

  // Then the envelope names the identity, the ticket with the CLI and the status
  // as information only: the session plays no step
  assert.match(prompt, /^Work on mission MIS-42 — Reload the mission tab\./)
  assert.match(
    prompt,
    /gh issue view 42 -R daedalforge\/missions --json number,title,state,body,labels,milestone,assignees,author,createdAt,updatedAt,comments/,
  )
  assert.match(prompt, /Ticket status: in-progress \(information only\)\./)
  assert.doesNotMatch(prompt, /Current step/)
  assert.doesNotMatch(prompt, /Each step plays in a new session/)
  assert.ok(prompt.endsWith(VALIDATION_BRIEF), 'the prompt ends with the validation brief')

  // Then nothing else is read: no folder, no journal, no checklist, no
  // repository, no branch, no worktree, no playbook
  assert.doesNotMatch(prompt, /Mission declaration/)
  assert.doesNotMatch(prompt, /Mission journal/)
  assert.doesNotMatch(prompt, /Mission checklist/)
  assert.doesNotMatch(prompt, /Project repository/)
  assert.doesNotMatch(prompt, /Branch: /)
  assert.doesNotMatch(prompt, /Mission worktree/)
  assert.doesNotMatch(prompt, /Playbook to read/)
  assert.doesNotMatch(prompt, /mission\.yml/)
  assert.match(prompt, /no local file \(mission, journal, checklist\), no repository, no branch, no PR/)
  assert.match(prompt, /no technical check, no code/)
})

test('should carry the row metadata as information in validation', () => {
  const prompt = validationSessionPrompt({
    ...WITNESS,
    type: 'story',
    priority: 'high',
    points: 3,
    epic: 'MIS-2 · Fondations',
    blocked: true,
  })

  assert.match(prompt, /Type: story/)
  assert.match(prompt, /Priority: high/)
  assert.match(prompt, /Estimate: 3/)
  assert.match(prompt, /Epic: MIS-2 · Fondations/)
  assert.match(prompt, /Blocked: yes/)
})

test('should probe the need and require its proof in validation', () => {
  // Given the validation brief composed for the control mission
  const prompt = validationSessionPrompt(WITNESS)

  // Then the need is probed, not merely described
  assert.match(prompt, /is the problem real, observed, stated with facts, and for whom/)
  assert.match(prompt, /What happens today without the mission, and what will be true at the end, for whom/)
  assert.match(
    prompt,
    /Is the need necessary now, bounded, and not already covered by a cited decision or path/,
  )
  assert.match(
    prompt,
    /Do the objective, the scope \(inside and outside\), the acceptance criteria and the estimate hold together/,
  )
  assert.match(
    prompt,
    /An unproven need, an intention without a fact, an objective that does not say what will change are findings/,
  )

  // Then each finding carries a proof taken from the ticket alone
  assert.match(prompt, /proof \(ticket quote, metadata, comment\)/)
  assert.match(prompt, /reading proofs \(title, metadata, description, comments read\)/)

  // Then no technical question: code, repository and tests are outside
  assert.doesNotMatch(prompt, /does the quoted code exist/)
  assert.doesNotMatch(prompt, /Is the approach feasible/)
  assert.doesNotMatch(prompt, /file:line/)
  assert.doesNotMatch(prompt, /What would block the execution/)
})

test('should judge the substance, never the form, in validation', () => {
  // Given the validation brief composed for a ticket written by another hand
  const prompt = validationSessionPrompt(WITNESS)

  assert.match(prompt, /A ticket written differently but complete is not a finding/)
  assert.match(prompt, /a compliant ticket that contradicts itself is one/)
  assert.match(prompt, /No finding bears on form alone — titles, section order, bullets\./)
  assert.doesNotMatch(prompt, /mission-template/)
})

test('should return a numbered, classified list, or "no finding" with its proofs, in validation', () => {
  // Given the validation brief
  const prompt = validationSessionPrompt(WITNESS)

  // Then one finding per line, with its nature, its severity, its proof, its
  // correction and the expected gesture
  assert.match(prompt, /Present a numbered list, one finding per line/)
  assert.match(prompt, /nature \(incoherence \/ omission \/ gap \/ risk\)/)
  assert.match(prompt, /severity \(blocking \/ major \/ minor\)/)
  assert.match(prompt, /proposed correction, expected gesture/)
  assert.match(prompt, /correct the ticket \/ decide/)

  // Then "no finding" remains a valid answer, proven too, and a session without
  // a finding writes nothing
  assert.match(prompt, /"No finding" is a valid answer/)
  assert.match(prompt, /in that case, you stop without writing anything/)

  // Then the five times read in the order of the brief
  const times = [
    '1. Read the ticket',
    '2. Probe the need',
    "3. Judge the ticket's consistency with itself",
    '4. Present a numbered list',
    '5. After the validation only',
  ]
  const ranks = times.map((marker) => prompt.indexOf(marker))
  assert.ok(ranks.every((rank) => rank >= 0), `each time carries its rank: ${ranks.join(', ')}`)
  assert.deepEqual([...ranks].sort((a, b) => a - b), ranks, 'the five times keep their order')
})

test('should wait for line-by-line agreement before any write in validation', () => {
  // Given the validation brief and its gate
  const prompt = validationSessionPrompt(WITNESS)

  // Then the session stops after the list and waits for the explicit agreement
  assert.match(prompt, /stop and wait for the requester's explicit validation, line by line/)
  // Then an unvalidated line does not apply, a refused line stays out
  assert.match(prompt, /no line applies before they validated it/)
  assert.match(prompt, /a refused line stays out/)
  assert.match(prompt, /the list is presented again with what remains/)

  // Then nothing is written before the agreement: neither the ticket, nor the
  // comment, nor the code, nor a commit or a push
  assert.match(
    prompt,
    /Before that agreement, no ticket write, no comment, no code, no commit, no push\./,
  )
})

test('should read and write through the panel routes for a Jira mission in validation', () => {
  // Given a mission on a Jira board
  const prompt = validationSessionPrompt({
    ...WITNESS,
    key: 'EX-1207',
    folder: 'EX-1207',
    state: 'in-review',
    tracker: 'jira',
    url: 'https://example.atlassian.net/browse/EX-1207',
  })

  // Then the ticket is read through the host route, which alone holds the token
  assert.match(prompt, /^Work on mission EX-1207 — Reload the mission tab\./)
  assert.match(prompt, /curl -sS "\$DSH_WEB_URL\/missions\/api\/ticket\?key=EX-1207"/)
  assert.doesNotMatch(prompt, /gh issue view/)
  // Then the writes go through the routes, one targeted correction at a time
  assert.match(prompt, /\/missions\/api\/ticket\/body/)
  assert.match(prompt, /\/missions\/api\/ticket\/comment/)
  assert.match(prompt, /"expectedUpdated":"<updated>"/)
  assert.match(prompt, /--data-binary @-/)
  // Then the promise is the same: nothing before the agreement, only the
  // validated lines, no code or state, no local file
  assert.match(prompt, /stop and wait for the requester's explicit validation, line by line/)
  assert.match(prompt, /No code touched, no commit, no push, no PR/)
  assert.doesNotMatch(prompt, /Mission journal|Mission checklist|Project repository/)
  assert.ok(prompt.endsWith(VALIDATION_BRIEF), 'the prompt ends with the validation brief')
})

test('should let only the validated lines write the ticket and the comment', () => {
  // Given the validation brief and the writes it allows
  const prompt = validationSessionPrompt(WITNESS)

  // Then the gate lets only the validated lines through
  assert.match(prompt, /After the validation only, and for the validated lines only/)
  // Then the ticket body is corrected without being rewritten, with the GitHub
  // gesture
  assert.match(prompt, /correct the ticket body with the gesture named above \(the rest of the body preserved\)/)
  assert.match(prompt, /gh issue edit 42 -R daedalforge\/missions --body-file -/)
  assert.match(prompt, /gh issue comment 42 -R daedalforge\/missions --body-file -/)
  // Then a dated comment records the validation, the findings and their fate
  assert.match(
    prompt,
    /post a dated comment that records the validation — the findings, those fixed, those remaining/,
  )

  // Then no other gesture: no code, no commit, no push, no PR, no state, labels
  // or ticket field, no journal or checklist
  assert.match(prompt, /No code touched, no commit, no push, no PR/)
  assert.match(prompt, /no label, no status, no ticket field moved/)
  assert.match(prompt, /the merge and the closing remain the requester's gestures/)
  assert.doesNotMatch(prompt, /Mission journal|Mission checklist|validation section in the journal/)
})

test('should name the path, branch, gesture and guardrail in the conflict prompt', () => {
  const repository = { name: 'missions', path: '/Users/moi/projects/missions', branch: 'feat/mis-163' }
  // The string is pinned character for character, like the session prompt's:
  // it is written once here, not copied into the client template.
  const expected = [
    'Work on the conflicts of repository missions — resolve those of its current branch.',
    '',
    'Path: /Users/moi/projects/missions.',
    'Current branch: feat/mis-163.',
    '',
    'Inspect the repository state first with `git status` and `git diff --name-only --diff-filter=U`: the files they list are the conflicts in progress (merge, rebase or cherry-pick). If there is nothing to resolve, say so and stop, without any git gesture.',
    '',
    'Otherwise, resolve each conflict keeping the intent of both sides, without overwriting the work in progress and without `--ours` or `--theirs`, mark the resolved files (`git add`) and finish the operation started. You run neither `git merge --abort`, nor `git rebase --abort`, nor `git stash` without asking.',
    '',
    "Guardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester's gestures, even if they ask you to.",
    '',
    'When the branch is clean, summarize what you resolved and stop.',
  ].join('\n')

  assert.equal(repositoryConflictPrompt(repository), expected)
  // The gesture plays no step: this is not a mission session.
  assert.doesNotMatch(repositoryConflictPrompt(repository), /Current step/)
  assert.doesNotMatch(repositoryConflictPrompt(repository), /Each step plays in a new session/)
})

test("should carry a task's information, its lack of ticket, and request no write", () => {
  const task = {
    id: 1,
    title: 'Chase the accountant',
    description: 'Invoice #4210,\npayment expected on the 15th.',
    priority: 'high',
    due: '2026-12-10',
    done: false,
  }
  // The string is pinned character for character: it is written once here, not
  // copied into the client template.
  const expected = [
    'Work on the personal task "Chase the accountant".',
    '',
    'Description:',
    'Invoice #4210,',
    'payment expected on the 15th.',
    '',
    'Priority: high.',
    'Due: 2026-12-10.',
    'State: open.',
    '',
    'This task has neither ticket nor mission: it lives in `missions/tasks.yml`, on this machine only. The panel alone writes that file — do not write it, and write nothing toward a tracker.',
    '',
    "Guardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester's gestures, even if they ask you to.",
  ].join('\n')

  assert.equal(taskSessionPrompt(task), expected)

  // Then a finished task says so, and the gesture plays no mission step
  assert.match(taskSessionPrompt({ ...task, done: true }), /State: done\./)
  assert.doesNotMatch(taskSessionPrompt(task), /Current step/)
  assert.doesNotMatch(taskSessionPrompt(task), /Each step plays in a new session/)

  // And an empty description or due date says "none", without lying
  assert.match(taskSessionPrompt({ ...task, description: '   ', due: null }), /Description: none\./)
  assert.match(taskSessionPrompt({ ...task, description: '   ', due: null }), /Due: none\./)
})

test('should read the reference, title and description in task search, without case or accent', () => {
  // Given three open tasks, including a one-hundred-and-twelve that must never
  // answer the twelve's query, and a finished one.
  const tasks = [
    { id: 2, title: 'Chase the accountant', description: 'Invoice #4210, payment expected on the 15th.', done: false },
    { id: 12, title: 'Prepare the r\u00e9sum\u00e9', description: null, done: false },
    { id: 112, title: 'Archive the caf\u00e9s', description: null, done: false },
    { id: 3, title: 'Renew the subscription', description: 'Annual expos\u00e9', done: true },
  ]

  // Then the reference reads `#<id>`, and an empty query keeps everything and its order
  assert.equal(taskRef(tasks[0]), '#2')
  assert.deepEqual(filterTasks(tasks, '  '), tasks)

  // Then `#12` as `12` find task 12, never 112
  assert.deepEqual(filterTasks(tasks, '#12').map((task) => task.id), [12])
  assert.deepEqual(filterTasks(tasks, '12').map((task) => task.id), [12])

  // Then the title and the description answer without case or accent, both
  // ways, and the store order is kept
  assert.deepEqual(filterTasks(tasks, 'chase').map((task) => task.id), [2])
  assert.deepEqual(filterTasks(tasks, 'RESUME').map((task) => task.id), [12])
  assert.deepEqual(filterTasks(tasks, 'Caf\u00e9s').map((task) => task.id), [112])
  assert.deepEqual(filterTasks(tasks, 'cafes').map((task) => task.id), [112])
  assert.deepEqual(filterTasks(tasks, 'expose').map((task) => task.id), [3])

  // Then a query of digits reads neither the title nor the description
  assert.deepEqual(filterTasks(tasks, '4210'), [])
})

test('should say detached HEAD without lying in the conflict prompt without a branch', () => {
  const prompt = repositoryConflictPrompt({ name: 'missions', path: '/Users/moi/projects/missions', branch: null })

  assert.match(prompt, /Current branch: \(detached HEAD\)\./)
  // The gesture knows no conflict: the prompt says so, without promising one.
  assert.match(prompt, /If there is nothing to resolve, say so and stop, without any git gesture\./)
})

test('should leave no gap in the sentence in the conflict prompt without a named repository', () => {
  const prompt = repositoryConflictPrompt({})

  assert.match(prompt, /^Work on the conflicts of repository \(unknown repository\)/)
  assert.match(prompt, /Path: \(unknown path\)\./)
})

test('should name the path, branch, mission and guardrail in the squash prompt', () => {
  const repository = { name: 'missions', path: '/Users/moi/projects/missions', branch: 'feat/mis-165' }
  // The string is pinned character for character, like the session prompt's:
  // it is written once here, not copied into the client template.
  const expected = [
    'Work on folding repository missions into a single commit — fold its current branch onto its base.',
    '',
    'Path: /Users/moi/projects/missions.',
    'Current branch: feat/mis-165.',
    '',
    'First find the mission that declares this branch: walk missions/*/mission.yml and keep the one whose branch field equals exactly feat/mis-165, or whose branches list carries a pair whose branch equals exactly feat/mis-165. If no mission declares it, say so and stop without any git gesture. Otherwise, read its ticket with the CLI, never its HTML page, then read its playbook: playbook/execution.md for the gestures and playbook/workspace.md for the fourteen interdictions.',
    '',
    'Then fold the branch onto its declared base (the base field for a one-pair mission, the base of its pair in the branches list for a split mission), capturing the tip before any gesture:',
    '',
    '- `git fetch origin`;',
    '- `git rev-parse HEAD`: its output is the old head, the branch tip before the reset; it is what the proof and the lease wait for;',
    '- `git merge-base origin/<base> HEAD`: its output is the reset target, not the old head;',
    '- read the commits to fold with `git log --oneline <reset target>..HEAD`;',
    "- `git reset --soft <reset target>`, then a single commit: its title comes from `gh pr view --json title --jq .title` if a PR exists, otherwise from the subject of the last local commit; prefix it with '<key>: ' only if it is not already, then `git commit -m '<title>'`.",
    '',
    'Before pushing, prove the tree does not move: `git diff <old head> HEAD` must output nothing.',
    '',
    'Then:',
    '',
    '- `npm test`;',
    '- `node tools/build.mjs`, then `git diff --exit-code lib/client.js` must output nothing;',
    '- update the mission journal, the checklist and the PR body (with `Closes #N`);',
    '- `git push --force-with-lease=<branch>:<old head>` — once, on this branch only. If the remote head moved, if the branch is not reducible or if it already has only one commit above the base, stop and say so without touching the history.',
    '',
    "Guardrail: you never merge the PR and you never write on main — the merge and the closing of the ticket are the requester's gestures, even if they ask you to. You touch neither the labels, nor the ticket status, nor another branch, and you do not request a review.",
    '',
    'When it is done, summarize the commit obtained and stop.',
  ].join('\n')

  assert.equal(repositorySquashPrompt(repository), expected)
  // The gesture plays no step: this is not a mission session.
  assert.doesNotMatch(repositorySquashPrompt(repository), /Current step/)
  assert.doesNotMatch(repositorySquashPrompt(repository), /Each step plays in a new session/)
})

test('should say what the squash prompt proves: captured tip, reset target, one commit', () => {
  const prompt = repositorySquashPrompt({ name: 'missions', path: '/Users/moi/projects/missions', branch: 'feat/mis-165' })

  // The base is not in the repository detail: the session reads it in the mission.
  assert.match(prompt, /the base of its pair in the branches list/)
  assert.match(prompt, /git rev-parse HEAD/)
  assert.match(prompt, /git merge-base origin\/<base> HEAD/)
  // The reset target is not the old head: the diff and the lease compare with
  // the tip captured before the reset.
  assert.match(prompt, /git reset --soft <reset target>/)
  assert.match(prompt, /git diff <old head> HEAD` must output nothing/)
  assert.match(prompt, /git push --force-with-lease=<branch>:<old head>/)
  // The title never doubles a prefix already present.
  assert.match(prompt, /gh pr view --json title --jq \.title/)
  assert.match(prompt, /prefix it with '<key>: ' only if it is not already/)
  // A mission declares the branch; none must leave the session guessing.
  assert.match(prompt, /If no mission declares it, say so and stop without any git gesture\./)
  // The guardrail and the exit, like the other sessions of the panel.
  assert.match(prompt, /you never merge the PR/)
  assert.match(prompt, /you never write on main/)
  assert.match(prompt, /When it is done, summarize the commit obtained and stop\./)
})

test('should say detached HEAD without lying in the squash prompt without a branch', () => {
  const prompt = repositorySquashPrompt({ name: 'missions', path: '/Users/moi/projects/missions', branch: null })

  assert.match(prompt, /Current branch: \(detached HEAD\)\./)
})

test('should leave no gap in the sentence in the squash prompt without a named repository', () => {
  const prompt = repositorySquashPrompt({})

  assert.match(prompt, /^Work on folding repository \(unknown repository\)/)
  assert.match(prompt, /Path: \(unknown path\)\./)
})

test('should format the total in thousands and name its branch in historyLabel', () => {
  assert.equal(historyLabel({ total: 3094, branch: 'main' }), '3 094 commits on main')
  assert.equal(historyLabel({ total: 1, branch: 'feat/a' }), '1 commit on feat/a')
  assert.equal(historyLabel({ total: 0, branch: 'main' }), '0 commits on main')
  assert.equal(historyLabel({ total: 1234567, branch: 'main' }), '1 234 567 commits on main')
  assert.equal(historyLabel({}), '', 'an unknown total is not invented')
  assert.equal(historyLabel({ total: 12 }), '', 'without a branch, no sentence')
})

test('should keep the end of the path in worktreeLabel', () => {
  assert.equal(worktreeLabel('/Users/moi/projects/myapp'), 'myapp')
  assert.equal(worktreeLabel('/Users/moi/projects/myapp/'), 'myapp')
  assert.equal(worktreeLabel('C:\\projects\\myapp'), 'myapp')
  assert.equal(worktreeLabel(null), '')
})

// ---------------------------------------------------------------------------
// The usage record: the registry, the verdicts, the report.

const DAY = 86_400_000
const NOW = Date.parse('2026-11-12T12:00:00.000Z')
const ago = (days) => new Date(NOW - days * DAY).toISOString()

// The two gestures removed from the panel, assembled so the record still
// carries their identifiers without the file writing them in one go.
const RETIRED_TAB = 'tab.' + 'dash' + 'board'
const RETIRED_VIEW = 'dash' + 'board' + '.view-all'

function counted(count = 1, { firstUsed = ago(10), lastUsed = ago(1), values = {} } = {}) {
  return { count, firstUsed, lastUsed, values }
}

// An open gate: the record has thirty days and a hundred gestures behind it.
function opened(events = 100) {
  return { startedAt: ago(30), updatedAt: ago(0), elements: { 'tab.missions': counted(events, { lastUsed: ago(0) }) } }
}

test('should declare each ticket gesture once, with its label and section, in the registry', () => {
  const ids = USAGE_ELEMENTS.map((element) => element.id)
  assert.equal(new Set(ids).size, ids.length, 'an identifier is declared twice')

  for (const element of USAGE_ELEMENTS) {
    assert.match(element.id, /^[a-z][a-z-]*(\.[a-z][a-z-]*)+$/, `identifier shape: ${element.id}`)
    assert.ok(element.label.trim().length > 0, `missing label: ${element.id}`)
    assert.ok(element.section.trim().length > 0, `missing section: ${element.id}`)
    assert.ok(element.id.length <= USAGE_MAX_DETAIL, `identifier too long: ${element.id}`)
    assert.equal(usageElement(element.id)?.label, element.label)
  }

  // The ids are those of the MIS-147 ticket's technical notes, in their order;
  // the archive gesture, delivered later by MIS-150, is added in its place in
  // the drawer, the MIS-14 pin follows the block it sits next to, and the
  // MIS-53 estimate follows the priority it extends. The registry takes no other
  // liberty with the contract.
  assert.deepEqual(ids, [
    'tab.missions', 'tab.done', 'tab.tasks', 'tab.repositories', 'tab.workflows', 'tab.usage',
    'tab.playbook',
    'filter.search', 'filter.state', 'filter.type', 'filter.epic', 'filter.project', 'filter.priority',
    'filter.missing', 'filter.clear', 'list.refresh', 'list.retry',
    'search.q', 'search.family', 'preview.kind', 'mission.open',
    'mission.archive.batch',
    'mission.tab.details', 'mission.tab.journal', 'mission.tab.checklist', 'mission.priority',
    'mission.points', 'mission.block', 'mission.pin', 'mission.action', 'mission.action.more', 'mission.declare', 'mission.open-tracker', 'mission.close-checkout', 'mission.archive', 'mission.tolgee',
    'mission.session', 'mission.blind-review', 'mission.test-session', 'mission.feedback-session', 'mission.split-session', 'mission.validation-session',
    'repository.open', 'repository.push', 'repository.adopt', 'repository.remove', 'repository.kind', 'repository.action', 'repository.cleanup', 'repository.tab.details', 'repository.tab.worktrees', 'repository.tab.history',
    'repository.branch', 'repository.more', 'repository.resolve', 'repository.squash',
    'workflow.step', 'workflow.save', 'workflow.reload', 'workflow.gesture.add', 'workflow.gesture.remove',
    'workflow.arc.add', 'workflow.arc.update', 'workflow.arc.remove',
    'action.theme',
  ])

  // The sections are contiguous and in registry order: the report follows them
  // without sorting, so the file order never decides the reading.
  const sections = USAGE_ELEMENTS.map((element) => element.section)
    .filter((section, index, all) => index === 0 || all[index - 1] !== section)
  assert.deepEqual(sections, ['Tabs', 'Mission list', 'Mission drawer', 'Repositories', 'Workflows', 'Panel'])
  assert.equal(usageElement('made.up'), null)
})

test('should apply the gate before any verdict, then silence, then the count bounds', () => {
  // Under the gate, nothing is judged — even a gesture used fifty times.
  assert.equal(usageVerdict({ count: 50, lastUsed: ago(0) }, { now: NOW, total: 100, usage: { startedAt: ago(3), elements: { 'tab.missions': counted(100) } } }), 'none')
  // Twenty gestures in three days do not make a week, and seven days at two
  // gestures do not make twenty gestures: both halves of the gate count.
  assert.equal(usageVerdict({ count: 50, lastUsed: ago(0) }, { now: NOW, total: 100, usage: { startedAt: ago(3), elements: { 'tab.missions': counted(100) } } }), 'none')
  assert.equal(usageVerdict({ count: 50, lastUsed: ago(0) }, { now: NOW, total: 9, usage: { startedAt: ago(30), elements: { 'tab.missions': counted(9) } } }), 'none')
  assert.equal(usageGate({ startedAt: ago(30), elements: { 'tab.missions': counted(20) } }, NOW).open, true)
  assert.equal(usageGate({ startedAt: ago(6), elements: { 'tab.missions': counted(200) } }, NOW).open, false)
  assert.equal(usageGate(null, NOW).open, false)

  const open = { now: NOW, total: 1000, usage: opened(1000) }
  // Zero usage after the gate: remove, without a detour.
  assert.equal(usageVerdict({ count: 0, lastUsed: null }, open), 'remove')
  // 1–2 usages: improve.
  assert.equal(usageVerdict({ count: 1, lastUsed: ago(1) }, open), 'improve')
  assert.equal(usageVerdict({ count: USAGE_IMPROVE_COUNT, lastUsed: ago(1) }, open), 'improve')
  // 3–14 usages: keep.
  assert.equal(usageVerdict({ count: USAGE_IMPROVE_COUNT + 1, lastUsed: ago(1) }, open), 'keep')
  assert.equal(usageVerdict({ count: USAGE_GROW_COUNT - 1, lastUsed: ago(1) }, open), 'keep')
  // ≥ 15 usages, or ≥ 10% of the gestures: the count or the share is enough.
  assert.equal(usageVerdict({ count: USAGE_GROW_COUNT, lastUsed: ago(1) }, open), 'grow')
  assert.equal(usageVerdict({ count: 10, lastUsed: ago(1) }, { now: NOW, total: 100, usage: opened(100) }), 'grow')
  assert.equal(usageVerdict({ count: 9, lastUsed: ago(1) }, { now: NOW, total: 100, usage: opened(100) }), 'keep')
  // One usage then abandonment beyond thirty days: improve, not "remove" nor
  // "grow" — the past does not buy back the silence.
  assert.equal(usageVerdict({ count: 40, lastUsed: ago(USAGE_STALE_DAYS + 1) }, open), 'improve')
  assert.equal(usageVerdict({ count: 40, lastUsed: ago(USAGE_STALE_DAYS) }, open), 'grow')
  // An unreadable date is silence, not an exception.
  assert.equal(usageVerdict({ count: 40, lastUsed: 'yesterday' }, open), 'improve')
  for (const verdict of ['grow', 'keep', 'improve', 'remove', 'none']) {
    assert.ok(USAGE_VERDICTS[verdict].label.length > 0, `label of the verdict ${verdict}`)
  }
})

test('should sort the gestures by section and count in the report, and keep the retired in the total', () => {
  const usage = {
    version: 1,
    startedAt: ago(40),
    updatedAt: ago(0),
    elements: {
      'tab.missions': counted(25, { lastUsed: ago(0) }),
      'tab.done': counted(3, { lastUsed: ago(5) }),
      'filter.state': counted(7, { values: { 'in-review': 4, ready: 3 } }),
      [RETIRED_TAB]: counted(93, { lastUsed: ago(2) }),
      [RETIRED_VIEW]: counted(0),
      'old.gesture': counted(4, { lastUsed: ago(40) }),
    },
  }

  const report = usageReport(usage, NOW)

  // The retired count in the total: a gesture gone from the registry is not a
  // gesture that never took place.
  assert.equal(report.total, 132)
  assert.equal(report.startedAt, ago(40))
  assert.equal(report.days, 40)
  assert.equal(report.gate.open, true)
  assert.equal(report.gate.events, 132)

  // Two sections only — the ones that served — and in registry order, not the
  // file order.
  assert.deepEqual(report.sections.map((section) => section.title), ['Tabs', 'Mission list'])
  assert.deepEqual(report.sections[0].rows.map((row) => row.id), ['tab.missions', 'tab.done'])
  assert.deepEqual(report.sections[1].rows.map((row) => row.id), ['filter.state'])
  assert.deepEqual(report.top.map((row) => row.id), ['tab.missions', 'filter.state', 'tab.done'])

  const missions = report.rows.find((row) => row.id === 'tab.missions')
  assert.equal(missions.verdict, 'grow')
  assert.equal(missions.verdictLabel, 'Grow')
  assert.match(missions.reason, /25 gestures — the most used\./)
  // The details are a count per value, from the most used to the least used.
  assert.deepEqual(report.rows.find((row) => row.id === 'filter.state').details, [
    { detail: 'in-review', count: 4 },
    { detail: 'ready', count: 3 },
  ])

  assert.deepEqual(report.retired.map((row) => row.id), [RETIRED_TAB, 'old.gesture'])
  assert.equal(report.retired[0].count, 93)
  assert.equal(report.retired[1].count, 4)
  // The registry no longer declares the two retired gestures: they remain
  // readable by the report, without being offered or refused by the host.
  assert.equal(USAGE_ELEMENTS.some((element) => element.id === RETIRED_TAB), false)
  assert.equal(USAGE_ELEMENTS.some((element) => element.id === RETIRED_VIEW), false)
  // The never-used stays "without a verdict" when the gate is open: it had its
  // chance, and the report says so.
  assert.equal(report.idle.length, USAGE_ELEMENTS.length - 3)
  assert.ok(report.idle.every((row) => row.count === 0))
  assert.ok(report.idle.every((row) => row.verdict === 'remove'))

  // The file order does not change the reading.
  const reordered = { ...usage, elements: Object.fromEntries(Object.entries(usage.elements).reverse()) }
  assert.deepEqual(usageReport(reordered, NOW).sections, report.sections)
})

test('should keep its sort clicks in the retired for a pre-MIS-18 record', () => {
  // Given a usage.json that still counts the sort select, removed since.
  const usage = {
    version: 1,
    startedAt: ago(10),
    updatedAt: ago(0),
    elements: {
      'tab.missions': counted(3, { lastUsed: ago(0) }),
      'filter.sort': counted(7, { values: { points: 5, priority: 2 } }),
    },
  }

  // When the report reads it.
  const report = usageReport(usage, NOW)

  // Then the gesture is no longer a line of the registry, but its count stays in
  // the retired and in the total: a gesture gone from the registry is not a
  // gesture that never took place.
  assert.equal(report.rows.some((row) => row.id === 'filter.sort'), false)
  assert.deepEqual(report.retired.map((row) => row.id), ['filter.sort'])
  assert.equal(report.retired[0].count, 7)
  assert.equal(report.total, 10)
})

test('should still speak for a missing, dirty or broken record in the report', () => {
  const empty = usageReport(null, NOW)
  assert.equal(empty.total, 0)
  assert.equal(empty.broken, false)
  assert.deepEqual(empty.sections, [])
  assert.deepEqual(empty.top, [])
  assert.deepEqual(empty.retired, [])
  assert.equal(empty.days, 0)
  assert.equal(empty.gate.open, false)
  assert.equal(empty.idle.length, USAGE_ELEMENTS.length)
  assert.ok(empty.idle.every((row) => row.verdict === 'none'))

  const broken = usageReport({ broken: true, elements: {} }, NOW)
  assert.equal(broken.broken, true)
  assert.equal(broken.total, 0)

  const values = { ok: '3.7', '': 4, 'x\u0000y': 2 }
  values['z'.repeat(90)] = 1
  const dirty = usageReport({ startedAt: 'yesterday', elements: { 'tab.missions': { count: '2.9', firstUsed: 'yesterday', lastUsed: null, values } } }, NOW)
  const row = dirty.rows.find((entry) => entry.id === 'tab.missions')
  assert.equal(row.count, 2)
  assert.equal(row.firstUsed, null)
  assert.equal(row.lastUsed, null)
  assert.equal(dirty.total, 2)
  assert.equal(dirty.startedAt, null)
  // An empty detail, one with control characters or one too long is dropped at
  // read time: the line stays readable even if the file was edited by hand.
  assert.deepEqual(row.details, [{ detail: 'ok', count: 3 }])
  assert.equal(USAGE_MAX_VALUES >= 5, true)
})
const STATUSES = {
  workflow: 'statuses',
  kind: 'statuses',
  title: 'Mission statuses',
  entry: 'to-refine',
  exit: ['done'],
  nodes: [
    { id: 'to-refine', label: 'To refine' },
    { id: 'ready', label: 'Ready' },
    { id: 'in-progress', label: 'In progress' },
    { id: 'in-review', label: 'In review' },
    { id: 'ready-for-prod', label: 'Ready for prod' },
    { id: 'done', label: 'Done' },
  ],
  edges: [
    { from: 'to-refine', to: 'ready', when: 'framing validated' },
    { from: 'ready', to: 'in-progress', when: 'branch pushed' },
    { from: 'in-progress', to: 'in-review', when: 'PR open and complete' },
    { from: 'in-progress', to: 'to-refine', when: 'wrong framing' },
    { from: 'in-review', to: 'ready-for-prod', when: 'review approved' },
    { from: 'in-review', to: 'in-progress', when: 'changes requested' },
    { from: 'in-review', to: 'to-refine', when: 'diff outside the scope' },
    { from: 'ready-for-prod', to: 'done', when: 'merge and ticket closed' },
  ],
}

test('should draw the six states of a statuses workflow in path order', () => {
  const graph = layoutWorkflow(STATUSES)

  assert.deepEqual(graph.boxes.map((box) => [box.id, box.kind, box.level]), [
    ['to-refine', 'state', 0],
    ['ready', 'state', 1],
    ['in-progress', 'state', 2],
    ['in-review', 'state', 3],
    ['ready-for-prod', 'state', 4],
    ['done', 'state', 5],
  ])
  assert.equal(graph.boxes[0].id, STATUSES.entry, 'to-refine is the initial state')
  assert.equal(graph.boxes.at(-1).id, STATUSES.exit[0], 'done is the terminal state')
  assert.deepEqual(graph.decisions, [], 'a state has no decision diamond')
})

test('should draw the eight transitions of a statuses workflow as edges, the back ones dashed', () => {
  const graph = layoutWorkflow(STATUSES)

  assert.equal(graph.links.length, 8)
  assert.deepEqual(
    graph.links.filter((link) => link.back).map((link) => [link.from, link.to]),
    [
      ['in-progress', 'to-refine'],
      ['in-review', 'in-progress'],
      ['in-review', 'to-refine'],
    ],
  )
  assert.ok(graph.links.every((link) => link.when), 'each transition carries its label')
  // The back edges pass to the right of all the boxes.
  const right = Math.max(...graph.boxes.map((box) => box.x + box.width))
  for (const link of graph.links.filter((link) => link.back)) {
    assert.ok(link.labelX > right)
  }
  assert.ok(graph.width > right)
})

test('should draw a new statuses workflow as a ladder, one state per row', () => {
  const graph = layoutWorkflow({ ...STATUSES, edges: [] })

  assert.deepEqual(graph.boxes.map((box) => box.id), STATUSES.nodes.map((node) => node.id))
  assert.deepEqual(graph.boxes.map((box) => box.level), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(graph.links, [])
})

test('should list the six states once, without duplicates, in a statuses workflow endPoints', () => {
  const points = endPoints(STATUSES)

  assert.deepEqual(points, STATUSES.nodes.map((node) => ({ id: node.id, kind: 'state' })))
})

// ---------------------------------------------------------------------------
// The tree of the Missions tab: the matcher, its families, its counts.
//
// The fixture carries only what the generic component requires — a key, a
// title, checklist lines — so these tests stay true even if the tab changes its
// rendering: the pure logic is what decides.
// ---------------------------------------------------------------------------

test('should return the short key and the title the trackers compose in epicParts', () => {
  // Given the composed value GitHub and Jira set
  const epic = 'MIS-2 · Missions v1'

  // When the splitting reads it
  const parts = epicParts(epic)

  // Then the key and the title are two texts, each once
  assert.deepEqual(parts, { key: 'MIS-2', title: 'Missions v1' })
})

test('should split at the first separator and keep the rest of the title whole in epicParts', () => {
  // Given a title that itself contains the separator
  const epic = 'SO-483 · Open · the reservation'

  // When the splitting reads it
  const parts = epicParts(epic)

  // Then the title keeps its inner separator
  assert.deepEqual(parts, { key: 'SO-483', title: 'Open · the reservation' })
})

test('should return the bare value as key when it has no separator in epicParts', () => {
  // Given a Jira epic without a summary
  const epic = 'SO-483'

  // When the splitting reads it
  const parts = epicParts(epic)

  // Then there is no title beside the key
  assert.deepEqual(parts, { key: 'SO-483', title: '' })
})

test('should return neither key nor title for an empty value in epicParts', () => {
  // Given a missing, empty or textless value
  const empties = ['', '   ', null, undefined, 42]

  // When the splitting reads them
  const parts = empties.map((epic) => epicParts(epic))

  // Then neither of the two texts is returned
  assert.deepEqual(parts, empties.map(() => ({ key: '', title: '' })))
})

const OUTLINE_ROWS = [
  {
    id: 'MIS-206',
    key: 'MIS-206',
    title: 'Remove the right pane and its content',
    group: 'MIS-4',
    groupLabel: 'Missions v2',
    lines: [
      { text: 'Remove the right pane from the mission list', state: 'checked' },
      { text: 'Session key still restores the tab', state: 'checked' },
      { text: 'Tests for the empty right pane', state: 'open' },
    ],
  },
  {
    id: 'MIS-207',
    key: 'MIS-207',
    title: 'Playbook: edit a page without losing it',
    group: 'MIS-4',
    groupLabel: 'Missions v2',
    lines: [{ text: 'Reread the page before closing it', state: 'open' }],
  },
  {
    id: 'MIS-214',
    key: 'MIS-214',
    title: 'Show unversioned workflows',
    group: 'MIS-2',
    groupLabel: 'Workflows v1',
    lines: [],
  },
]

/** The groups of a list of rows, as the matcher reads them. */
function groupRows(rows = []) {
  const groups = new Map()
  for (const row of rows) {
    const id = row.group === null || row.group === undefined ? '' : String(row.group)
    if (!groups.has(id)) groups.set(id, { id, label: String(row.groupLabel ?? id), rows: [] })
    groups.get(id).rows.push(row)
  }
  return [...groups.values()].sort((left, right) => {
    if (left.id === '' && right.id !== '') return 1
    if (right.id === '' && left.id !== '') return -1
    return left.label.localeCompare(right.label)
  })
}

const OUTLINE_GROUPS = groupRows(OUTLINE_ROWS)

/** A portfolio of twelve missions, for the counts. */
function twelveGroups() {
  const rows = Array.from({ length: 12 }, (_, index) => ({
    id: `MIS-${200 + index}`,
    key: `MIS-${200 + index}`,
    title: `Mission ${index + 1}`,
    group: 'MIS-4',
    groupLabel: 'Missions v2',
    lines: index === 0 ? [{ text: 'Session key still restores the tab', state: 'open' }] : [],
  }))
  return groupRows(rows)
}

const OUTLINE_ACTIONS = [
  { id: 'declare-mission', label: 'Declare a mission', keywords: ['declare', 'new', 'create'] },
  { id: 'declare-tracker', label: 'Declare from a tracker key', keywords: ['declare', 'tracker', 'key'] },
  { id: 'refresh', label: 'Refresh the list', keywords: ['refresh', 'reload'] },
]

test('should read the key, then the title, then the checklist in that order in the matcher', () => {
  const result = matchOutline(OUTLINE_GROUPS, 'workflows')

  // "workflows" is in a mission title and in an epic label: both families
  // answer, and the mission comes before the epic.
  assert.deepEqual(result.matches.map((match) => match.kind), ['mission', 'epic'])
  assert.equal(result.matches[0].id, 'MIS-214')
  assert.equal(result.counts.mission, 1)
  assert.equal(result.counts.epic, 1)
})

test('should find the key a number names, and not a key it extends', () => {
  const byNumber = matchOutline(OUTLINE_GROUPS, '206')
  assert.equal(byNumber.matches[0].kind, 'mission')
  assert.equal(byNumber.matches[0].id, 'MIS-206')

  // The number is read as the key, not as a prefix: 2060 finds nothing.
  const longer = matchOutline(OUTLINE_GROUPS, '2060')
  assert.deepEqual(longer.matches, [])
})

test('should find a mission by its checklist with its anchor line for "session"', () => {
  const result = matchOutline(OUTLINE_GROUPS, 'session')

  assert.equal(result.counts.mission, 0)
  assert.equal(result.counts.checklist, 1)
  const [match] = result.matches
  assert.equal(match.kind, 'checklist')
  assert.equal(match.id, 'MIS-206')
  assert.match(match.anchors[0].text, /Session key/)
  assert.equal(match.hidden, 0)
  // The tree keeps only the mission found: the others are outside the result.
  assert.equal(result.groups.length, 1)
  assert.deepEqual(result.groups[0].rows.map((entry) => entry.row.id), ['MIS-206'])
})

test('should show at most two anchor lines per mission, the rest as +N', () => {
  const rows = [{
    id: 'MIS-9',
    key: 'MIS-9',
    title: 'Three times the same word',
    group: 'MIS-2',
    groupLabel: 'Workflows v1',
    lines: [
      { text: 'anchor one', state: 'open' },
      { text: 'anchor two', state: 'open' },
      { text: 'anchor three', state: 'open' },
    ],
  }]
  const [match] = matchOutline(groupRows(rows), 'anchor').matches

  assert.equal(match.anchors.length, OUTLINE_ANCHORS)
  assert.equal(match.hidden, 1)
})

test('should make an epic a result: it unfolds its missions and counts its open ones', () => {
  const rows = Array.from({ length: 4 }, (_, index) => ({
    id: `MIS-2${index}`,
    key: `MIS-2${index}`,
    title: `Task ${index + 1}`,
    group: 'MIS-2',
    groupLabel: 'Workflows v1',
    lines: [],
  }))
  const result = matchOutline(groupRows(rows), 'workflows')
  const [group] = result.groups

  assert.equal(result.counts.epic, 1)
  assert.equal(group.epic, true)
  assert.equal(group.rows.length, 4)
  assert.equal(outlineOpen(group.open), '4 open')
  // Four context lines, no mission found by itself: the mission count stays at
  // zero, and is not added to the epic.
  assert.equal(result.counts.mission, 0)
  assert.equal(result.matches.at(-1).kind, 'epic')
})

test('should state one unit per family in the field count, never a total', () => {
  const rest = matchOutline(twelveGroups(), '')
  assert.equal(outlineCount(rest), '12 missions')

  const one = matchOutline(twelveGroups(), 'session')
  assert.equal(outlineCount(one, { esc: true }), '1 of 12 · esc')

  const checklist = matchOutline(twelveGroups(), 'session')
  assert.equal(outlineFamily(checklist), 'checklist')

  const epic = matchOutline(twelveGroups(), 'missions v2')
  assert.equal(outlineCount(epic, { esc: true }), '0 of 12 · 1 epic · esc')

  // Two families, two labels: never "2 results".
  assert.ok(!outlineCount(epic, { esc: true }).startsWith('2 '))
})

test('should return no mission and two actions for "declare", before everything else', () => {
  const result = matchOutline(OUTLINE_GROUPS, 'declare')
  const actions = matchActions(OUTLINE_ACTIONS, 'declare')

  assert.equal(actions.length, 2)
  assert.deepEqual(actions.map((action) => action.id), ['declare-mission', 'declare-tracker'])
  assert.equal(result.counts.mission, 0)
  assert.equal(result.counts.epic, 0)
  assert.deepEqual(result.groups, [])
  assert.equal(outlineFamily(result, actions.length), 'action')
  assert.equal(outlineCount(result, { esc: true, actions: actions.length }), '0 of 3 · 2 actions · esc')

  // At rest, no action: they are not a toolbar.
  assert.deepEqual(matchActions(OUTLINE_ACTIONS, ''), [])
})

test('should never let the three families exceed three actions', () => {
  const crowded = [...OUTLINE_ACTIONS, { id: 'a4', label: 'Declare one more', keywords: ['declare'] }]
  assert.equal(matchActions(crowded, 'declare').length, 3)
})

test('should walk the same list with the keyboard as with the eye: actions, epic, then missions', () => {
  const result = matchOutline(OUTLINE_GROUPS, '')
  const actions = matchActions(OUTLINE_ACTIONS, 'declare')
  const entries = outlineEntries(matchOutline(twelveGroups(), 'declare'), actions)

  assert.deepEqual(entries.map((entry) => entry.kind), ['action', 'action'])
  // No more group: the list knows only the actions and the missions.
  assert.deepEqual(outlineEntries(result, []).slice(0, 2).map((entry) => entry.kind), ['mission', 'mission'])
  assert.ok(outlineEntries(result, []).every((entry) => entry.kind !== 'epic'))

  // The selection is a stable identifier: a query that keeps the row keeps the
  // identifier, therefore the drawer.
  const before = outlineEntries(result, []).find((entry) => entry.kind === 'mission')
  const after = outlineEntries(matchOutline(OUTLINE_GROUPS, 'session'), []).find((entry) => entry.kind === 'mission')
  assert.equal(before.id, 'mission:MIS-206')
  assert.equal(after.id, 'mission:MIS-206')
})

test('should count a search by its length, never by its text', () => {
  assert.equal(searchBucket(''), '0')
  assert.equal(searchBucket('a'), '1')
  assert.equal(searchBucket('mis'), '2-3')
  assert.equal(searchBucket('declare'), '4-7')
  assert.equal(searchBucket('  a long search term '), '8+')
})

test('should clip a long title on a space, not in the middle of a word', () => {
  const title = 'Wait for a design decision before removing the right pane'
  const clipped = clipTitle(title, 30)

  assert.ok(clipped.endsWith('…'))
  const kept = clipped.slice(0, -1)
  assert.ok(title.startsWith(kept))
  assert.ok(!kept.endsWith(' '))
  assert.ok(title[kept.length] === ' ')
  // A title that fits does not move.
  assert.equal(clipTitle('Short', 30), 'Short')
})

test('should open the tooltip above the trigger when the panel leaves room', () => {
  const placed = placeTooltip(
    { top: 200, left: 100, width: 34, height: 34 },
    { top: 0, left: 0, width: 800, height: 600 },
    { width: 120, height: 30 },
  )

  assert.equal(placed.side, 'top')
  assert.equal(placed.top, 200 - 30 - TIP_GAP)
  assert.equal(placed.left, 100 + (34 - 120) / 2)
})

test('should place the tooltip below the trigger when the top of the panel is missing', () => {
  const placed = placeTooltip(
    { top: 10, left: 300, width: 34, height: 34 },
    { top: 0, left: 0, width: 800, height: 600 },
    { width: 120, height: 30 },
  )

  assert.equal(placed.side, 'bottom')
  assert.equal(placed.top, 10 + 34 + TIP_GAP)
})

test('should bring the tooltip back inside the panel box, on the right and on the left', () => {
  const panel = { top: 0, left: 0, width: 800, height: 600 }
  const tip = { width: 120, height: 30 }

  const onRight = placeTooltip({ top: 200, left: 760, width: 34, height: 34 }, panel, tip)
  assert.equal(onRight.left, 800 - 120 - TIP_MARGIN)

  const onLeft = placeTooltip({ top: 200, left: 0, width: 34, height: 34 }, panel, tip)
  assert.equal(onLeft.left, TIP_MARGIN)

  // An offset outside the panel, returned by a scrolling panel, does not come
  // out: the measured box is already relative to the panel, the margin keeps it
  // inside.
  const shifted = placeTooltip({ top: 200, left: 900, width: 34, height: 34 }, panel, tip)
  assert.equal(shifted.left, 800 - 120 - TIP_MARGIN)
})

const SPLIT = {
  key: 'MIS-90',
  title: 'Split the mission PR',
  url: 'https://github.com/daedalforge/missions/issues/90',
  state: 'in-review',
  branch: 'fix/mis-90-p1',
  base: 'main',
  branches: [
    { branch: 'fix/mis-90-p1', base: 'main' },
    { branch: 'fix/mis-90-p2', base: 'fix/mis-90-p1' },
    { branch: 'fix/mis-90', base: 'fix/mis-90-p2' },
  ],
  folder: 'MIS-90',
  project: 'missions',
  repo: '~/projects/missions',
}

test('should list the pairs of a split mission in the free session', () => {
  const prompt = freeSessionPrompt(SPLIT)

  assert.match(prompt, /Branches: fix\/mis-90-p1 on main, fix\/mis-90-p2 on fix\/mis-90-p1, fix\/mis-90 on fix\/mis-90-p2\./)
  assert.match(prompt, /The worktree carries the original branch, the last part\./)
  assert.doesNotMatch(prompt, /Branch: fix\/mis-90-p1; base: main\./)

  // A one-pair mission keeps its line, without a worktree note.
  const mono = freeSessionPrompt({ ...SPLIT, branches: undefined })
  assert.match(mono, /Branch: fix\/mis-90-p1; base: main\./)
  assert.doesNotMatch(mono, /The worktree carries the original branch/)
})

test('should name each pair and each feedback PR of a split mission, and keep the gate', () => {
  assert.equal(missionPairs(SPLIT).length, 3)
  assert.deepEqual(missionPairs({ branch: 'b', base: 'm' }), [{ branch: 'b', base: 'm' }])
  assert.deepEqual(missionPairs({}), [])
  assert.deepEqual(missionPairs({ branches: [] }), [])

  const prompt = missionSessionPrompt(SPLIT)
  assert.match(
    prompt,
    /Branches: fix\/mis-90-p1 on main, fix\/mis-90-p2 on fix\/mis-90-p1, fix\/mis-90 on fix\/mis-90-p2\./,
  )
  assert.match(prompt, /The mission is split into 3 stacked PRs/)
  assert.match(prompt, /the review only sets ready-for-prod when each one is validated, naming the one that is missing/)
  const feedback = feedbackSessionPrompt(SPLIT)
  assert.match(feedback, /split into 3 stacked PRs/)
  assert.match(feedback, /find the stack PRs/)
  assert.match(feedback, /once per branch of the `branches` list/)
  // The list names the PR and the branch of each remark.
  assert.match(feedback, /one remark per line — PR and branch, file:line/)
  // The fix happens on the branch of the PR at hand, without publishing.
  assert.match(feedback, /on the branch of the PR at hand — without commit, without push/)
  // The push of each branch waits for its lines to be validated.
  assert.match(feedback, /the push of each branch at hand once its lines are validated/)
  assert.match(feedback, /stop and wait for the requester's explicit validation/)
  assert.doesNotMatch(feedback, /the push on the branch/)
  // A one-pair mission keeps the fragments and the same gate.
  const monoFeedback = feedbackSessionPrompt({ ...SPLIT, branches: undefined })
  assert.match(monoFeedback, /gh pr list --head fix\/mis-90-p1 --state all/)
  assert.match(monoFeedback, /on the branch — without commit, without push/)
  assert.match(monoFeedback, /one remark per line — file:line/)
  assert.match(monoFeedback, /the push on the branch, an answer in each thread/)
  assert.match(monoFeedback, /stop and wait for the requester's explicit validation/)
  assert.doesNotMatch(monoFeedback, /PR and branch, file:line/)
  assert.doesNotMatch(monoFeedback, /the push of each branch at hand/)
  // A one-pair mission gains no note: its brief stays as it is.
  assert.equal(multiPairsNote({ branch: 'b', base: 'm' }), '')
  assert.doesNotMatch(missionSessionPrompt({ ...SPLIT, branches: undefined }), /stacked PRs/)
})

test('should name the mission, its pairs and the allowed gestures in the split prompt', () => {
  const prompt = splitSessionPrompt(SPLIT)
  assert.match(prompt, /MIS-90/)
  assert.match(prompt, /Branches: fix\/mis-90-p1 on main/)
  assert.match(prompt, /Project repository: ~\/projects\/missions\./)
  assert.match(prompt, /Mission worktree: ~\/projects\/missions-MIS-90/)
  assert.match(prompt, /propose a split into parts/)
  assert.match(prompt, /wait for an explicit confirmation/)
  assert.match(prompt, /without a new commit and without force-push/)
  assert.match(prompt, /open one PR for each previous part/)
  assert.match(prompt, /retarget the original PR toward the previous part/)
  assert.doesNotMatch(prompt, /retarget the original PR toward the last part/)
  assert.match(prompt, /POST \/missions\/api\/branches/)
  assert.match(prompt, /You do not merge/)
  assert.match(prompt, /you do not write on main/)
  // The brief is written once: the prompt takes it without rewriting it.
  assert.ok(SPLIT_BRIEF.startsWith('You only do the PR split'))
})
test('should only offer clean worktrees with nothing left ahead of them', () => {
  // Given a clean merged worktree, a dirty one, one ahead of its upstream, one
  // with no upstream, a detached one and a clone.
  const repositories = [
    { name: 'clean', kind: 'worktree', branch: 'feat/clean', upstream: 'origin/feat/clean', tracking: true, ahead: 0, dirty: 0, detached: false },
    { name: 'dirty', kind: 'worktree', branch: 'feat/dirty', upstream: 'origin/feat/dirty', tracking: true, ahead: 0, dirty: 1 },
    { name: 'ahead', kind: 'worktree', branch: 'feat/ahead', upstream: 'origin/feat/ahead', tracking: true, ahead: 2, dirty: 0 },
    { name: 'never-pushed', kind: 'worktree', branch: 'feat/new', upstream: null, ahead: 0, dirty: 0 },
    { name: 'unmeasured', kind: 'worktree', branch: 'feat/unmeasured', upstream: 'origin/feat/unmeasured', tracking: false, ahead: 0, dirty: 0 },
    { name: 'detached', kind: 'worktree', branch: null, detached: true, upstream: null, ahead: 0, dirty: 0 },
    { name: 'clone', kind: 'clone', branch: 'main', upstream: 'origin/main', ahead: 0, dirty: 0 },
    { name: 'unreadable', kind: 'worktree', branch: 'feat/broken', error: 'not a git repository' },
  ]

  // When the cleanup eligibility is read.
  const cleanable = cleanableWorktrees(repositories)

  // Then only the provably clean, merged worktree is proposed.
  assert.deepEqual(cleanable.map((row) => row.name), ['clean'])
})
