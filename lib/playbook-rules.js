/**
 * The form of a playbook page, shared by the CLI and the panel.
 *
 * `tools/check-playbook.mjs` is the reference: it keeps its IO and its
 * `main()`, and imports these rules so a save from the panel refuses exactly
 * what the command line would refuse. Nothing here touches the disk: the CLI
 * reads the tree, `lib/playbooks.js` reads one page, both hand the text to
 * `checkPage`.
 */

import { basename } from 'node:path'

import { PLAYBOOK_DIR, PLAYBOOK_STEP_FILES, PLAYBOOK_WORKSPACE } from './view.js'

/** The page that holds the fourteen interdictions, as a path from the repository root. */
const WORKSPACE_PAGE = `${PLAYBOOK_DIR}/${PLAYBOOK_WORKSPACE}`

/** The six sections every page carries, in the order the contract names them. */
export const SECTIONS = [
  "## Avant d'agir",
  "## Les gestes, dans l'ordre",
  '## Pièges observés',
  '## Preuve de sortie',
  '## Les règles',
  '## La fiche du dépôt',
]

/** The states a step enters and leaves, as the page's first table says them. */
export const STATES = {
  framing: { entry: 'to-refine', exit: 'ready' },
  'execution': { entry: 'ready', exit: 'in-review' },
  review: { entry: 'in-review', exit: 'ready-for-prod' },
  'closure': { entry: 'ready-for-prod', exit: 'done' },
}

/** The workflow document each step's page must cite. */
export const WORKFLOW_DOCS = {
  framing: 'workflows/framing.md',
  'execution': 'workflows/execution.md',
  review: 'workflows/review.md',
  'closure': 'workflows/closure.md',
}

/** A page longer than this many lines is out of contract. */
export const MAX_LINES = 200

/** The workspace page numbers this many interdictions. */
export const INTERDICTS = 14

/** The pages the index table names, as paths from the repository root. */
export function indexedPages(readme) {
  const pages = new Set()
  for (const line of readme.split('\n')) {
    const match = /^\|\s*`(playbook\/[^`]+\.md)`\s*\|/.exec(line)
    if (match) {
      pages.add(match[1])
    }
  }
  return pages
}

/** The pages the reading contract names for each step, in table order. */
export function contractRows(readme) {
  const rows = new Map()
  for (const line of readme.split('\n')) {
    const match = /^\|\s*([^|]+?)\s*\|(.*)\|\s*$/.exec(line)
    if (!match) {
      continue
    }
    const step = match[1].trim()
    if (!(step in PLAYBOOK_STEP_FILES)) {
      continue
    }
    rows.set(step, [...match[2].matchAll(/`([^`]+)`/g)].map((cell) => cell[1]))
  }
  return rows
}

/** Split a page into its `## ` sections, heading included as the key. */
export function sections(source) {
  const bodies = new Map()
  let current = null
  for (const line of source.split('\n')) {
    const heading = /^## (.+)$/.exec(line)
    if (heading) {
      current = `## ${heading[1].trim()}`
      bodies.set(current, [])
      continue
    }
    if (current !== null) {
      bodies.get(current).push(line)
    }
  }
  return new Map([...bodies].map(([name, lines]) => [name, lines.join('\n')]))
}

/** The step whose page this is, or null for a page outside the parcours. */
export function stepOfPage(page) {
  const file = basename(page)
  return Object.keys(PLAYBOOK_STEP_FILES).find((step) => PLAYBOOK_STEP_FILES[step] === file) ?? null
}

/** The numbers of a numbered list, in the order they appear. */
export function numberedItems(body) {
  return body
    .split('\n')
    .map((line) => /^(\d+)\.\s/.exec(line))
    .filter(Boolean)
    .map((match) => Number(match[1]))
}

/**
 * The gate's reading of a page: the same facts `checkPage` judges, projected
 * for the panel. The panel shows them, it never rejudges a page.
 */
export function inspectPage(page, source) {
  const lines = (source.match(/\n/g) ?? []).length
  const bodies = sections(source)
  const step = stepOfPage(page)
  const states = step === null ? null : STATES[step] ?? null
  const declared = /Entrée\s*:\s*([a-z-]+)\s*→\s*Sortie\s*:\s*([a-z-]+)/.exec(source)
  const stateLine = step === null
    ? { ok: true, entry: null, exit: null }
    : {
        ok: declared !== null && (states === null || (declared[1] === states.entry && declared[2] === states.exit)),
        entry: declared?.[1] ?? null,
        exit: declared?.[2] ?? null,
      }
  const path = step === null ? null : WORKFLOW_DOCS[step] ?? null
  return {
    lines,
    maxLines: MAX_LINES,
    sections: SECTIONS.map((name) => ({ name, ok: bodies.has(name) })),
    stateLine,
    document: { path, ok: path === null || source.includes(path) },
  }
}

/** Push every rule a page breaks; an empty list means the page passes. */
export function checkPage(page, source, errors) {
  const inspection = inspectPage(page, source)
  if (inspection.lines > MAX_LINES) {
    errors.push(`${page} : ${inspection.lines} lignes, au-delà de ${MAX_LINES}`)
  }
  for (const section of inspection.sections) {
    if (!section.ok) {
      errors.push(`${page} : section manquante « ${section.name} »`)
    }
  }

  const step = stepOfPage(page)
  if (step === null) {
    // A repository page carries the six sections and the cap, but no
    // interdiction: only the workspace page keeps the fourteen.
    if (page === WORKSPACE_PAGE) {
      const rules = sections(source).get('## Les règles') ?? ''
      const items = numberedItems(rules)
      if (items.length !== INTERDICTS || items.some((item, index) => item !== index + 1)) {
        errors.push(`${page} : la section « Les règles » ne numérote pas les ${INTERDICTS} interdits`)
      }
    }
    return
  }

  const states = STATES[step] ?? null
  if (inspection.stateLine.entry === null) {
    errors.push(`${page} : la ligne « Entrée : <état> → Sortie : <état> » manque`)
  } else if (states && (inspection.stateLine.entry !== states.entry || inspection.stateLine.exit !== states.exit)) {
    errors.push(
      `${page} : « Entrée : ${inspection.stateLine.entry} → Sortie : ${inspection.stateLine.exit} », attendu « Entrée : ${states.entry} → Sortie : ${states.exit} »`,
    )
  }

  if (inspection.document.path !== null && !inspection.document.ok) {
    errors.push(`${page} : la page ne nomme pas ${inspection.document.path}`)
  }
}
