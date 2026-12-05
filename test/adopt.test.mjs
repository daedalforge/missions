import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { adoptWorktree, listRepositories } from '../lib/repositories.js'

/**
 * The switch against a real git: a clone, a linked worktree, and the gesture.
 *
 * The other tests of `repositories.test.mjs` answer through a table, which
 * fixes the command order without depending on the machine. Here it is the opposite:
 * only git can say whether the folder disappears and where the branch lands — a
 * `switch` that nobody simulates. Without git, the tests announce themselves skipped
 * rather than red.
 */
const exec = promisify(execFile)
const git = async (cwd, ...args) =>
  (await exec('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout

let disponible = true
try {
  await exec('git', ['--version'])
} catch {
  disponible = false
}

/** A real test: announced skipped when git is not there. */
const gitTest = (name, fn) => test(name, async (t) => {
  if (!disponible) return t.skip('git absent from the machine')
  await fn(t)
})

/** A fresh repository, a commit on `branch`, and its folder. */
async function repository(t, root, name, branch = 'main') {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await git(dir, 'init', '-q', '-b', branch)
  await git(dir, 'config', 'user.email', 'test@example.com')
  await git(dir, 'config', 'user.name', 'test')
  await writeFile(join(dir, 'README.md'), 'one\n')
  await git(dir, 'add', '.')
  await git(dir, 'commit', '-q', '-m', 'one')
  return dir
}

/** The disposable root and the linked worktree, on a branch of its own. */
async function duo(t, { sale = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'missions-adopt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const mainCheckout = await repository(t, root, 'repo')
  const worktree = join(root, 'repo-feat')
  await git(mainCheckout, 'worktree', 'add', '-q', '-b', 'feat/x', worktree)
  if (sale) await writeFile(join(sale === 'main' ? mainCheckout : worktree, 'README.md'), 'dirty\n')
  return { root, mainCheckout, worktree }
}

const branchName = async (cwd) => (await git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).trim()
const tete = async (cwd) => (await git(cwd, 'rev-parse', 'HEAD')).trim()
const worktrees = async (cwd) => (await git(cwd, 'worktree', 'list', '--porcelain')).trim().split('\n\n').length

gitTest('the worktree branch moves into the main one, and the folder disappears', async (t) => {
  const { root, mainCheckout, worktree } = await duo(t)
  await writeFile(join(worktree, 'x.txt'), 'x\n')
  await git(worktree, 'add', '.')
  await git(worktree, 'commit', '-q', '-m', 'x')
  const commit = await tete(worktree)

  const result = await adoptWorktree(root, 'repo-feat')

  assert.equal(await branchName(mainCheckout), 'feat/x', 'the main one holds the branch')
  assert.equal(await tete(mainCheckout), commit, 'and the worktree commit')
  assert.equal(existsSync(worktree), false, 'the worktree folder is gone')
  assert.equal(await worktrees(mainCheckout), 1, 'git lists only one worktree left')
  assert.deepEqual(result, {
    ok: true,
    source: 'repo-feat',
    branch: 'feat/x',
    main: { name: 'repo', path: mainCheckout },
    removed: true,
    reason: null,
  })
})

gitTest('a dirty main: refusal, nothing moves, the file is named', async (t) => {
  const { root, mainCheckout, worktree } = await duo(t, { sale: 'main' })

  const error = await adoptWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.side, 'main')
  assert.deepEqual(error.files, ['README.md'])
  assert.equal(error.message, 'repo has uncommitted changes (one file: README.md) — commit or stash them first')
  assert.equal(await branchName(mainCheckout), 'main', 'the main one did not move')
  assert.equal(await branchName(worktree), 'feat/x', 'the worktree did not move')
  assert.equal(existsSync(worktree), true)
})

gitTest('a dirty worktree: refusal, even with a clean main', async (t) => {
  const { root, mainCheckout, worktree } = await duo(t, { sale: 'worktree' })

  const error = await adoptWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.side, 'worktree')
  assert.match(error.message, /^the worktree repo-feat has uncommitted changes \(one file: README\.md\)/)
  assert.equal(await branchName(mainCheckout), 'main')
  assert.equal(await branchName(worktree), 'feat/x')
})

gitTest('a switch that git refuses puts the worktree back on its branch', async (t) => {
  const { root, mainCheckout, worktree } = await duo(t)
  await writeFile(join(worktree, 'x.txt'), 'x\n')
  await git(worktree, 'add', '.')
  await git(worktree, 'commit', '-q', '-m', 'x')
  // An index lock makes the main `switch` fail, trees clean.
  await writeFile(join(mainCheckout, '.git', 'index.lock'), '')

  const error = await adoptWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.match(error.message, /^git refused to switch repo to feat\/x: /)
  assert.match(error.message, /— repo-feat was put back on feat\/x$/)
  assert.equal(await branchName(worktree), 'feat/x', 'the worktree is back on its branch')
  assert.equal(await branchName(mainCheckout), 'main', 'the main one did not take the branch')
  assert.equal(existsSync(worktree), true)
})

gitTest('a main outside the root is refused, without writing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'missions-adopt-'))
  const elsewhere = await mkdtemp(join(tmpdir(), 'missions-elsewhere-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.after(() => rm(elsewhere, { recursive: true, force: true }))
  const mainCheckout = await repository(t, elsewhere, 'repo')
  const worktree = join(root, 'repo-feat')
  await git(mainCheckout, 'worktree', 'add', '-q', '-b', 'feat/x', worktree)

  const error = await adoptWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.match(error.message, /lives outside the workspace root/)
  assert.equal(await branchName(mainCheckout), 'main')
  assert.equal(await branchName(worktree), 'feat/x')
})

gitTest('the scan after counts only one repository, on the taken branch', async (t) => {
  const { root } = await duo(t)
  const beforeRead = await listRepositories(root)
  await adoptWorktree(root, 'repo-feat')
  const afterRead = await listRepositories(root)

  assert.equal(beforeRead.repositories.length, 2)
  assert.equal(afterRead.repositories.length, 1, 'the worktree is no longer a row')
  assert.equal(afterRead.repositories[0].kind, 'clone')
  assert.equal(afterRead.repositories[0].branch, 'feat/x', 'the main one carries the taken branch')
})

gitTest('ignored files stop the switch: the folder would take them away', async (t) => {
  const { root, mainCheckout, worktree } = await duo(t)
  // A worktree "clean" in git's sense can hide node_modules, .env, dist:
  // `worktree remove` deletes them without a word, and nobody finds them again.
  await writeFile(join(worktree, '.gitignore'), 'node_modules/\n')
  await git(worktree, 'add', '.gitignore')
  await git(worktree, 'commit', '-q', '-m', 'ignore node_modules')
  await mkdir(join(worktree, 'node_modules'), { recursive: true })
  await writeFile(join(worktree, 'node_modules', 'junk.js'), 'x\n')
  assert.equal((await git(worktree, 'status', '--porcelain')).trim(), '', 'git says it is clean')

  const error = await adoptWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.ignored, true)
  assert.equal(error.side, 'worktree')
  assert.deepEqual(error.files, ['node_modules'])
  assert.match(error.message, /^the worktree repo-feat holds 1 ignored entry \(node_modules\)/)
  assert.equal(await branchName(mainCheckout), 'main', 'the main one did not move')
  assert.equal(await branchName(worktree), 'feat/x')
  assert.equal(existsSync(join(worktree, 'node_modules', 'junk.js')), true, 'the file is intact')

  const consenti = await adoptWorktree(root, 'repo-feat', { acceptIgnored: true })

  assert.equal(consenti.removed, true)
  assert.equal(await branchName(mainCheckout), 'feat/x')
  assert.equal(existsSync(worktree), false, 'consent given, the folder leaves with its ignored files')
})
