import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import YAML from 'yaml'

/**
 * The models of the Workspace tab: the four steps of the parcours, plus the
 * workflow of the canonical states.
 *
 * A model is the editable view of `workflows/<key>.md`: gestures or states
 * (nodes) and transitions (edges) between canonical states. The document stays
 * the reference — a gesture cites the heading it comes from, and the
 * concordance between the two is reported, never repaired here.
 *
 * Two kinds share the format. `step` models are the method steps, whose nodes
 * are gestures. `statuses` models describe the canonical states themselves: the
 * nodes are the states of `missions/projects.yml`, and the edges are events.
 * An absent `kind` means `step`, so the four historical models stay valid
 * without being rewritten.
 */
export const WORKFLOWS = ['framing', 'execution', 'review', 'closure']

/** The kinds of model the panel can read and edit. */
export const KINDS = ['step', 'statuses']

/** Who performs a gesture or an event. */
export const WRITERS = ['requester', 'session', 'tool']

/** Where the models live, relative to the repository root. */
export const MODEL_DIR = 'workflows/model'

/** Default models directory: the repository this package lives in. */
export const MODELS_DIR = new URL('../workflows/model/', import.meta.url)

/**
 * Where the workflows kept out of git live. Same shape as the versioned
 * directory: the model under `local/model/`, its document one level up. The
 * directory, not a field of the model, says whether a workflow is versioned.
 */
export const LOCAL_MODEL_DIR = 'workflows/local/model'

/** Default local models directory: beside the versioned one, git-ignored. */
export const LOCAL_MODELS_DIR = new URL('../workflows/local/model/', import.meta.url)

/**
 * The two models directories a host works with: the ones beside `projects.yml`
 * when the deployment declares that file, the package's own otherwise. Reading
 * and writing share this pair, so a default deployment never computes a path
 * from the process's working directory.
 */
export function workflowDirs(projectsFile) {
  if (!projectsFile) return { modelsDir: MODELS_DIR, localModelsDir: LOCAL_MODELS_DIR }
  return {
    modelsDir: new URL('../workflows/model/', projectsFile),
    localModelsDir: new URL('../workflows/local/model/', projectsFile),
  }
}

export const MODEL_FILE_SUFFIX = '.yml'

/** The directory every document must stay in. */
const DOCUMENT_PREFIX = 'workflows/'

/**
 * The canonical states of the workspace, with the label, the description and
 * the tracker projection: the native status of the issue, except
 * `ready-for-prod`, which has no native status and stays a label.
 */
export const STATUS_STATES = [
  {
    id: 'to-refine',
    label: 'To refine',
    description: 'The ticket is open; nothing is decided yet.',
    tracker: 'native status Backlog',
  },
  {
    id: 'ready',
    label: 'Ready',
    description: 'The framing is validated: scope, criteria and plan.',
    tracker: 'native status Todo',
  },
  {
    id: 'in-progress',
    label: 'In progress',
    description: 'The branch is pushed; the execution is working.',
    tracker: 'native status In progress',
  },
  {
    id: 'in-review',
    label: 'In review',
    description: 'The PR is open; a reading decides.',
    tracker: 'native status In review',
  },
  {
    id: 'ready-for-prod',
    label: 'Ready for prod',
    description: 'The PR is approved; the requester delivers.',
    tracker: 'label ready-for-prod',
  },
  {
    id: 'done',
    label: 'Done',
    description: 'Merge done, ticket closed, branch deleted.',
    tracker: 'native status Done or closed issue',
  },
]

const MODEL_KEYS = ['workflow', 'kind', 'title', 'description', 'document', 'entry', 'exit', 'nodes', 'edges']
const DESCRIPTION_MAX = 280
const TITLE_MAX = 120
const DEFAULT_ENTRY = 'to-refine'
const DEFAULT_EXIT = ['done']
const DEFAULT_SECTION = 'What we do'
const NODE_KEYS = ['id', 'label', 'section', 'writer', 'condition', 'artifact', 'gate', 'description', 'tracker']
const STATUS_NODE_KEYS = ['id', 'label', 'description', 'tracker']
const EDGE_KEYS = ['from', 'to', 'when', 'writer', 'artifact', 'gate']
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Whether a value can name a model file: a slug, never a path. */
export function isWorkflowKey(value) {
  return typeof value === 'string' && SLUG.test(value)
}

/**
 * The key a title gives: accents are folded, the ligatures open, everything that is
 * not a letter or a digit becomes a dash, and the dashes on the edges go. A
 * title that leaves nothing is a title without a key — the creation refuses it.
 */
export function slugify(title) {
  const folded = String(title ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0153/g, 'oe')
    .replace(/\u0152/g, 'oe')
    .replace(/\u00e6/g, 'ae')
    .replace(/\u00c6/g, 'ae')
    .toLowerCase()
  return folded
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '')
}

/**
 * The document a new workflow starts with. A steps workflow keeps one section
 * open, so the first gesture has a heading to cite; a states workflow is its
 * own vocabulary and needs none.
 */
export function documentStub(title, kind) {
  return kind === 'statuses' ? `# ${title}\n` : `# ${title}\n\n## ${DEFAULT_SECTION}\n`
}

/** Why a description is refused, or null when it is acceptable. */
export function descriptionError(value) {
  if (typeof value !== 'string') return '`description` is text'
  if (value.trim().length > DESCRIPTION_MAX) return `\`description\` is ${DESCRIPTION_MAX} characters at most`
  return null
}

/**
 * Rewrite the first level-one heading of a document. The title lives in the
 * model; the document's own heading follows it, and nothing else is touched.
 */
export function retitleDocument(text, title) {
  const source = String(text ?? '')
  const heading = /^#[ \t]+[^\r\n]*/m
  if (heading.test(source)) return source.replace(heading, `# ${title}`)
  return `# ${title}\n\n${source}`
}

/**
 * The headings of a markdown document, with the path leading to each one.
 *
 * Fenced code is skipped: a `#` inside a shell block is not a heading, and a
 * model that cited it would be citing a comment.
 */
export function readHeadings(markdown) {
  const headings = []
  const stack = []
  let fenced = false
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!match) continue
    const level = match[1].length
    const text = match[2].trim()
    stack.length = level
    stack[level - 1] = text
    headings.push({ level, text, path: stack.slice(0, level).join(' › ') })
  }
  return headings
}

/**
 * The one-line summary of a workflow: its first prose paragraph, with the
 * markdown headings and lists skipped. No summary is invented, and no field is
 * added to the model for it.
 */
export function summaryOf(markdown = '') {
  const paragraph = []
  let started = false
  let fenced = false
  for (const line of String(markdown ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (started) break
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const text = line.trim()
    if (!started) {
      if (!text || /^#/.test(text) || /^([-*+]|\d+\.)\s/.test(text) || /^[|>]/.test(text)) continue
      started = true
      paragraph.push(text)
      continue
    }
    if (!text || /^#/.test(text) || /^([-*+]|\d+\.)\s/.test(text)) break
    paragraph.push(text)
  }
  return paragraph.join(' ')
}

/**
 * Which directory a workflow belongs to, read from the directory itself:
 * `local` under `workflows/local/`, `model` anywhere else. The model carries no
 * such field — a cloned repository must not inherit a lie about where the file
 * sits.
 */
export function scopeOf(dir = MODELS_DIR) {
  const path = fileURLToPath(asUrl(dir)).replace(/\\/g, '/').replace(/\/+$/, '')
  return /(?:^|\/)workflows\/local(?:\/|$)/.test(path) ? 'local' : 'model'
}

/** The document a workflow keeps in its scope: `workflows/local/<key>.md` or not. */
export function expectedDocument(scope, workflow) {
  return `${scope === 'local' ? 'workflows/local' : 'workflows'}/${workflow}.md`
}

/** A file named after its workflow, in the models directory. */
export function modelUrl(dir, workflow) {
  return new URL(`./${workflow}${MODEL_FILE_SUFFIX}`, asUrl(dir))
}

/** The default document of a workflow, one directory above the models. */
export function documentUrl(dir, workflow) {
  return new URL(`../${workflow}.md`, asUrl(dir))
}

/**
 * The document declared by a model, or null when the value would leave the
 * `workflows/` directory. The confinement is checked here, once, for reading
 * and for writing.
 */
export function documentTarget(dir, document) {
  const value = typeof document === 'string' ? document.trim() : ''
  if (!value.startsWith(DOCUMENT_PREFIX) || value.includes('..') || value.includes('\\')) return null
  return new URL(value, repositoryRoot(dir))
}

/**
 * The repository root, from a models directory: one level above `workflows/`
 * whether the models are versioned or local. Resolving documents from there
 * keeps `workflows/local/<key>.md` inside the repository instead of stacking
 * `workflows/` twice.
 */
function repositoryRoot(dir) {
  const base = asUrl(dir)
  return scopeOf(base) === 'local' ? new URL('../../../', base) : new URL('../../', base)
}

/**
 * Validate one model against the vocabulary of the workspace and the headings
 * of its document. Errors are returned, never thrown: the panel shows them.
 */
export function validateModel(doc, { headings = [], states = [], workflow = null, scope = 'model' } = {}) {
  const errors = []
  const fail = (field, code, message) => errors.push({ field, code, message })
  const orphanSections = []

  if (!isObject(doc)) {
    fail('', 'invalid-model', 'a model is a YAML object')
    return { errors, orphanSections }
  }

  const kind = doc.kind === undefined ? 'step' : doc.kind
  if (!KINDS.includes(kind)) fail('kind', 'unknown-kind', `\`kind\` vaut ${KINDS.join(' ou ')}`)
  const statuses = kind === 'statuses'

  checkKeys(doc, MODEL_KEYS, '', fail)

  if (!states.length) {
    fail('entry', 'unknown-states', 'no state vocabulary given: the model cannot be validated')
  }

  if (workflow !== null && String(doc.workflow ?? '').trim() !== workflow) {
    fail('workflow', 'unknown-step', `the file must declare \`workflow: ${workflow}\``)
  }
  if (!nonEmpty(doc.title)) fail('title', 'missing-title', '`title` is required')

  if (doc.description !== undefined && doc.description !== null) {
    const error = descriptionError(doc.description)
    if (error) fail('description', 'invalid-description', error)
  }

  const document = typeof doc.document === 'string' ? doc.document.trim() : ''
  if (!document) fail('document', 'missing-document', '`document` is required')
  else if (!document.endsWith('.md') || !document.startsWith(DOCUMENT_PREFIX) || document.includes('..') || document.includes('\\')) {
    fail('document', 'invalid-document', '`document` names a `.md` file under `workflows/`')
  } else if (scope === 'local' && !document.startsWith(`${DOCUMENT_PREFIX}local/`)) {
    fail('document', 'document-outside-folder', 'A local workflow keeps its document under `workflows/local/`.')
  } else if (scope !== 'local' && document.startsWith(`${DOCUMENT_PREFIX}local/`)) {
    fail('document', 'document-outside-folder', 'A document under `workflows/local/` belongs only to a local workflow.')
  }

  const stateSet = new Set(states)
  if (typeof doc.entry !== 'string' || !stateSet.has(doc.entry)) {
    fail('entry', 'unknown-state', `\`entry\` must be a known state: ${states.join(', ') || '(none)'}`)
  }

  const exits = Array.isArray(doc.exit) ? doc.exit : null
  if (!exits || exits.length === 0) {
    fail('exit', 'missing-exit', '`exit` lists at least one state')
  } else {
    const seen = new Set()
    for (const state of exits) {
      if (typeof state !== 'string' || !stateSet.has(state)) {
        fail('exit', 'unknown-state', `\`exit\` cites an unknown state: ${String(state)}`)
      } else if (seen.has(state)) {
        fail('exit', 'duplicate-state', `\`exit\` cite deux fois ${state}`)
      } else {
        seen.add(state)
      }
    }
    if (typeof doc.entry === 'string' && seen.has(doc.entry)) {
      fail('exit', 'confused-exit', 'a state cannot be both the entry and the exit')
    }
  }

  const nodes = Array.isArray(doc.nodes) ? doc.nodes : []
  if (!Array.isArray(doc.nodes)) fail('nodes', 'missing-nodes', '`nodes` lists the points of the workflow')

  const headingTexts = new Map(headings.map((heading) => [normalize(heading.text), heading]))
  const cited = new Set()
  const nodeIds = new Set()

  nodes.forEach((node, index) => {
    const field = `nodes[${index}]`
    if (!isObject(node)) {
      fail(field, 'invalid-node', 'a point of the workflow is an object')
      return
    }
    checkKeys(node, statuses ? STATUS_NODE_KEYS : NODE_KEYS, field, fail)

    const id = typeof node.id === 'string' ? node.id.trim() : ''
    if (statuses) {
      if (!stateSet.has(id)) {
        fail(`${field}.id`, 'unknown-state', `a statuses node is a canonical state: ${JSON.stringify(node.id ?? null)}`)
      } else if (nodeIds.has(id)) {
        fail(`${field}.id`, 'duplicate-id', `two states carry the id ${id}`)
      } else {
        nodeIds.add(id)
      }
      if (!nonEmpty(node.label)) fail(`${field}.label`, 'missing-label', '`label` names the state')
      for (const key of ['description', 'tracker']) {
        if (node[key] !== undefined && node[key] !== null && typeof node[key] !== 'string') {
          fail(`${field}.${key}`, 'invalid-field', `\`${key}\` is text`)
        }
      }
      return
    }

    if (!SLUG.test(id)) fail(`${field}.id`, 'invalid-id', `\`id\` is a slug (a-z, 0-9, dashes): ${JSON.stringify(node.id ?? null)}`)
    else if (stateSet.has(id)) fail(`${field}.id`, 'conflicting-id', `a step cannot be named like the state ${id}`)
    else if (nodeIds.has(id)) fail(`${field}.id`, 'duplicate-id', `deux gestes portent l'id ${id}`)
    else nodeIds.add(id)

    if (!nonEmpty(node.label)) fail(`${field}.label`, 'missing-label', '`label` describes the step in one sentence')
    if (!WRITERS.includes(node.writer)) {
      fail(`${field}.writer`, 'unknown-writer', `\`writer\` vaut ${WRITERS.join(', ')}`)
    }

    const section = typeof node.section === 'string' ? node.section.trim() : ''
    if (!section) {
      fail(`${field}.section`, 'missing-section', '`section` cites a heading of the document')
    } else if (headings.length && !headingTexts.has(normalize(section))) {
      fail(`${field}.section`, 'absent-section', `the document has no heading "${section}"`)
    } else if (headings.length) {
      cited.add(normalize(section))
    }

    for (const key of ['condition', 'artifact', 'gate', 'description', 'tracker']) {
      if (node[key] !== undefined && node[key] !== null && typeof node[key] !== 'string') {
        fail(`${field}.${key}`, 'invalid-field', `\`${key}\` is text`)
      }
    }
  })

  // A status workflow is the vocabulary itself: every canonical state appears
  // once, in the order the workspace lists them.
  if (statuses) {
    for (const state of states) {
      if (!nodeIds.has(state)) fail('nodes', 'missing-state', `the statuses workflow describes the state ${state}`)
    }
    const order = nodes.map((node) => (isObject(node) ? String(node.id ?? '') : ''))
    if (nodeIds.size === states.length && order.some((id, index) => id !== states[index])) {
      fail('nodes', 'unordered-states', `the states read in the order ${states.join(', ')}`)
    }
  }

  const edges = Array.isArray(doc.edges) ? doc.edges : []
  if (!Array.isArray(doc.edges)) fail('edges', 'missing-arcs', '`edges` lists the arcs')
  const resolvable = (value) => nodeIds.has(value) || stateSet.has(value)
  const arcs = new Set()
  const graph = new Map()

  edges.forEach((edge, index) => {
    const field = `edges[${index}]`
    if (!isObject(edge)) {
      fail(field, 'invalid-arc', 'an arc is an object')
      return
    }
    checkKeys(edge, EDGE_KEYS, field, fail)
    const from = typeof edge.from === 'string' ? edge.from.trim() : ''
    const to = typeof edge.to === 'string' ? edge.to.trim() : ''
    if (!from) fail(`${field}.from`, 'missing-arc', '`from` names a point of the workflow')
    if (!to) fail(`${field}.to`, 'missing-arc', '`to` names a point of the workflow')
    if (from && to && from === to) fail(field, 'arc-loop', 'an arc does not return to itself')
    if (from && !resolvable(from)) fail(`${field}.from`, 'orphan-arc', `\`from\` names no known point: ${from}`)
    if (to && !resolvable(to)) fail(`${field}.to`, 'orphan-arc', `\`to\` names no known point: ${to}`)
    if (edge.when !== undefined && edge.when !== null && typeof edge.when !== 'string') {
      fail(`${field}.when`, 'invalid-field', '`when` is text')
    }
    if (edge.writer !== undefined && edge.writer !== null && !WRITERS.includes(edge.writer)) {
      fail(`${field}.writer`, 'unknown-writer', `\`writer\` vaut ${WRITERS.join(', ')}`)
    }
    for (const key of ['artifact', 'gate']) {
      if (edge[key] !== undefined && edge[key] !== null && typeof edge[key] !== 'string') {
        fail(`${field}.${key}`, 'invalid-field', `\`${key}\` is text`)
      }
    }
    if (from && to) {
      const pair = `${from}\u0000${to}`
      if (arcs.has(pair)) fail(field, 'duplicate-arc', `two arcs go from ${from} to ${to}`)
      else {
        arcs.add(pair)
        if (!graph.has(from)) graph.set(from, [])
        graph.get(from).push(to)
      }
    }
  })

  // Everything must hang together: a gesture nobody reaches is dead weight, and
  // an exit nobody reaches can never be entered. An empty graph is a scaffold
  // waiting for its first arc, not a broken model.
  if (edges.length && typeof doc.entry === 'string' && stateSet.has(doc.entry)) {
    const seen = new Set([doc.entry])
    const queue = [doc.entry]
    while (queue.length) {
      for (const next of graph.get(queue.shift()) ?? []) {
        if (!seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
      }
    }
    for (const id of nodeIds) {
      if (!seen.has(id)) {
        fail(statuses ? 'nodes' : `nodes[${nodes.findIndex((node) => node?.id === id)}]`, statuses ? 'state-unreachable' : 'step-unreachable', `no arc leads to ${id} from ${doc.entry}`)
      }
    }
    if (exits) {
      for (const state of exits) {
        if (typeof state === 'string' && stateSet.has(state) && !seen.has(state)) {
          fail('exit', 'unreachable-exit', `no arc leads to ${state} from ${doc.entry}`)
        }
      }
    }
  }

  if (!statuses) {
    for (const heading of headings) {
      if (heading.level < 2) continue
      if (!cited.has(normalize(heading.text))) orphanSections.push(heading.text)
    }
  }

  return { errors, orphanSections }
}

/** Canonical key order, so an edit of one field does not rewrite the file. */
export function fileModel(model) {
  const statuses = model.kind === 'statuses'
  const value = {
    workflow: model.workflow,
    ...(statuses ? { kind: 'statuses' } : {}),
    title: model.title,
    ...(typeof model.description === 'string' && model.description.trim() ? { description: model.description.trim() } : {}),
    document: model.document,
    entry: model.entry,
    exit: Array.isArray(model.exit) ? [...model.exit] : [],
    nodes: (Array.isArray(model.nodes) ? model.nodes : []).map((node) => compact(statuses
      ? {
          id: node.id,
          label: node.label,
          description: node.description,
          tracker: node.tracker,
        }
      : {
          id: node.id,
          label: node.label,
          section: node.section,
          writer: node.writer,
          condition: node.condition,
          artifact: node.artifact,
          gate: node.gate,
          description: node.description,
          tracker: node.tracker,
        })),
    edges: (Array.isArray(model.edges) ? model.edges : []).map((edge) => compact({
      from: edge.from,
      to: edge.to,
      when: edge.when,
      writer: edge.writer,
      artifact: edge.artifact,
      gate: edge.gate,
    })),
  }
  return value
}

/* ------------------------------------------------------------------------- *
 * Action flows: the procedure of one action, not the lifecycle of a workflow
 * ------------------------------------------------------------------------- */

/**
 * The procedure of one node of a workflow: its entry conditions, its ordered
 * steps, its gate, its forbidden gestures and its proof of exit.
 *
 * A workflow owns the states; an action is a node of a workflow and owns none;
 * an action flow is the manual of that node. It cites the node it belongs to
 * (`workflow`, `action`, `section`, `writer`) instead of duplicating it, and
 * the concordance with the node is reported, never repaired.
 */
export const ACTION_FLOW_KIND = 'action-flow'

/** Where the versioned action flows live, relative to the repository root. */
export const ACTION_MODEL_DIR = 'workflows/model/actions'

/** Default versioned action flows directory: the package's own. */
export const ACTION_MODELS_DIR = new URL('../workflows/model/actions/', import.meta.url)

/** Where the action flows kept out of git live, same shape. */
export const LOCAL_ACTION_MODEL_DIR = 'workflows/local/model/actions'

/** Default local action flows directory: beside the versioned one. */
export const LOCAL_ACTION_MODELS_DIR = new URL('../workflows/local/model/actions/', import.meta.url)

/** The two action flows directories a host works with, like `workflowDirs`. */
export function actionFlowDirs(projectsFile) {
  if (!projectsFile) {
    return { modelsDir: ACTION_MODELS_DIR, localModelsDir: LOCAL_ACTION_MODELS_DIR }
  }
  return {
    modelsDir: new URL('../workflows/model/actions/', projectsFile),
    localModelsDir: new URL('../workflows/local/model/actions/', projectsFile),
  }
}

const ACTION_FLOW_KEYS = ['kind', 'flow', 'title', 'description', 'workflow', 'action', 'section', 'writer', 'entry', 'steps', 'gate', 'forbidden', 'proof']

/** Validate one action flow against the workflows it cites. Errors, never throws. */
export function validateActionFlow(doc, { workflows = [], flows = [], file = null } = {}) {
  const errors = []
  const fail = (field, code, message) => errors.push({ field, code, message })

  if (!isObject(doc)) {
    fail('', 'invalid-flow', 'an action flow is a YAML object')
    return { errors }
  }

  checkKeys(doc, ACTION_FLOW_KEYS, '', fail)

  if (doc.kind !== ACTION_FLOW_KIND) {
    fail('kind', 'unknown-kind', `\`kind\` vaut ${ACTION_FLOW_KIND}`)
  }

  const flow = typeof doc.flow === 'string' ? doc.flow.trim() : ''
  if (!flow) {
    fail('flow', 'missing-flow', '`flow` is required')
  } else if (!isWorkflowKey(flow)) {
    fail('flow', 'invalid-flow', '`flow` is a slug (a-z, 0-9, dashes)')
  } else if (file !== null && flow !== file) {
    fail('flow', 'different-flow', `\`flow\` must equal the file name: ${file}`)
  }

  if (!nonEmpty(doc.title)) {
    fail('title', 'missing-title', '`title` is required')
  }
  if (doc.description !== undefined && doc.description !== null) {
    const error = descriptionError(doc.description)
    if (error) {
      fail('description', 'invalid-description', error)
    }
  }

  const workflowId = typeof doc.workflow === 'string' ? doc.workflow.trim() : ''
  const actionId = typeof doc.action === 'string' ? doc.action.trim() : ''
  const workflow = workflows.find((item) => item.workflow === workflowId) ?? null
  if (!workflowId) {
    fail('workflow', 'missing-workflow', '`workflow` is required')
  } else if (!workflow) {
    fail('workflow', 'unknown-workflow', `workflow inconnu : ${workflowId}`)
  }

  let node = null
  if (!actionId) {
    fail('action', 'missing-action', '`action` is required')
  } else if (workflow) {
    node = (Array.isArray(workflow.nodes) ? workflow.nodes : []).find((item) => item?.id === actionId) ?? null
    if (!node) {
      fail('action', 'unknown-action', `the workflow ${workflowId} has no node ${actionId}`)
    }
  }

  const section = typeof doc.section === 'string' ? doc.section.trim() : ''
  if (!section) {
    fail('section', 'missing-section', '`section` is required')
  } else if (node && node.section !== section) {
    fail('section', 'divergent-section', `the section of the node ${actionId} is "${node.section}"`)
  }

  const writer = typeof doc.writer === 'string' ? doc.writer.trim() : ''
  if (!writer) {
    fail('writer', 'missing-writer', '`writer` is required')
  } else if (!WRITERS.includes(writer)) {
    fail('writer', 'unknown-writer', `\`writer\` vaut ${WRITERS.join(', ')}`)
  } else if (node && node.writer !== writer) {
    fail('writer', 'divergent-writer', `the writer of the node ${actionId} is ${node.writer}`)
  }

  const texts = (field, code) => {
    const value = doc[field]
    if (!Array.isArray(value) || value.length === 0) {
      fail(field, code, `\`${field}\` lists at least one element`)
      return null
    }
    value.forEach((item, index) => {
      if (!nonEmpty(item)) {
        fail(`${field}[${index}]`, 'empty-element', `each element of \`${field}\` is non-empty text`)
      }
    })
    return value
  }

  texts('entry', 'entree-manquante')
  const steps = texts('steps', 'steps-manquantes')
  if (steps) {
    const seen = new Set()
    steps.forEach((step, index) => {
      if (!nonEmpty(step)) {
        return
      }
      const key = normalize(step)
      if (seen.has(key)) {
        fail(`steps[${index}]`, 'duplicate-step', `deux steps disent « ${step} »`)
      } else {
        seen.add(key)
      }
    })
  }
  if (!nonEmpty(doc.gate)) {
    fail('gate', 'missing-gate', '`gate` is required')
  }
  texts('forbidden', 'interdits-manquants')
  if (!nonEmpty(doc.proof)) {
    fail('proof', 'missing-proof', '`proof` is required')
  }

  if (flow && Array.isArray(flows)) {
    const duplicate = flows.find((other) => other?.flow === flow)
    if (duplicate) {
      fail('flow', 'duplicate-flow', `the flow ${flow} already exists (${duplicate.local ? LOCAL_ACTION_MODEL_DIR : ACTION_MODEL_DIR})`)
    }
    if (workflowId && actionId) {
      const pair = flows.find((other) => other?.workflow === workflowId && other?.action === actionId)
      if (pair) {
        fail('action', 'duplicate-pair', `the pair (${workflowId}, ${actionId}) is already described by the flow ${pair.flow}`)
      }
    }
  }

  return { errors }
}

/** Canonical key order, so an edit of one field does not rewrite the file. */
export function fileActionFlow(model = {}) {
  return {
    kind: ACTION_FLOW_KIND,
    flow: model.flow,
    title: model.title,
    ...(typeof model.description === 'string' && model.description.trim() ? { description: model.description.trim() } : {}),
    workflow: model.workflow,
    action: model.action,
    section: model.section,
    writer: model.writer,
    entry: Array.isArray(model.entry) ? model.entry.map((item) => item) : [],
    steps: Array.isArray(model.steps) ? model.steps.map((item) => item) : [],
    gate: model.gate,
    forbidden: Array.isArray(model.forbidden) ? model.forbidden.map((item) => item) : [],
    proof: model.proof,
  }
}

/** One action flow and its concordance with the node it cites. */
export async function readActionFlow(dir = ACTION_MODELS_DIR, flow, { workflows = [], flows = [] } = {}) {
  const base = asUrl(dir)
  const scope = scopeOf(base)
  const file = `${scope === 'local' ? LOCAL_ACTION_MODEL_DIR : ACTION_MODEL_DIR}/${flow}${MODEL_FILE_SUFFIX}`

  let source = null
  try {
    source = await readFile(fileURLToPath(modelUrl(base, flow)), 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error
    }
  }

  let doc = null
  let parseError = null
  if (source !== null) {
    try {
      doc = YAML.parse(source)
    } catch (error) {
      parseError = error
    }
  }

  const read = (field) => (isObject(doc) ? doc[field] : undefined)
  const list = (field) => (Array.isArray(read(field)) ? read(field).filter((item) => typeof item === 'string') : [])
  const entry = {
    kind: ACTION_FLOW_KIND,
    flow,
    title: nonEmpty(read('title')) ? read('title').trim() : flow,
    description: typeof read('description') === 'string' ? read('description').trim() : '',
    workflow: typeof read('workflow') === 'string' ? read('workflow').trim() : '',
    action: typeof read('action') === 'string' ? read('action').trim() : '',
    section: typeof read('section') === 'string' ? read('section').trim() : '',
    writer: typeof read('writer') === 'string' ? read('writer').trim() : '',
    entry: list('entry'),
    steps: list('steps'),
    gate: typeof read('gate') === 'string' ? read('gate') : '',
    forbidden: list('forbidden'),
    proof: typeof read('proof') === 'string' ? read('proof') : '',
    counts: { entry: list('entry').length, steps: list('steps').length, forbidden: list('forbidden').length },
    local: scope === 'local',
    file,
    text: source,
    errors: [],
  }

  if (source === null) {
    entry.errors.push({ field: 'file', code: 'absent-file', message: `${file} is absent` })
  } else if (parseError) {
    entry.errors.push({ field: 'fichier', code: 'invalid-yaml', message: parseError?.message ?? 'YAML invalide' })
  } else {
    entry.errors.push(...validateActionFlow(doc, { workflows, flows, file: flow }).errors)
  }

  return entry
}

/** Load every action flow of one directory, in the order the panel lists them. */
export async function loadActionFlows(dir = ACTION_MODELS_DIR, { workflows = [], flows = [] } = {}) {
  const base = asUrl(dir)
  let names = []
  try {
    names = await readdir(fileURLToPath(base))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { actionFlows: [] }
    }
    throw error
  }

  const actionFlows = []
  for (const name of names.filter((item) => item.endsWith(MODEL_FILE_SUFFIX)).sort()) {
    const flow = name.slice(0, -MODEL_FILE_SUFFIX.length)
    if (!isWorkflowKey(flow)) {
      continue
    }
    actionFlows.push(await readActionFlow(base, flow, { workflows, flows: [...flows, ...actionFlows] }))
  }
  actionFlows.sort((a, b) => String(a.title).localeCompare(String(b.title), 'fr') || String(a.flow).localeCompare(String(b.flow)))
  return { actionFlows }
}

/**
 * Write one action flow after validation. The file is edited in place: a flow
 * is added by a commit, never created or moved by the panel. Nothing is written
 * when the flow has an error.
 */
export async function saveActionFlow(dir, flow, doc, { workflows = [], flows = [] } = {}) {
  const base = asUrl(dir)
  if (!isWorkflowKey(flow)) {
    return { errors: [{ field: 'flow', code: 'invalid-flow', message: `flow inconnu : ${flow}` }], model: null }
  }
  if (!(await exists(modelUrl(base, flow)))) {
    return { errors: [{ field: 'flow', code: 'absent-flow', message: `${flow} is absent: a flow is added by commit, not by the panel` }], model: null }
  }

  const { errors } = validateActionFlow(isObject(doc) ? doc : {}, { workflows, flows, file: flow })
  if (errors.length) {
    const conflict = errors.some((error) => error.code === 'duplicate-flow' || error.code === 'duplicate-pair')
    return { errors, model: null, conflict }
  }

  const value = fileActionFlow(doc)
  await writeFile(modelUrl(base, flow), YAML.stringify(value, { lineWidth: 0 }), 'utf8')
  return { errors: [], model: value, local: scopeOf(base) === 'local' }
}

/** Load every model of the directory, in the order the panel lists them. */
export async function loadWorkflows(dir = MODELS_DIR, { states = [], scope = scopeOf(dir) } = {}) {
  const base = asUrl(dir)
  let names = []
  try {
    names = await readdir(fileURLToPath(base))
  } catch (error) {
    if (error?.code === 'ENOENT') return { workflows: [] }
    throw error
  }

  const workflows = []
  for (const name of names.filter((item) => item.endsWith(MODEL_FILE_SUFFIX)).sort()) {
    const workflow = name.slice(0, -MODEL_FILE_SUFFIX.length)
    if (!isWorkflowKey(workflow)) continue
    workflows.push(await readWorkflow(base, workflow, { states, scope }))
  }
  workflows.sort(compareWorkflows)
  return { workflows }
}

/**
 * The order the panel lists the workflows in: the four method steps, then the
 * other step workflows by title, then the status workflows by title.
 */
export function compareWorkflows(a, b) {
  const group = (entry) => (entry.kind === 'statuses' ? 2 : WORKFLOWS.includes(entry.workflow) ? 0 : 1)
  const left = group(a)
  const right = group(b)
  if (left !== right) return left - right
  if (left === 0) return WORKFLOWS.indexOf(a.workflow) - WORKFLOWS.indexOf(b.workflow)
  return String(a.title).localeCompare(String(b.title), 'fr') || String(a.workflow).localeCompare(String(b.workflow))
}

/** One model and its concordance with its document. */
export async function readWorkflow(dir = MODELS_DIR, workflow, { states = [], scope = scopeOf(dir) } = {}) {
  const base = asUrl(dir)
  const file = `${scope === 'local' ? LOCAL_MODEL_DIR : MODEL_DIR}/${workflow}${MODEL_FILE_SUFFIX}`

  let source = null
  try {
    source = await readFile(fileURLToPath(modelUrl(base, workflow)), 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }

  let doc = null
  let parseError = null
  if (source !== null) {
    try {
      doc = YAML.parse(source)
    } catch (error) {
      parseError = error
    }
  }

  const document = isObject(doc) && typeof doc.document === 'string' ? doc.document : expectedDocument(scope, workflow)
  const { headings, text: markdown, missing } = await readDocument(base, workflow, document)
  const errors = []
  if (missing) errors.push({ field: 'document', code: 'absent-document', message: `the document ${document} is absent` })
  if (source === null) errors.push({ field: 'file', code: 'absent-file', message: `${file} is absent` })
  if (parseError) errors.push({ field: 'fichier', code: 'invalid-yaml', message: parseError?.message ?? 'YAML invalide' })

  const nodes = isObject(doc) && Array.isArray(doc.nodes) ? doc.nodes.filter(isObject) : []
  const edges = isObject(doc) && Array.isArray(doc.edges) ? doc.edges.filter(isObject) : []
  const entry = {
    workflow: isObject(doc) && typeof doc.workflow === 'string' ? doc.workflow : workflow,
    kind: isObject(doc) && doc.kind === 'statuses' ? 'statuses' : 'step',
    title: isObject(doc) && typeof doc.title === 'string' && doc.title.trim() ? doc.title : workflow,
    description: isObject(doc) && typeof doc.description === 'string' ? doc.description.trim() : '',
    document: isObject(doc) && typeof doc.document === 'string' ? doc.document : expectedDocument(scope, workflow),
    summary: summaryOf(markdown),
    entry: isObject(doc) && typeof doc.entry === 'string' ? doc.entry : null,
    exit: isObject(doc) && Array.isArray(doc.exit) ? doc.exit.filter((state) => typeof state === 'string') : [],
    nodes,
    edges,
    counts: { nodes: nodes.length, edges: edges.length },
    headings: headings.map((heading) => heading.text),
    orphanSections: [],
    local: scope === 'local',
    file,
    text: source,
    errors,
  }

  if (source === null || parseError) return entry

  const { errors: modelErrors, orphanSections } = validateModel(doc, { headings, states, workflow, scope })
  return { ...entry, orphanSections, errors: [...errors, ...modelErrors] }
}

/**
 * Write one model after validation. Nothing is written when the model has an
 * error: the file on disk and the panel cannot disagree.
 */
export async function saveWorkflow(dir, workflow, doc, { states = [], local } = {}) {
  const base = asUrl(dir)
  if (!isWorkflowKey(workflow)) {
    return { errors: [{ field: 'workflow', code: 'unknown-workflow', message: `workflow inconnu : ${workflow}` }], model: null }
  }

  const sourceScope = scopeOf(base)
  const targetScope = local === undefined ? sourceScope : (local ? 'local' : 'model')
  const sourceDocument = isObject(doc) && typeof doc.document === 'string'
    ? doc.document
    : expectedDocument(sourceScope, workflow)

  // A move is one gesture: read the source, write the target, then delete the
  // source. Every refusal happens before the first byte is written.
  if (targetScope !== sourceScope) {
    return moveWorkflow(base, workflow, doc, { states, sourceScope, sourceDocument, targetScope })
  }

  const { headings, text } = await readDocument(base, workflow, sourceDocument)
  const model = { ...(isObject(doc) ? doc : {}), workflow }
  const { errors, orphanSections } = validateModel(model, { headings, states, workflow, scope: targetScope })
  if (errors.length) return { errors, orphanSections, model: null }

  const value = fileModel(model)
  const target = modelUrl(base, workflow)
  await mkdir(fileURLToPath(new URL('./', target)), { recursive: true })
  await writeFile(target, YAML.stringify(value, { lineWidth: 0 }), 'utf8')

  // The model is the source of the title: a renamed workflow renames the first
  // heading of its document, and only that line. An absent document stays
  // absent — saving a model never invents one.
  if (text) {
    const retitled = retitleDocument(text, value.title)
    if (retitled !== text) {
      const documentPath = documentTarget(base, sourceDocument) ?? documentUrl(base, workflow)
      await writeFile(fileURLToPath(documentPath), retitled, 'utf8')
    }
  }

  return {
    errors: [],
    orphanSections,
    model: value,
    headings: headings.map((heading) => heading.text),
    local: targetScope === 'local',
  }
}

/**
 * Move one workflow, model and document together, to the other scope. The
 * target's `document` is the directory's convention — the move is also the
 * repair of a hand-written value. An existing target, model or document, is
 * refused before anything is written.
 */
async function moveWorkflow(dir, workflow, doc, { states, sourceScope, sourceDocument, targetScope }) {
  const targetBase = scopedDir(dir, targetScope)
  const targetDocument = expectedDocument(targetScope, workflow)
  const sourceModel = modelUrl(dir, workflow)
  const targetModel = modelUrl(targetBase, workflow)
  const sourceDocumentPath = documentTarget(dir, sourceDocument)
  const targetDocumentPath = documentTarget(targetBase, targetDocument)

  // The source must already obey its directory: a hand-written `document`
  // outside `workflows/local/` (or inside it for a versioned model) is refused
  // rather than moved and deleted out of the wrong folder.
  const sourceInLocal = sourceDocument.startsWith(`${DOCUMENT_PREFIX}local/`)
  if ((sourceScope === 'local') !== sourceInLocal) {
    return {
      errors: [{ field: 'document', code: 'document-outside-folder', message: `The document ${sourceDocument} does not belong to ${scopeDirName(sourceScope)}.` }],
      model: null,
    }
  }

  if (await exists(targetModel)) {
    return {
      errors: [{ field: 'key', code: 'duplicate-key', message: `The key "${workflow}" is already used in ${scopeDirName(targetScope)}.` }],
      model: null,
      conflict: true,
    }
  }
  if (targetDocumentPath && await exists(targetDocumentPath)) {
    return {
      errors: [{ field: 'document', code: 'duplicate-document', message: `The document ${targetDocument} already exists.` }],
      model: null,
      conflict: true,
    }
  }

  const { headings, text } = await readDocument(dir, workflow, sourceDocument)
  const model = { ...(isObject(doc) ? doc : {}), workflow, document: targetDocument }
  const { errors, orphanSections } = validateModel(model, { headings, states, workflow, scope: targetScope })
  if (errors.length) return { errors, orphanSections, model: null }

  const value = fileModel(model)
  await mkdir(fileURLToPath(new URL('./', targetModel)), { recursive: true })
  await writeFile(targetModel, YAML.stringify(value, { lineWidth: 0 }), 'utf8')
  if (text && targetDocumentPath) {
    const retitled = retitleDocument(text, value.title)
    await writeFile(targetDocumentPath, retitled, 'utf8')
  }

  await rm(sourceModel, { force: true })
  if (sourceDocumentPath) await rm(sourceDocumentPath, { force: true })

  return {
    errors: [],
    orphanSections,
    model: value,
    headings: headings.map((heading) => heading.text),
    local: targetScope === 'local',
    moved: true,
  }
}

/**
 * Create one workflow, both files at once: the model and the document stub.
 *
 * The panel asks for three things: the title, the description and the kind.
 * The key is the title's slug, the document is `workflows/<key>.md`, and the
 * entry and the exits start at the canonical `to-refine`/`done` pair — the
 * panel edits them afterwards. A caller that names its own key, document,
 * entry or exits keeps its say: the API stays usable without the panel.
 *
 * An existing file is never overwritten: the creation is refused as soon as
 * one of the two targets is already there.
 */
export async function createWorkflow(dir, draft = {}, { states = [] } = {}) {
  const errors = []
  const fail = (field, code, message) => errors.push({ field, code, message })

  const scope = draft.local === true ? 'local' : 'model'
  const base = scopedDir(dir, scope)
  const otherScope = scope === 'local' ? 'model' : 'local'
  const otherBase = scopedDir(dir, otherScope)

  const title = typeof draft.title === 'string' ? draft.title.trim() : ''
  if (!title) fail('title', 'missing-title', 'The title is required.')
  else if (/[\r\n]/.test(title)) fail('title', 'invalid-title', 'The title fits on one line.')
  else if (title.length > TITLE_MAX) fail('title', 'invalid-title', `The title is ${TITLE_MAX} characters at most.`)

  const description = typeof draft.description === 'string' ? draft.description.trim() : ''
  if (description) {
    const error = descriptionError(description)
    if (error) fail('description', 'invalid-description', error)
  }

  const kind = draft.kind === undefined ? 'step' : draft.kind
  if (!KINDS.includes(kind)) fail('kind', 'unknown-kind', `The kind is ${KINDS.join(' or ')}.`)

  const given = typeof draft.workflow === 'string' && draft.workflow.trim()
    ? draft.workflow.trim()
    : (typeof draft.key === 'string' ? draft.key.trim() : '')
  const workflow = given || slugify(title)
  // An empty title does not add a second error to the one that already says
  // it; a title that produces nothing does.
  if (given) {
    if (!isWorkflowKey(workflow)) fail('key', 'invalid-key', 'Invalid key: lower-case letters, digits and dashes (e.g. my-workflow).')
  } else if (!workflow) {
    if (title) fail('key', 'invalid-key', 'This title produces no key: add a letter or a digit.')
  } else if (!isWorkflowKey(workflow)) {
    fail('key', 'invalid-key', 'Invalid key: lower-case letters, digits and dashes (e.g. my-workflow).')
  }

  const document = typeof draft.document === 'string' && draft.document.trim()
    ? draft.document.trim()
    : expectedDocument(scope, workflow)
  if (!document.endsWith('.md') || !document.startsWith(DOCUMENT_PREFIX) || document.includes('..') || document.includes('\\')) {
    fail('document', 'invalid-document', 'The document is a `.md` file under `workflows/`.')
  }

  const stateSet = new Set(states)
  const entry = typeof draft.entry === 'string' && draft.entry.trim() ? draft.entry.trim() : DEFAULT_ENTRY
  if (!stateSet.has(entry)) {
    fail('entry', 'unknown-state', `Unknown state: "${entry}". States: ${states.join(', ')}.`)
  }

  const exits = draft.exit === undefined || draft.exit === null
    ? [...DEFAULT_EXIT]
    : (Array.isArray(draft.exit) ? draft.exit : String(draft.exit).split(',').map((value) => value.trim()).filter(Boolean))
  if (!exits.length) fail('exit', 'missing-exit', 'At least one exit is required.')
  else {
    const seen = new Set()
    for (const state of exits) {
      if (!stateSet.has(state)) fail('exit', 'unknown-state', `Unknown exit: "${state}". States: ${states.join(', ')}.`)
      else if (seen.has(state)) fail('exit', 'duplicate-state', `The exit ${state} is cited twice.`)
      else seen.add(state)
    }
    if (seen.has(entry)) fail('exit', 'confused-exit', 'A state cannot be both the entry and the exit.')
  }

  if (errors.length) return { errors, entry: null }

  // One key, one workflow: the two directories share a namespace, so a key or a
  // document already taken in the other directory refuses the creation too.
  for (const [where, whereScope] of [[base, scope], [otherBase, otherScope]]) {
    if (await exists(modelUrl(where, workflow))) {
      return {
        errors: [{
          field: 'key',
          code: 'duplicate-key',
          message: whereScope === scope
            ? `The key "${workflow}" is already used.`
            : `The key "${workflow}" is already used in ${scopeDirName(whereScope)}.`,
        }],
        entry: null,
      }
    }
  }
  for (const name of new Set([document, expectedDocument('model', workflow), expectedDocument('local', workflow)])) {
    const target = documentTarget(base, name)
    if (target && await exists(target)) {
      return {
        errors: [{ field: 'document', code: 'duplicate-document', message: `The document ${name} already exists.` }],
        entry: null,
      }
    }
  }

  const known = new Map(STATUS_STATES.map((state) => [state.id, state]))
  const model = {
    workflow,
    kind,
    title,
    ...(description ? { description } : {}),
    document,
    entry,
    exit: [...exits],
    nodes: kind === 'statuses'
      ? states.map((id) => ({
          id,
          label: known.get(id)?.label ?? id,
          description: known.get(id)?.description ?? '',
          tracker: known.get(id)?.tracker ?? '',
        }))
      : [],
    edges: [],
  }
  const { errors: modelErrors } = validateModel(model, { headings: [], states, workflow, scope })
  if (modelErrors.length) return { errors: modelErrors, entry: null }

  const value = fileModel(model)
  const target = modelUrl(base, workflow)
  const documentPath = documentTarget(base, document)
  await mkdir(fileURLToPath(new URL('./', target)), { recursive: true })
  await writeFile(target, YAML.stringify(value, { lineWidth: 0 }), 'utf8')
  if (documentPath) {
    await mkdir(fileURLToPath(new URL('./', documentPath)), { recursive: true })
    await writeFile(documentPath, documentStub(title, kind), 'utf8')
  }

  return { errors: [], entry: await readWorkflow(base, workflow, { states }) }
}

/**
 * The two models directories are twins: `workflows/model/` and
 * `workflows/local/model/`. Give one from the other, whether the caller passes
 * a versioned or a local directory.
 */
function scopedDir(dir, scope) {
  const base = fileURLToPath(asUrl(dir)).replace(/\\/g, '/').replace(/\/+$/, '')
  if (scope === scopeOf(dir)) return pathToFileURL(`${base}/`)
  if (scopeOf(dir) === 'local') return pathToFileURL(`${base.replace(/\/local\/model$/, '/model')}/`)
  return pathToFileURL(`${join(base, '..', 'local', 'model')}/`)
}

/** The relative directory named in a collision message. */
function scopeDirName(scope) {
  return scope === 'local' ? LOCAL_MODEL_DIR : MODEL_DIR
}

/** The document of a workflow, and its headings when it can be read. */
async function readDocument(dir, workflow, document = `workflows/${workflow}.md`) {
  const target = documentTarget(dir, document) ?? documentUrl(dir, workflow)
  try {
    const text = await readFile(fileURLToPath(target), 'utf8')
    return { headings: readHeadings(text).filter((heading) => heading.level >= 2), text, missing: false }
  } catch (error) {
    if (error?.code === 'ENOENT') return { headings: [], text: '', missing: true }
    throw error
  }
}

async function exists(url) {
  try {
    await stat(fileURLToPath(url))
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function asUrl(dir) {
  if (dir instanceof URL) return dir
  return pathToFileURL(String(dir).endsWith('/') ? String(dir) : `${dir}/`)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function normalize(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function checkKeys(value, allowed, field, fail) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(field ? `${field}.${key}` : key, 'unknown-key', `the key "${key}" is not recognized`)
    }
  }
}

function compact(value) {
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null) continue
    if (typeof item === 'string' && item.trim() === '') continue
    out[key] = item
  }
  return out
}
