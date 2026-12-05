#!/usr/bin/env node
/**
 * link-config.mjs — set the machine configuration links.
 *
 * The `config/links-home.yml` manifest declares each link: source in this
 * repository, real target, platform. The default mode, `--check`, writes nothing
 * and exits 1 as soon as a link is missing, drifts or a target is taken by a
 * regular file. `--apply` sets the links.
 *
 *   node tools/link-config.mjs [--check | --apply] [--manifest <file>] [--platform <name>] [--home <dir>] [--force]
 *
 * `--platform` is `uname -s` on the machine (`darwin`, `linux`); `--home` is
 * `$HOME` and serves to test the setting in a temporary folder. A regular
 * file is never overwritten without `--force`; a folder never is.
 *
 * Exit codes: 0 everything in place, 1 a link is missing or drifts, 2 usage or
 * manifeste invalide.
 */
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readlink, rm, symlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  LINK_BLOCKED,
  LINK_DRIFT,
  LINK_MISSING,
  LINK_OK,
  PLATFORMS,
  classifyTarget,
  missingSources,
  parseManifest,
  planLinks,
} from '../lib/config-links.js'

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url))
const DEFAULT_MANIFEST = join(REPO_ROOT, 'config/links-home.yml')

const USAGE = `Usage : node tools/link-config.mjs [--check | --apply] [--platform <name>] [--home <dir>] [--force]

  --check            (default) checks without writing, exits 1 on drift
  --apply            sets the links declared by the manifest
  --manifest <file>  manifest to read (default: config/links-home.yml)
  --platform <name>  target platform: ${PLATFORMS.join(', ')} (default: this machine)
  --home <dir>       root folder of the targets (default: $HOME)
  --force            replaces a regular file in place of a target
  -h, --help         shows this help`

function die(message, code = 2) {
  console.error(`erreur  ${message}`)
  if (code === 2) console.error(`\n${USAGE}`)
  process.exit(code)
}

const args = process.argv.slice(2)
let mode = 'check'
let platform = process.platform
let home = process.env.HOME ?? homedir()
let force = false
let manifestPath = DEFAULT_MANIFEST

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--check') mode = 'check'
  else if (arg === '--apply') mode = 'apply'
  else if (arg === '--force') force = true
  else if (arg === '--platform' || arg === '--home' || arg === '--manifest') {
    const value = args[index + 1]
    // An option is not a value: `--home --force` must fail instead of
    // silently adopting "--force" as the home directory.
    if (value === undefined || value.startsWith('-')) die(`${arg} expects a value`)
    if (arg === '--platform') platform = value
    else if (arg === '--home') home = value
    else manifestPath = value
    index += 1
  } else if (arg === '-h' || arg === '--help') {
    console.log(USAGE)
    process.exit(0)
  } else die(`argument inconnu : ${arg}`)
}

if (!home) die('aucun dossier personnel : passer --home')

let manifest
let manifestText
  try {
  manifestText = await readFile(manifestPath, 'utf8')
} catch (error) {
  if (error?.code === 'ENOENT') {
    die(`manifest absent: ${manifestPath} (copy config/links-home.yml from the original machine)`)
  }
  throw error
}
try {
  manifest = parseManifest(manifestText, { file: manifestPath })
} catch (error) {
  die(error.message, 2)
}

const absent = missingSources(manifest, { repoRoot: REPO_ROOT, exists: (path) => existsSync(path) })
if (absent.length > 0) die(`source absent from the repository: ${absent.join(', ')}`)

let links
try {
  links = planLinks(manifest, { platform, home, repoRoot: REPO_ROOT })
} catch (error) {
  die(error.message, 2)
}

const HOME = resolve(home)
const show = (path) => (path === HOME || !path.startsWith(HOME + sep) ? path : `~/${path.slice(HOME.length + 1)}`)

const LABELS = {
  [LINK_OK]: 'ok',
  [LINK_MISSING]: 'absent',
  [LINK_DRIFT]: 'drifting',
  [LINK_BLOCKED]: 'occupied',
}

/** What the system shows in place of a target. */
async function observe(path) {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) return { kind: 'link', linkTarget: await readlink(path) }
    if (info.isDirectory()) return { kind: 'directory', linkTarget: null }
    return { kind: 'file', linkTarget: null }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { kind: 'missing', linkTarget: null }
    throw error
  }
}

/** Replace what occupies the target with the expected link. */
async function applyLink(link) {
  await mkdir(dirname(link.target), { recursive: true })
  await rm(link.target, { force: true })
  await symlink(link.source, link.target)
}

let failures = 0
const report = (state, link, detail = '') => {
  const suffix = detail ? ` (${detail})` : ''
  console.log(`  ${LABELS[state].padEnd(9)} ${show(link.target)} → ${link.declaredSource}${suffix}`)
}

/** Check or set a link, depending on the mode. */
async function reconcile(link) {
  const observed = await observe(link.target)
  const state = classifyTarget({ ...observed, source: link.source })

  if (mode === 'check') {
    if (state !== LINK_OK) failures += 1
    report(state, link, state === LINK_DRIFT && observed.linkTarget ? `points to ${show(observed.linkTarget)}` : '')
    return
  }

  if (state === LINK_OK) {
    report(state, link, 'already in place')
    return
  }

  if (state === LINK_BLOCKED) {
    const what = observed.kind === 'directory' ? 'a folder' : 'a regular file'
    if (observed.kind === 'directory' || !force) {
      failures += 1
      const why = observed.kind === 'directory' ? 'never replaced' : 'refuses to overwrite without --force'
      console.log(`  ${LABELS[LINK_BLOCKED].padEnd(9)} ${show(link.target)} — ${what} in place of a link, ${why}`)
      return
    }
    await applyLink(link)
    report(LINK_OK, link, 'regular file replaced (--force)')
    return
  }

  if (state === LINK_MISSING) {
    await applyLink(link)
    report(LINK_OK, link, 'link set')
    return
  }

  // LINK_DRIFT: an existing symlink pointing elsewhere, replaced by the link.
  await applyLink(link)
  report(LINK_OK, link, 'link repointed')
}

for (const link of links) {
  try {
    await reconcile(link)
  } catch (error) {
    // A sandbox refusal (EPERM), a read-only home, a broken parent path: the
    // line is reported like any other out-of-place link, never a raw crash.
    failures += 1
    console.log(`  erreur    ${show(link.target)} — ${error.message}`)
  }
}

if (failures > 0) {
  console.error(`\n${failures} link(s) out of state on ${links.length} — ${mode === 'check' ? 'rerun --apply' : 'see above'}`)
  process.exit(1)
}

console.log(`\n${links.length} link(s) in place on platform ${platform}`)
