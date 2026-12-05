import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { removeWorktree } from '../lib/repositories.js'

/**
 * MIS-179: removing a worktree deletes its folder and keeps its branch. These
 * tests run git for real: the behaviour under test is what git does with the
 * folder, which a fake would only repeat.
 */

const exec = promisify(execFile)
const git = async (cwd, ...args) => (await exec('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout

let available = true
try {
  await exec('git', ['--version'])
} catch {
  available = false
}

const gitTest = (name, fn) => test(name, async (t) => {
  if (!available) return t.skip('git missing from this machine')
  await fn(t)
})

/** A repository with one commit, in a folder bearing its name. */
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

/** A test's root: the main `repo` checkout and its `repo-feat` worktree. */
async function pair(t, { dirty = null, ignore = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'missions-remove-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const main = await repository(t, root, 'repo')
  // The main checkout's ignore rules apply to its worktrees: they are set
  // before `repo-feat` exists, otherwise it starts on a commit that lacks them
  // and its folder looks dirty.
  if (ignore) {
    await writeFile(join(main, '.gitignore'), 'node_modules/\n')
    await git(main, 'add', '.gitignore')
    await git(main, 'commit', '-q', '-m', 'ignore node_modules')
  }
  const worktree = join(root, 'repo-feat')
  await git(main, 'worktree', 'add', '-q', '-b', 'feat/x', worktree)
  if (dirty === 'worktree') await writeFile(join(worktree, 'README.md'), 'dirty\n')
  if (dirty === 'main') await writeFile(join(main, 'README.md'), 'dirty\n')
  return { root, main, worktree }
}

/** Does a local branch still exist, by name? */
const hasBranch = async (cwd, name) => (await git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'))
  .split('\n')
  .map((line) => line.trim())
  .includes(name)

/** The number of worktrees registered in a repository. */
const worktrees = async (cwd) => (await git(cwd, 'worktree', 'list', '--porcelain')).trim().split('\n\n').length

gitTest('a clean worktree leaves, its branch stays, and the main checkout is left alone', async (t) => {
  // Given a clean repository and its clean worktree
  const { root, main, worktree } = await pair(t)

  // When the removal succeeds
  const result = await removeWorktree(root, 'repo-feat')

  // Then the folder is gone, the branch and the main checkout remain
  assert.deepEqual(result, { name: 'repo-feat', removed: true })
  assert.equal(existsSync(worktree), false, 'the worktree folder is gone')
  assert.equal(await hasBranch(main, 'feat/x'), true, 'the local branch stays')
  assert.equal(await worktrees(main), 1, 'git knows only the main checkout now')
})

gitTest('a dirty worktree refuses and names its files, folder and branch intact', async (t) => {
  // Given an uncommitted change in the worktree
  const { root, main, worktree } = await pair(t, { dirty: 'worktree' })

  // When the removal is requested
  const error = await removeWorktree(root, 'repo-feat').then(() => null, (cause) => cause)

  // Then the refusal names the file and touches nothing
  assert.equal(error?.status, 409)
  assert.equal(error?.side, 'worktree')
  assert.deepEqual(error?.files, ['README.md'])
  assert.match(error?.message, /^the worktree repo-feat has uncommitted changes \(one file: README\.md\)/)
  assert.equal(existsSync(worktree), true, 'the folder is still there')
  assert.equal(await hasBranch(main, 'feat/x'), true, 'the branch is still there')
})

gitTest('ignored files ask for consent, then leave with the folder', async (t) => {
  // Given a clean worktree that holds an ignored folder
  const { root, main, worktree } = await pair(t, { ignore: true })
  await mkdir(join(worktree, 'node_modules'))
  await writeFile(join(worktree, 'node_modules', 'junk.js'), 'x\n')

  // When the removal is requested without consent
  const refusal = await removeWorktree(root, 'repo-feat').then(() => null, (cause) => cause)

  // Then the refusal names the ignored entry and leaves the folder
  assert.equal(refusal?.status, 409)
  assert.equal(refusal?.side, 'worktree')
  assert.equal(refusal?.ignored, true)
  assert.deepEqual(refusal?.files, ['node_modules'])
  assert.match(refusal?.message, /^the worktree repo-feat holds 1 ignored entry \(node_modules\)/)
  assert.equal(existsSync(worktree), true)

  // When the client consents
  const result = await removeWorktree(root, 'repo-feat', { acceptIgnored: true })

  // Then the folder leaves with its ignored files, and the branch stays
  assert.deepEqual(result, { name: 'repo-feat', removed: true })
  assert.equal(existsSync(worktree), false)
  assert.equal(await hasBranch(main, 'feat/x'), true)
})

gitTest('a clone has no folder to remove: the request is refused with 400', async (t) => {
  // Given the main checkout, which is a clone
  const { root } = await pair(t)

  // When its removal is requested
  const error = await removeWorktree(root, 'repo').then(() => null, (cause) => cause)

  // Then the refusal says there is no worktree folder
  assert.equal(error?.status, 400)
  assert.match(error?.message, /repo is not a worktree/)
})

gitTest('an unknown name is a 404, an invalid name a 400', async (t) => {
  // Given a root with a single repository
  const { root } = await pair(t)

  // When the name designates no folder, or escapes the root
  const unknown = await removeWorktree(root, 'ghost').then(() => null, (cause) => cause)
  const invalid = await removeWorktree(root, '../etc').then(() => null, (cause) => cause)

  // Then each receives the refusal of its kind
  assert.equal(unknown?.status, 404)
  assert.match(unknown?.message, /no git repository named ghost/)
  assert.equal(invalid?.status, 400)
  assert.match(invalid?.message, /invalid repository name/)
})
