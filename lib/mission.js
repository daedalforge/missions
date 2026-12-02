/**
 * Normalization: from a tracker issue to the panel's shared shape.
 *
 * The canonical vocabulary comes from `projects.yml`; a project's mapping is
 * inverted once (tracker name -> canonical name), never guessed on screen.
 */

/**
 * The one label that says a mission is blocked, on both trackers.
 *
 * It is a label, never a state: the project `map` does not translate it, and a
 * blocked mission keeps the state it already had. The workspace names it, the
 * tracker only stores it.
 */
export const BLOCKED_LABEL = 'blocked'

/** Whether the tracker's labels carry the blocked label (case-insensitive). */
export function isBlocked(labels = []) {
  return (labels ?? []).some((label) => String(label).toLowerCase() === BLOCKED_LABEL)
}

/**
 * The sizes an estimation may take, and the only ones the host writes.
 *
 * Defined in `lib/view.js` because `tools/build.mjs` inlines that module into
 * the panel bundle, and the drawer's select offers the same list. Re-exported
 * here so the host's route keeps reading the scale from this module.
 */
export { POINTS_SCALE } from './view.js'

/**
 * The workflow, in the order the panel reads it.
 *
 * The list is the panel's, not a tracker's: a project maps its statuses onto
 * these canonical names, so one dependency threshold reads the same on both.
 */
export const WORKFLOW_ORDER = ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done']

/** The state a dependent mission waits for: its blocker must have reached it. */
const REVIEW_STATE = 'in-review'

/**
 * Whether a blocker in this state still holds the dependent mission back.
 *
 * Only a canonical state known to the workflow can precede the review: an
 * unmapped state (`null`) says nothing, and never blocks.
 */
export function stateBeforeReview(state) {
  const index = WORKFLOW_ORDER.indexOf(state)
  return index !== -1 && index < WORKFLOW_ORDER.indexOf(REVIEW_STATE)
}

/**
 * Invert one mapping table: tracker values -> canonical names.
 *
 * A canonical name may list several tracker values: a Jira workflow often has
 * more statuses than the canonical vocabulary, and several of them mean the
 * same step (`In Progress` and `Local Testing`, for instance).
 */
function invertTable(table = {}) {
  const inverse = new Map()
  for (const [canonical, value] of Object.entries(table ?? {})) {
    for (const single of Array.isArray(value) ? value : [value]) {
      if (single !== null && single !== undefined) inverse.set(String(single), canonical)
    }
  }
  return inverse
}

/** Invert a project `map`: tracker values -> canonical names. */
export function invertMap(map = {}) {
  return {
    states: invertTable(map.states),
    types: invertTable(map.types),
    priorities: invertTable(map.priorities),
  }
}

/** First value known to the table (GitHub labels, for instance). */
export function firstKnown(values, table) {
  for (const value of values) {
    if (table.has(String(value))) return String(value)
  }
  return null
}

/**
 * The only value known to the table, or none.
 *
 * The workflow allows one state label per mission: two known values are a
 * conflict to fix, not a precedence to resolve. `conflict` names the canonical
 * values, sorted so the message does not depend on the order the tracker
 * returned them in.
 */
export function onlyKnown(values, table) {
  const known = []
  for (const value of values) {
    const key = String(value)
    if (table.has(key) && !known.includes(key)) known.push(key)
  }
  if (known.length === 0) return { value: null, conflict: [] }
  if (known.length === 1) return { value: known[0], conflict: [] }
  const conflict = [...new Set(known.map((value) => table.get(value)))].sort()
  return { value: null, conflict }
}

/**
 * The dependencies that still block, from the tracker's raw links.
 *
 * A dependency counts once (two links to the same key are one edge), and only
 * when its mapped state precedes the review: a blocker already in review or
 * further no longer holds. The order is the workflow's, so the list reads the
 * way the missions advance; keys break ties to keep it stable.
 */
function blockersOf(rawBlockers, inverse) {
  const byKey = new Map()
  for (const raw of Array.isArray(rawBlockers) ? rawBlockers : []) {
    const key = raw?.key
    if (!key) {
      continue
    }
    if (byKey.has(String(key))) {
      continue
    }
    const rawState = raw.rawState
    const state = rawState === null || rawState === undefined ? null : (inverse.states.get(String(rawState)) ?? null)
    // In review or past it, a dependency no longer blocks; an unmapped state
    // is not a claim the panel can read.
    if (!stateBeforeReview(state)) {
      continue
    }
    byKey.set(String(key), {
      key: String(key),
      title: String(raw.title ?? ''),
      state,
      url: raw.url ?? null,
    })
  }
  return [...byKey.values()].sort(
    (a, b) =>
      WORKFLOW_ORDER.indexOf(a.state) - WORKFLOW_ORDER.indexOf(b.state) ||
      a.key.localeCompare(b.key),
  )
}

/**
 * Product of an issue, from its Jira labels and the site's `products` table.
 *
 * The table order decides: the first known label wins. Labels that are themes
 * (`feature-x`), partners or tools are not products.
 */
function productOf(labels, table) {
  const known = new Set((labels ?? []).map((label) => String(label).toLowerCase()))
  for (const [label, name] of Object.entries(table ?? {})) {
    if (known.has(String(label).toLowerCase())) return { id: String(label).toLowerCase(), name }
  }
  return null
}

/**
 * Reduce an issue to the shared shape.
 *
 * A state or type without a mapping stays `null`: the panel shows it as
 * unknown rather than lending it a value. The project is the product label
 * when the source maps one; otherwise it is the declared source.
 *
 * `closed` says the source itself closed the issue — GitHub closes its issues
 * and keeps their labels, so a closed issue is done whatever label it kept.
 * Only the read of finished missions passes it; the open list never does.
 *
 * `rawBlockers` are the incoming `Blocks` links, reduced by the adapter to
 * `{key, title, rawState, url}`: their state is mapped here, so the threshold
 * that makes a dependency block is the panel's, not a site's.
 */
export function normalizeIssue({
  project,
  key,
  number = null,
  title = '',
  rawState = null,
  stateConflict = [],
  rawType = null,
  rawPriority = null,
  rawPoints = null,
  rawLabels = [],
  rawBlockers = [],
  closed = false,
  epic = null,
  url = null,
  updatedAt = null,
  inverse,
}) {
  const known = rawState === null || rawState === undefined ? null : (inverse.states.get(String(rawState)) ?? null)
  const state = closed ? 'done' : known
  const type = rawType === null || rawType === undefined ? null : (inverse.types.get(String(rawType)) ?? null)
  const priority =
    rawPriority === null || rawPriority === undefined ? null : (inverse.priorities.get(String(rawPriority)) ?? null)
  const points = Number.isFinite(Number(rawPoints)) && rawPoints !== null && rawPoints !== '' ? Number(rawPoints) : null

  const product = productOf(rawLabels, project.map?.labels)

  const blockedByLabel = isBlocked(rawLabels)
  const blockers = blockersOf(rawBlockers, inverse)

  return {
    project: product ? product.id : project.id,
    projectName: product ? product.name : (project.name ?? project.id),
    key,
    number,
    title: String(title ?? ''),
    state,
    // A closed issue has left the workflow: the labels it kept no longer
    // conflict with anything the panel could act on.
    stateConflict: closed ? [] : (Array.isArray(stateConflict) ? stateConflict : []),
    // A label that never maps to a state: reading it does not translate it.
    blockedByLabel,
    // The incoming `Blocks` links whose state still precedes the review; a
    // project without links reads an empty list.
    blockers,
    // Two causes, one mark: the label on the issue, or a dependency that has
    // not reached the review. The label is the copy's cause, the links the
    // structured one.
    blocked: blockedByLabel || blockers.length > 0,
    type,
    priority,
    points,
    // The project's clone on this machine, declared in `projects.yml`: the
    // feedback session is told where the PR lives instead of guessing it.
    repo: project.repo ?? null,
    // The board that holds the ticket, declared in `projects.yml`: a session
    // reads an issue with `gh`, so a Jira mission cannot offer the gesture.
    tracker: project.tracker ?? null,
    // The Tolgee block of the project, or null: the panel shows the import
    // action only where the project declares its translations.
    translations: project.translations ?? null,
    epic: epic ?? null,
    url: url ?? null,
    updatedAt: updatedAt ?? null,
  }
}
