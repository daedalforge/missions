#!/usr/bin/env node
/**
 * field.mjs — writes the state, the priority or the estimate of a GitHub mission.
 *
 * On a board with a native status (`statuses:` in `projects.yml`), the state
 * is written through the `setIssueStatus` mutation, except `ready-for-prod`, which stays a
 * label set on the issue. The priority and the estimate live in the organization
 * fields (`fields:`) when the board declares them. The `blocked` label,
 * lui, reste un label : `gh issue edit <n> --add-label blocked`.
 *
 *   node tools/field.mjs <state|priority|points> <KEY> <valeur> [--projects <fichier>]
 *
 * The value is the canonical word for the state and the priority (`in-review`,
 * `high`), the size for the estimate (`point` of the workspace scale). The
 * tracker `map` owns the label name and the field options, the
 * commande l'affiche.
 *
 * Exit codes: 0 written, 1 refusal (board, key or unknown value), 2 usage.
 */
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { POINTS_SCALE } from '../lib/mission.js'
import { loadProjects, readerFor, trackerForKey } from '../lib/projects.js'
import { setField, setState } from '../lib/trackers/github.js'

const USAGE = `Usage : node tools/field.mjs <state|priority|points> <KEY> <valeur> [--projects <fichier>]

  state     <KEY> <to-refine|ready|in-progress|in-review|ready-for-prod|done>
  priority  <KEY> <urgent|high|normal|low>
  points    <KEY> <${POINTS_SCALE.join('|')}>

The \`blocked\` label stays a label: gh issue edit <n> --add-label blocked.
The state is the issue's native status; \`ready-for-prod\` stays a label.
`

function usage(message) {
  if (message) console.error(`field: ${message}`)
  console.error(USAGE)
  process.exit(2)
}

const argv = process.argv.slice(2)
const positional = []
let projectsFile = null
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index]
  if (arg === '--projects') {
    projectsFile = argv[index + 1] ?? null
    index += 1
    if (!projectsFile) usage('--projects attend un fichier')
    continue
  }
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE)
    process.exit(0)
  }
  positional.push(arg)
}

const [role, key, ...rest] = positional
if (!role || !key || rest.length === 0) usage('three arguments are expected')
if (!['state', 'priority', 'points'].includes(role)) usage(`unknown role: ${role}`)
const value = rest.join(' ').trim()

let bundle
try {
  bundle = await loadProjects(projectsFile ? pathToFileURL(resolve(projectsFile)) : undefined)
} catch (error) {
  console.error(`field: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

const { canonical, trackers } = bundle
const tracker = trackerForKey(trackers, key)
if (!tracker) {
  const references = trackers.map((entry) => entry.reference).join(', ')
  console.error(`field: no board declares ${key} (references: ${references})`)
  process.exit(1)
}
if (tracker.tracker !== 'github') {
  console.error(`field: ${tracker.id} is a ${tracker.tracker} board, not GitHub`)
  process.exit(1)
}
if (role === 'state' && !tracker.statuses) {
  console.error(`field: ${tracker.id} declares no native statuses (statuses) in projects.yml`)
  process.exit(1)
}
if (role !== 'state' && !tracker.fields?.[role]) {
  console.error(`field: ${tracker.id} declares no fields.${role} in projects.yml`)
  process.exit(1)
}

try {
  const result = role === 'state'
    ? await writeState(tracker, canonical, key, value)
    : await writeField(tracker, canonical, key, role, value)
  console.log(`${key} : ${role} → ${result.value} (${tracker.name})`)
} catch (error) {
  console.error(`field: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

/** The state is canonical: `setState` owns the native status or the label. */
async function writeState(tracker, canonical, key, value) {
  if (!canonical.states.includes(value)) {
    throw new Error(`${value} is not a workspace state (${canonical.states.join(', ')})`)
  }
  return setState(readerFor(tracker), key, { state: value })
}

/** The priority and the estimation keep their field's own option names. */
async function writeField(tracker, canonical, key, role, value) {
  if (role === 'points') {
    const target = Number(value)
    if (!POINTS_SCALE.includes(target)) {
      throw new Error(`${value} is not a size of the scale (${POINTS_SCALE.join(', ')})`)
    }
    return setField(readerFor(tracker), key, { role, value: target })
  }
  const allowed = canonical.priorities
  if (!allowed.includes(value)) {
    throw new Error(`${value} is not a workspace priority (${allowed.join(', ')})`)
  }
  const option = tracker.map?.priorities?.[value]
  if (option === null || option === undefined) {
    throw new Error(`${tracker.id} has no option for ${role} ${value}`)
  }
  return setField(readerFor(tracker), key, { role, value: option })
}
