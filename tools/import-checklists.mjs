#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BRANCHES_DIR } from '../lib/branches.js'
import { CHECKLIST_FILE } from '../lib/checklist.js'

/**
 * Migration: take the checklists of the old system into the mission folders of
 * the panel.
 *
 * The old plugin read `<old>/<KEY>/checklist-manuelle.md`; the panel
 * reads `missions/<KEY>/checklist.md`. The content is copied as is — it is a
 * history, not a rewrite — and the folder receives a `mission.yml` reduced
 * to its key when it has none: without it, the panel cannot resolve the
 * folder, so it cannot show the checklist.
 *
 * Idempotent: an existing `checklist.md` is never overwritten, only an
 * interrupted folder is completed. The tool serves once per workspace,
 * but it is versioned so the migration can be replayed and checked.
 *
 *   node tools/import-checklists.mjs <old-folder> [--to <missions-dir>] [key…]
 *
 * Without a key, it takes every folder of the old system that carries a
 * checklist.
 */

/** File name in the old system. */
export const OLD_CHECKLIST_FILE = 'checklist-manuelle.md'

/** Minimal declaration: the key alone, without invented branch or base. */
function declarationFor(key) {
  return [
    `# Mission declaration ${key}`,
    '# Local file of the Missions panel, never versioned.',
    '',
    `key: ${key}`,
    '',
  ].join('\n')
}

/**
 * A key is a folder name, not a path: `..` or `/` would write outside the
 * `missions/` et sortirait de la migration.
 */
function assertKey(key) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(key)) || String(key).includes('..')) {
    throw new Error(`invalid key: ${key}`)
  }
}

const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  )

async function discover(source) {
  const entries = await readdir(source, { withFileTypes: true })
  const folders = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (await exists(join(source, entry.name, OLD_CHECKLIST_FILE))) folders.push(entry.name)
  }
  return folders.sort()
}

/**
 * Copy the checklists from `from` to `to`.
 *
 * Return a report per folder — `imported`, `kept` (already present) or `absent` —
 * so the migration leaves a readable trace in the journal and the PR.
 */
export async function importChecklists({ from, to = BRANCHES_DIR, keys = null, log = () => {} }) {
  const source = toRoot(from)
  const root = toRoot(to)
  const folders = keys?.length ? [...keys] : await discover(source)
  const report = []

  for (const folder of folders) {
    assertKey(folder)
    const file = join(source, folder, OLD_CHECKLIST_FILE)
    if (!(await exists(file))) {
      report.push({ key: folder, status: 'absent' })
      log(`${folder}: no ${OLD_CHECKLIST_FILE} in the old system`)
      continue
    }

    const text = await readFile(file, 'utf8')
    const target = join(root, folder)
    await mkdir(target, { recursive: true })

    const declaration = join(target, 'mission.yml')
    const declared = !(await exists(declaration))
    if (declared) await writeFile(declaration, declarationFor(folder))

    const checklist = join(target, CHECKLIST_FILE)
    const copied = !(await exists(checklist))
    if (copied) await writeFile(checklist, text)

    const digest = createHash('sha256').update(text).digest('hex')
    report.push({ key: folder, status: copied ? 'imported' : 'kept', declared, length: text.length, digest })
    log(
      `${folder}: ${text.length} chars. · sha256 ${digest.slice(0, 12)} · ${copied ? 'imported' : 'already present, left as is'}${declared ? ' · mission.yml created' : ''}`,
    )
  }

  return report
}

function toRoot(dir) {
  return dir instanceof URL ? fileURLToPath(dir) : String(dir)
}

/** CLI : `node tools/import-checklists.mjs <ancien-dossier>…`. */
async function main(argv) {
  const args = argv.slice(2)
  const from = args.shift()
  if (!from) {
    console.error('usage: node tools/import-checklists.mjs <old-folder> [--to <missions-dir>] [key…]')
    process.exit(1)
  }
  let to = BRANCHES_DIR
  const keys = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--to') {
      if (!args[index + 1]) {
        console.error('usage: node tools/import-checklists.mjs <old-folder> [--to <missions-dir>] [key…]')
        process.exit(1)
      }
      to = args[index + 1]
      index += 1
      continue
    }
    keys.push(args[index])
  }

  const report = await importChecklists({ from, to, keys, log: (line) => console.log(line) })
  const imported = report.filter((line) => line.status === 'imported').length
  const kept = report.filter((line) => line.status === 'kept').length
  const absent = report.filter((line) => line.status === 'absent').length
  console.log(`\n${imported} imported, ${kept} already present, ${absent} absent — ${report.length} folder(s) examined`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv)
}
