import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { execGit, listRepositories, pushWorktree } from '../lib/repositories.js'

/**
 * Push against a real git: a bare repository, its clone and a branch's
 * worktree. The tests in `repositories.test.mjs` fix the argument and the
 * order through a table; here, only the bare repository's ref can tell whether
 * the commit arrived, whether the upstream was set and whether a refusal
 * leaves everything in place.
 */
const exec = promisify(execFile)
const git = async (cwd, ...args) =>
  (await exec('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout

let available = true
try {
  await exec('git', ['--version'])
} catch {
  available = false
}

/** A real test: announced as skipped when git is not there. */
const gitTest = (name, fn) => test(name, async (t) => {
  if (!available) return t.skip('git missing from this machine')
  await fn(t)
})

/**
 * The ground: a bare repository outside the root, its clone inside the root,
 * and a linked worktree on its own branch. The scan sees only the last two.
 */
async function trio(t) {
  const root = await mkdtemp(join(tmpdir(), 'missions-push-'))
  const elsewhere = await mkdtemp(join(tmpdir(), 'missions-push-remote-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.after(() => rm(elsewhere, { recursive: true, force: true }))
  const remote = join(elsewhere, 'origin.git')
  await git(elsewhere, 'init', '-q', '--bare', remote)
  const clone = join(root, 'repo')
  await git(root, 'clone', '-q', remote, clone)
  await git(clone, 'config', 'user.email', 'test@example.com')
  await git(clone, 'config', 'user.name', 'test')
  await writeFile(join(clone, 'README.md'), 'one\n')
  await git(clone, 'add', '.')
  await git(clone, 'commit', '-q', '-m', 'one')
  await git(clone, 'branch', '-M', 'main')
  await git(clone, 'push', '-q', '-u', 'origin', 'main')
  const worktree = join(root, 'repo-feat')
  await git(clone, 'worktree', 'add', '-q', '-b', 'gh-20-hover', worktree)
  return { root, remote, clone, worktree }
}

/** One more commit in a tree, named after its file. */
async function commitIn(dir, name) {
  await writeFile(join(dir, `${name}.txt`), `${name}\n`)
  await git(dir, 'add', '.')
  await git(dir, 'commit', '-q', '-m', name)
}

const head = async (cwd, ref = 'HEAD') => (await git(cwd, 'rev-parse', ref)).trim()

/** A runner that records the arguments received, then really lets git speak. */
function tracing(calls) {
  return async (file, args, options) => {
    calls.push(args.slice(args.indexOf('-C') + 2))
    return execGit(file, args, options)
  }
}

gitTest('a never-pushed worktree goes to origin and sets its upstream', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'hover')
  const local = await head(worktree)

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.ok, true)
  assert.equal(result.pushed, true)
  assert.equal(result.name, 'repo-feat')
  assert.equal(result.branch, 'gh-20-hover')
  assert.equal(result.upstream, 'origin/gh-20-hover', 'the first push sets the upstream')
  assert.equal(await head(remote, 'gh-20-hover'), local, 'the remote ref receives the commit')
  assert.equal((await git(worktree, 'rev-parse', '--abbrev-ref', '@{upstream}')).trim(), 'origin/gh-20-hover')

  // The re-read scan no longer says "never pushed" and no longer counts any lead.
  const after = await listRepositories(root)
  const row = after.repositories.find((entry) => entry.name === 'repo-feat')
  assert.equal(row.upstream, 'origin/gh-20-hover')
  assert.equal(row.ahead, 0)
})

gitTest('a branch ahead of its upstream goes under lease and keeps its upstream', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'one')
  await pushWorktree(root, 'repo-feat')
  await commitIn(worktree, 'two')
  await commitIn(worktree, 'three')

  const calls = []
  const result = await pushWorktree(root, 'repo-feat', { run: tracing(calls) })

  assert.equal(result.pushed, true)
  assert.equal(result.forced, true, 'a branch with an upstream goes under lease')
  assert.equal(result.ahead, 0, 'the re-read state no longer counts any lead')
  assert.equal(result.upstream, 'origin/gh-20-hover', 'the upstream does not change')
  assert.deepEqual(calls.filter((args) => args[0] === 'push'), [
    ['push', '--force-with-lease', 'origin', 'gh-20-hover:refs/heads/gh-20-hover'],
  ], 'the upstream names the remote and the remote ref, and the push holds a lease')
  assert.equal(await head(remote, 'gh-20-hover'), await head(worktree), 'both commits arrived')
})

gitTest('nothing to push starts no push', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'one')
  await pushWorktree(root, 'repo-feat')
  const remoteTip = await head(remote, 'gh-20-hover')

  const calls = []
  const result = await pushWorktree(root, 'repo-feat', { run: tracing(calls) })

  assert.equal(result.pushed, false)
  assert.equal(result.upToDate, true, 'the route answers without git')
  assert.equal(result.upstream, 'origin/gh-20-hover')
  assert.equal(calls.some((args) => args[0] === 'push'), false, 'no push process')
  assert.equal(await head(remote, 'gh-20-hover'), remoteTip, 'the remote ref does not move')
})

gitTest('a divergence on the first push is refused, nothing moved', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'hover')
  const local = await head(worktree)
  // Another history already occupies the branch on origin: the same branch,
  // two histories. This is the non-fast-forward a terminal would refuse; there
  // is no upstream, hence no lease: it is the first push that is refused.
  const elsewhere = await mkdtemp(join(tmpdir(), 'missions-push-elsewhere-'))
  t.after(() => rm(elsewhere, { recursive: true, force: true }))
  const other = join(elsewhere, 'other')
  await git(elsewhere, 'clone', '-q', remote, 'other')
  await git(other, 'config', 'user.email', 'test@example.com')
  await git(other, 'config', 'user.name', 'test')
  await writeFile(join(other, 'other.txt'), 'other\n')
  await git(other, 'add', '.')
  await git(other, 'commit', '-q', '-m', 'other')
  await git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/gh-20-hover')
  const remoteTip = await head(remote, 'gh-20-hover')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  // The message is git's last line, with no prefix added: on a divergence,
  // git ends with its `hint:` reminder — that is its word, not ours, and the
  // module does not rewrite it.
  assert.match(error.message, /fast-forward|failed to push some refs|hint:/i)
  assert.equal(await head(remote, 'gh-20-hover'), remoteTip, 'the remote ref did not move')
  assert.equal(await head(worktree), local, 'the local branch did not move')
  const upstream = await git(worktree, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')
    .then((value) => value.trim(), () => null)
  assert.equal(upstream, null, 'the refused upstream was not set')
})

gitTest('a stale lease is refused: the other side pushed, nothing moved', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'one')
  await pushWorktree(root, 'repo-feat')

  // Another clone pushes on the same branch, and the workstation does not
  // fetch: the local tracking ref does not know it — exactly what the lease sees.
  const elsewhere = await mkdtemp(join(tmpdir(), 'missions-push-foreign-'))
  t.after(() => rm(elsewhere, { recursive: true, force: true }))
  const other = join(elsewhere, 'other')
  await git(elsewhere, 'clone', '-q', remote, 'other')
  await git(other, 'config', 'user.email', 'test@example.com')
  await git(other, 'config', 'user.name', 'test')
  await git(other, 'switch', '-q', '-c', 'gh-20-hover', 'origin/gh-20-hover')
  await commitIn(other, 'foreign')
  await git(other, 'push', '-q', 'origin', 'gh-20-hover')
  const remoteTip = await head(remote, 'gh-20-hover')

  await commitIn(worktree, 'local')
  const localTip = await head(worktree)
  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.match(error.message, /failed to push some refs/i)
  assert.equal(await head(remote, 'gh-20-hover'), remoteTip, 'the other side\'s commit is intact')
  assert.equal(await head(worktree), localTip, 'the local branch did not move')
})

gitTest('an upstream without a tracking ref does not guess the lease', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'one')
  await pushWorktree(root, 'repo-feat')
  // The tracking ref disappears, the remote ref stays: git cannot lease.
  await git(worktree, 'update-ref', '-d', 'refs/remotes/origin/gh-20-hover')
  await commitIn(worktree, 'two')
  const remoteTip = await head(remote, 'gh-20-hover')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.match(error.message, /failed to push some refs/i)
  assert.equal(await head(remote, 'gh-20-hover'), remoteTip, 'without a verifiable lease, nothing is overwritten')
})

gitTest('under push.default = matching, only the branch upstream is sent', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'one')
  await pushWorktree(root, 'repo-feat')
  // A setting that, on a bare `git push`, would put every branch of the copy
  // into the push — main included.
  await git(worktree, 'config', 'push.default', 'matching')
  await commitIn(worktree, 'two')
  const remoteMain = await head(remote, 'main')

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.pushed, true)
  assert.equal(await head(remote, 'main'), remoteMain, 'main does not leave with the branch')
  assert.equal(await head(remote, 'gh-20-hover'), await head(worktree), 'the explicit refspec sent the branch alone')
})

gitTest('a folded branch rewrites its upstream under lease', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'one')
  await commitIn(worktree, 'two')
  await pushWorktree(root, 'repo-feat')
  // The fold: the branch restarts from main in a single commit, like the
  // squash prompt. Its remote ref no longer contains it.
  await git(worktree, 'reset', '-q', '--soft', 'main')
  await git(worktree, 'commit', '-q', '-m', 'gh-20: a single commit')
  const local = await head(worktree)

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.pushed, true)
  assert.equal(result.forced, true)
  assert.equal(await head(remote, 'gh-20-hover'), local, 'the lease rewrote the remote ref')
  assert.equal(result.ahead, 0)
})

gitTest('a worktree on main is never pushed', async (t) => {
  const { root, remote, clone } = await trio(t)
  // The clone lets go of main so a worktree can take it.
  await git(clone, 'switch', '-q', '--detach')
  await git(clone, 'worktree', 'add', '-q', join(root, 'repo-main'), 'main')
  const remoteTip = await head(remote, 'main')

  const error = await pushWorktree(root, 'repo-main').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the worktree repo-main is on main: the panel never pushes main')
  assert.equal(await head(remote, 'main'), remoteTip, 'main did not move')
})

gitTest('an up-to-date branch tracking main is never pushed', async (t) => {
  const { root, remote, worktree } = await trio(t)
  // The branch is at the tip of main: `+0 -0`, nothing to send. The guard must
  // fall before the "up to date" answer, otherwise the banner would say "up to
  // date with origin/main" instead of the refusal.
  await git(worktree, 'branch', '--set-upstream-to=origin/main', 'gh-20-hover')
  const status = await git(worktree, 'status', '--porcelain=v2', '--branch')
  assert.match(status, /# branch\.ab \+0 -0/, 'the case under test is indeed the early return')
  const remoteTip = await head(remote, 'main')
  const before = await head(worktree)

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(
    error.message,
    'the branch of repo-feat (gh-20-hover) tracks origin/main, which is main: the panel never pushes main',
  )
  assert.equal(await head(remote, 'main'), remoteTip, 'main did not move')
  assert.equal(await head(worktree), before, 'the local branch did not move')
  assert.equal(
    await git(remote, 'rev-parse', '--verify', '--quiet', 'gh-20-hover').then(() => 'there', () => 'absent'),
    'absent',
    'no remote ref was created',
  )
})

gitTest('a local upstream is never pushed', async (t) => {
  const { root, worktree, clone } = await trio(t)
  // `branch.<b>.remote = .`: the push would write a branch of the same repository.
  await git(worktree, 'branch', '--set-upstream-to=main', 'gh-20-hover')
  const before = await head(worktree)
  const cloneMain = await head(clone, 'main')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the upstream of repo-feat (main) is local: a push needs a remote')
  assert.equal(await head(worktree), before, 'the local branch did not move')
  assert.equal(await head(clone, 'main'), cloneMain, 'no local branch was rewritten')
})

gitTest('a pruned upstream is not "up to date": the push recreates the ref', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'one')
  await pushWorktree(root, 'repo-feat')
  // The remote ref disappears, and its local pruning leaves no divergence.
  await git(remote, 'update-ref', '-d', 'refs/heads/gh-20-hover')
  await git(worktree, 'remote', 'prune', 'origin')
  const local = await head(worktree)

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.pushed, true, 'without a readable divergence, the early return does not lie')
  assert.equal(result.forced, true)
  assert.equal(await head(remote, 'gh-20-hover'), local, 'the remote ref is recreated')
})

gitTest('a detached worktree pushes nothing', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitIn(worktree, 'hover')
  await git(worktree, 'checkout', '-q', '--detach')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the worktree repo-feat is detached: there is no branch to push')
  assert.equal(await git(remote, 'branch', '--list', 'gh-20-hover').then((value) => value.trim(), () => ''), '', 'nothing was created remotely')
})
