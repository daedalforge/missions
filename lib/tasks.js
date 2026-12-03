import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { writeAtomically } from './branches.js'
import { MISSIONS_DIR } from './projects.js'
import { Document, Scalar, YAMLMap, YAMLSeq, parseDocument } from 'yaml'

const PACKAGE_TASKS_DIR = new URL('../missions/', import.meta.url)
const PACKAGE_PROJECTS = new URL('../missions/projects.yml', import.meta.url)

/** A checkout reads its local tasks; an installed copy reads the user's. */
export const TASKS_DIR = existsSync(PACKAGE_PROJECTS) ? PACKAGE_TASKS_DIR : pathToFileURL(`${MISSIONS_DIR}/`)
export const TASKS_FILE = 'tasks.yml'
export const TASK_PRIORITIES = ['urgent', 'high', 'normal', 'low']
export const DEFAULT_TASK_PRIORITY = 'normal'
export const TASK_ACTIONS = ['create', 'update', 'toggle', 'delete']

const HEADER = ' Tâches du poste — jamais versionné.'
const DUE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Read the personal tasks of this machine.
 *
 * A missing file is an empty list, not an error. A broken file is reported and
 * read as empty; a readable file with an invalid entry keeps its valid tasks
 * and reports the entry. The panel then shows the tasks it can prove and says
 * what it could not read, and any write is refused instead of repairing the
 * file on its own.
 */
export async function loadTasks(dir = TASKS_DIR) {
  const root = toRoot(dir)
  let text
  try {
    text = await readFile(join(root, TASKS_FILE), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { tasks: [], errors: [] }
    return { tasks: [], errors: [{ project: 'tasks', message: `${TASKS_FILE}: ${error.message}` }] }
  }

  const store = parseStore(text)
  return {
    tasks: store.tasks,
    errors: store.errors.map((message) => ({ project: 'tasks', message })),
  }
}

/** Open tasks first, closed ones after; the file order holds inside a group. */
export function orderTasks(tasks = []) {
  return [...tasks].sort((left, right) => Number(left.done) - Number(right.done))
}

const queues = new Map()

/**
 * Apply one write to `tasks.yml`.
 *
 * Saves are serialised per store and renamed into place. The store is read
 * again under its turn: an unreadable file, or one holding an invalid entry,
 * refuses the write with `status: 409` and is left untouched. A request the
 * host refuses carries `status: 400`; an unknown identifier, `status: 404`.
 */
export async function saveTask(dir = TASKS_DIR, request = {}) {
  const root = resolve(toRoot(dir))
  const previous = queues.get(root) ?? Promise.resolve()
  let release
  const current = new Promise((done) => {
    release = done
  })
  const tail = previous.then(() => current)
  queues.set(root, tail)

  await previous.catch(() => {})
  try {
    return await writeTask(root, request)
  } finally {
    release()
    if (queues.get(root) === tail) queues.delete(root)
  }
}

async function writeTask(root, request) {
  const action = request?.action
  if (!TASK_ACTIONS.includes(action)) throw invalid('unknown task action')

  const store = await readStore(root)
  const now = new Date().toISOString()
  const result = applyAction(store, action, request, now)

  if (store.document.contents === null) store.document.commentBefore = HEADER
  store.document.set('tasks', tasksToNodes(store.tasks))
  store.document.set('nextId', store.nextId)

  await mkdir(root, { recursive: true })
  await writeAtomically(join(root, TASKS_FILE), String(store.document))

  return result
}

function applyAction(store, action, request, now) {
  if (action === 'create') {
    const task = {
      id: store.nextId,
      title: cleanTitle(request.title),
      description: cleanDescription(request.description),
      priority: cleanPriority(request.priority, DEFAULT_TASK_PRIORITY),
      due: cleanDue(request.due),
      done: readDone(request.done, false),
      createdAt: now,
      updatedAt: now,
    }
    store.tasks = [...store.tasks, task]
    store.nextId += 1
    return { action, task }
  }

  const id = readId(request.id)

  if (action === 'delete') {
    const found = store.tasks.some((task) => task.id === id)
    if (!found) throw notFound(`unknown task: ${id}`)
    store.tasks = store.tasks.filter((task) => task.id !== id)
    return { action, id }
  }

  const index = store.tasks.findIndex((task) => task.id === id)
  if (index < 0) throw notFound(`unknown task: ${id}`)
  const current = store.tasks[index]

  if (action === 'toggle') {
    if (typeof request.done !== 'boolean') throw invalid('done must be a boolean')
    const next = { ...current, done: request.done, updatedAt: now }
    store.tasks = store.tasks.map((task, at) => (at === index ? next : task))
    return { action, task: next }
  }

  const next = {
    ...current,
    title: request.title === undefined ? current.title : cleanTitle(request.title),
    description: request.description === undefined ? current.description : cleanDescription(request.description),
    priority: request.priority === undefined ? current.priority : cleanPriority(request.priority, current.priority),
    due: request.due === undefined ? current.due : cleanDue(request.due),
    updatedAt: now,
  }
  store.tasks = store.tasks.map((task, at) => (at === index ? next : task))
  return { action, task: next }
}

async function readStore(root) {
  let text
  try {
    text = await readFile(join(root, TASKS_FILE), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { document: new Document(), tasks: [], nextId: 1, errors: [] }
    throw conflict(`${TASKS_FILE}: ${error.message}`)
  }

  const store = parseStore(text)
  if (store.errors.length > 0) throw conflict(store.errors[0])
  return store
}

function parseStore(text) {
  const errors = []
  const document = parseDocument(text)
  if (document.errors.length > 0) {
    return { document, tasks: [], nextId: 1, errors: [`${TASKS_FILE}: ${document.errors[0].message}`] }
  }

  const raw = document.toJS()
  if (raw === null || raw === undefined) return { document, tasks: [], nextId: 1, errors }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { document, tasks: [], nextId: 1, errors: [`${TASKS_FILE}: must be a mapping`] }
  }

  const list = raw.tasks
  if (list !== undefined && list !== null && !Array.isArray(list)) {
    return { document, tasks: [], nextId: 1, errors: [`${TASKS_FILE}: tasks must be a list`] }
  }

  const tasks = []
  const seen = new Set()
  for (const [index, entry] of (list ?? []).entries()) {
    const read = readStoredTask(entry, index)
    if (read.error) {
      errors.push(`${TASKS_FILE}: ${read.error}`)
      continue
    }
    if (seen.has(read.task.id)) {
      errors.push(`${TASKS_FILE}: task ${read.task.id}: duplicate id`)
      continue
    }
    seen.add(read.task.id)
    tasks.push(read.task)
  }

  const stored = raw.nextId
  if (stored !== undefined && stored !== null && (!Number.isInteger(stored) || stored < 1)) {
    errors.push(`${TASKS_FILE}: nextId must be a positive integer`)
  }
  const maxId = tasks.reduce((max, task) => Math.max(max, task.id), 0)
  const nextId = Math.max(maxId + 1, Number.isInteger(stored) ? stored : 1)

  return { document, tasks, nextId, errors }
}

function readStoredTask(entry, index) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return { error: `entry ${index + 1} must be a mapping` }
  }
  const id = entry.id
  if (!Number.isInteger(id) || id < 1) {
    return { error: `entry ${index + 1}: id must be a positive integer` }
  }
  try {
    return {
      task: {
        id,
        title: cleanTitle(entry.title),
        description: cleanDescription(entry.description),
        priority: cleanPriority(entry.priority, DEFAULT_TASK_PRIORITY),
        due: cleanDue(entry.due),
        done: readDone(entry.done, false),
        createdAt: readTimestamp(entry.createdAt, 'createdAt'),
        updatedAt: readTimestamp(entry.updatedAt, 'updatedAt'),
      },
    }
  } catch (error) {
    return { error: `task ${id}: ${error.message}` }
  }
}

function tasksToNodes(tasks) {
  const sequence = new YAMLSeq()
  sequence.items = tasks.map((task) => {
    const node = new YAMLMap()
    node.set('id', task.id)
    node.set('title', task.title)
    node.set('description', task.description === null ? null : block(task.description))
    node.set('priority', task.priority)
    node.set('due', task.due === null ? null : quoted(task.due))
    node.set('done', task.done)
    node.set('createdAt', quoted(task.createdAt))
    node.set('updatedAt', quoted(task.updatedAt))
    return node
  })
  return sequence
}

/**
 * A multi-line description keeps its line breaks: a quoted scalar folds them
 * into spaces, so the details would come back on one line. The block literal
 * strips the final newline (`|-`), which is what `trim` already removed.
 */
function block(value) {
  const scalar = new Scalar(value)
  scalar.type = Scalar.BLOCK_LITERAL
  return scalar
}

function quoted(value) {
  const scalar = new Scalar(value)
  scalar.type = Scalar.QUOTE_SINGLE
  return scalar
}

function cleanTitle(value) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid('title is missing')
  return value.trim()
}

function cleanPriority(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || !TASK_PRIORITIES.includes(value)) {
    throw invalid(`priority must be one of ${TASK_PRIORITIES.join(', ')}`)
  }
  return value
}

function cleanDescription(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw invalid('description must be a string')
  const text = value.trim()
  return text === '' ? null : text
}

function cleanDue(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw invalid('due must be a YYYY-MM-DD date')
  const text = value.trim()
  if (text === '') return null
  const match = DUE_PATTERN.exec(text)
  if (match === null) throw invalid(`due must be a YYYY-MM-DD date: ${text}`)
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(0)
  date.setUTCHours(0, 0, 0, 0)
  date.setUTCFullYear(year, month - 1, day)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw invalid(`due is not a real date: ${text}`)
  }
  return text
}

function readDone(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw invalid('done must be a boolean')
  return value
}

function readTimestamp(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${field} must be a timestamp`)
  return value
}

function readId(value) {
  if (!Number.isInteger(value) || value < 1) throw invalid('id must be a positive integer')
  return value
}

function toRoot(dir) {
  return dir instanceof URL ? fileURLToPath(dir) : String(dir)
}

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 })
}

function notFound(message) {
  return Object.assign(new Error(message), { status: 404 })
}

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 })
}
