import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  GIT_TIMEOUT_MS,
  SCAN_CONCURRENCY,
  adoptWorktree,
  countRepositories,
  isValidBranchName,
  isValidRepositoryName,
  listRepositories,
  parseBranches,
  parseLog,
  parseStatus,
  parseWorktreeList,
  pushWorktree,
  readHistory,
  readRepository,
  readRepositoryNames,
} from '../lib/repositories.js'

/**
 * The scan of the working folder, without ever starting git.
 *
 * Each test passes its own runner: it sees exactly the commands the module
 * wanted to start, and answers as git would have. A test that touched a real
 * repository would be a test that depends on the machine.
 */

/** A disposable root folder, with the requested entries. */
async function root(t, entries) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-repos-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.kind === 'file') {
      await writeFile(path, '')
      continue
    }
    await mkdir(path, { recursive: true })
    if (entry.git === 'dir') await mkdir(join(path, '.git'), { recursive: true })
    if (entry.git === 'file') await writeFile(join(path, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n')
  }
  return dir
}

/**
 * A runner that answers from a table. The key is `<repository name> <command>`:
 * the test writes what git would have answered, line by line.
 */
function fakeGit(answers = {}, { delay = 0 } = {}) {
  const calls = []
  let active = 0
  let peak = 0
  const run = async (file, args, options) => {
    assert.equal(file, 'git', 'the runner only starts git')
    assert.ok(Array.isArray(args), 'the arguments are a list, never a shell line')
    const at = args.indexOf('-C')
    assert.ok(at >= 0, 'every command carries its -C')
    const dir = args[at + 1]
    const name = dir.split('/').pop()
    const command = args.slice(at + 2).join(' ')
    calls.push({ name, command, dir, options })

    active += 1
    peak = Math.max(peak, active)
    try {
      if (delay > 0) await new Promise((done) => setTimeout(done, delay))
      // An answer can be a queue: a test that makes git fail *after* it wrote
      // needs two different answers for the same command.
      const queue = answers[`${name} ${command}`]
      const answer = Array.isArray(queue) ? queue.shift() : queue
      if (answer === undefined) throw Object.assign(new Error(`unexpected command: ${name} ${command}`), { stderr: '' })
      if (answer instanceof Error) throw Object.assign(answer, { stderr: answer.stderr ?? answer.message })
      return { stdout: answer, stderr: '' }
    } finally {
      active -= 1
    }
  }
  return { run, calls, peak: () => peak }
}

const STATUS_CLEAN = [
  '# branch.oid 1a2b3c4d',
  '# branch.head main',
  '# branch.upstream origin/main',
  '# branch.ab +0 -0',
].join('\n')

const STATUS_BUSY = [
  '# branch.oid 1a2b3c4d',
  '# branch.head feat/mis-116',
  '# branch.upstream origin/feat/mis-116',
  '# branch.ab +2 -1',
  '1 .M N... 100644 100644 100644 aaa bbb src/index.js',
  '1 .M N... 100644 100644 100644 ccc ddd src/client.template.js',
].join('\n')

const log = (...lines) => lines.join('\n')
const commit = (hash, at, subject) => `${hash}\x1f${at}\x1f${subject}`

test('the scan keeps only direct children that carry a .git', async (t) => {
  // A folder without `.git` is not a repository, nor is a sealed child, and a
  // nested repository is its owner's folder, not a repository of the root: the
  // scan never goes down.
  const dir = await root(t, [
    { name: 'alpha', git: 'dir' },
    { name: 'beta', git: 'file' },
    { name: 'plain' },
    { name: '.cache', git: 'dir' },
    { name: 'notes.txt', kind: 'file' },
  ])
  await mkdir(join(dir, 'alpha', 'nested', '.git'), { recursive: true })

  assert.deepEqual(await readRepositoryNames(dir), [
    { name: 'alpha', kind: 'clone' },
    { name: 'beta', kind: 'worktree' },
  ], 'a clone and a worktree, in name order')

  const { run, calls } = fakeGit({
    'alpha status --porcelain=v2 --branch': STATUS_CLEAN,
    'alpha log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('a1b2c3d', 1794468058, 'MIS-114: the list'),
    'beta status --porcelain=v2 --branch': STATUS_BUSY,
    'beta log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('d4e5f6a', 1794000000, 'gh-20: the hover'),
    'beta worktree list --porcelain': [
      `worktree ${join(dir, 'alpha')}`,
      'HEAD 1a2b3c4d',
      'branch refs/heads/main',
      '',
      `worktree ${join(dir, 'beta')}`,
      'HEAD d4e5f6a',
      'branch refs/heads/gh-20-hover',
      '',
    ].join('\n'),
  })
  const scan = await listRepositories(dir, { run })

  assert.equal(scan.count, 2)
  assert.equal(scan.root, dir)
  assert.equal(scan.errors.length, 0)
  assert.ok(Number.isFinite(scan.durationMs) && scan.durationMs >= 0)
  // Two calls per repository — the status, then the last commit — and one
  // more for a worktree, which reads the main checkout it comes from.
  assert.equal(calls.length, 5)
  assert.ok(calls.every((call) => call.options?.timeout === GIT_TIMEOUT_MS))

  const beta = scan.repositories.find((row) => row.name === 'beta')
  assert.equal(beta.kind, 'worktree')
  assert.equal(beta.branch, 'feat/mis-116')
  assert.equal(beta.upstream, 'origin/feat/mis-116')
  assert.equal(beta.ahead, 2)
  assert.equal(beta.behind, 1)
  assert.equal(beta.dirty, 2)
  assert.equal(beta.error, null)
  assert.deepEqual(beta.main, { name: 'alpha', path: join(dir, 'alpha') }, 'the main checkout is a neighbour of the root')

  // Most recent first: that is the order the widget announces.
  assert.deepEqual(scan.repositories.map((row) => row.name), ['alpha', 'beta'])
})

test('a worktree names its main checkout, or says it cannot', async (t) => {
  const dir = await root(t, [
    { name: 'alpha', git: 'dir' },
    { name: 'beta', git: 'file' },
    { name: 'gamma', git: 'file' },
    { name: 'delta', git: 'file' },
  ])
  const { run } = fakeGit({
    'alpha status --porcelain=v2 --branch': STATUS_CLEAN,
    'alpha log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('a1b2c3d', 1000, 'alpha'),
    'beta status --porcelain=v2 --branch': STATUS_CLEAN,
    'beta log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('b1b2c3d', 900, 'beta'),
    'gamma status --porcelain=v2 --branch': STATUS_CLEAN,
    'gamma log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('c1b2c3d', 800, 'gamma'),
    'delta status --porcelain=v2 --branch': STATUS_CLEAN,
    'delta log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('d1b2c3d', 700, 'delta'),
    // The main checkout is another child of the root.
    'beta worktree list --porcelain': `worktree ${join(dir, 'alpha')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
    // The main checkout lives outside the scanned root: a path, no row.
    'gamma worktree list --porcelain': 'worktree /Users/me/elsewhere/missions\nHEAD 2a2b3c4d\nbranch refs/heads/main\n',
    // git refuses to list: the main checkout is unknown, not guessed.
    'delta worktree list --porcelain': Object.assign(new Error('refused'), { stderr: 'fatal: not a git repository\n' }),
  })
  const scan = await listRepositories(dir, { run })
  const byName = (name) => scan.repositories.find((row) => row.name === name)

  assert.equal(byName('alpha').main, null, 'a clone is its own main checkout')
  assert.deepEqual(byName('beta').main, { name: 'alpha', path: join(dir, 'alpha') })
  assert.deepEqual(byName('gamma').main, { name: null, path: '/Users/me/elsewhere/missions' }, 'outside the root: no name to open')
  assert.deepEqual(byName('delta').main, { name: null, path: null }, 'a refusal leaves the path null, not the row')
})

test('a main checkout inside the root but outside the scan gets no name', async (t) => {
  // A bare repository (`main.git`, no `.git` subfolder) can be a worktree's
  // main checkout without being a row of the scan: the path stays, the name
  // does not — otherwise the client would offer a switch to a missing row.
  const dir = await root(t, [
    { name: 'main.git' },
    { name: 'linked', git: 'file' },
  ])
  const { run } = fakeGit({
    'linked status --porcelain=v2 --branch': STATUS_CLEAN,
    'linked log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('a1b2c3d', 1000, 'linked'),
    'linked worktree list --porcelain': `worktree ${join(dir, 'main.git')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
  })
  const scan = await listRepositories(dir, { run })

  assert.deepEqual(scan.repositories.map((row) => row.name), ['linked'], 'the bare main checkout is not a row')
  assert.deepEqual(scan.repositories[0].main, { name: null, path: join(dir, 'main.git') }, 'the path stays, the name does not')
})

test('the badge count keeps clones, not worktrees', async (t) => {
  // The badge announces repositories: a worktree is the checkout of a
  // repository declared elsewhere, and a folder without `.git` is nothing. The
  // function does not even receive a runner — it cannot start git.
  const dir = await root(t, [
    { name: 'alpha', git: 'dir' },
    { name: 'zeta', git: 'dir' },
    { name: 'beta', git: 'file' },
    { name: 'plain' },
    { name: '.cache', git: 'dir' },
    { name: 'notes.txt', kind: 'file' },
  ])
  assert.equal(await countRepositories(dir), 2)

  const empty = await root(t, [])
  assert.equal(await countRepositories(empty), 0)

  // An unreadable root rejects: the route turns it into a named 500.
  await assert.rejects(countRepositories(join(dir, 'absent')), /ENOENT/)
})

test('the row carries exactly the fields named by the sheet', async (t) => {
  // The sheet promises `name`, `path`, `branch`, `dirty`, `lastCommit`
  // (`sha`, `subject`, `date`): a silent rename would break the client without
  // any other test moving. This test holds the route's contract.
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }])
  const { run } = fakeGit({
    'alpha status --porcelain=v2 --branch': STATUS_CLEAN,
    'alpha log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('a1b2c3d', 1794468058, 'MIS-114: the list'),
  })
  const [row] = (await listRepositories(dir, { run })).repositories

  assert.deepEqual(Object.keys(row).sort(), [
    'ahead', 'behind', 'branch', 'conflict', 'detached', 'dirty', 'error', 'head', 'kind', 'lastCommit', 'main', 'name', 'path', 'tracking', 'upstream',
  ])
  assert.equal(row.main, null, 'a clone is its own main checkout')
  assert.deepEqual(Object.keys(row.lastCommit).sort(), ['date', 'sha', 'subject'])
  assert.equal(row.lastCommit.sha, 'a1b2c3d')
  assert.equal(row.lastCommit.date, 1794468058 * 1000, 'the date is the commit instant, in milliseconds')
  assert.equal(row.lastCommit.subject, 'MIS-114: the list')
})

test('a repository git refuses is a row, not a failed scan', async (t) => {
  const dir = await root(t, [
    { name: 'alpha', git: 'dir' },
    { name: 'beta', git: 'dir' },
  ])
  const { run } = fakeGit({
    'alpha status --porcelain=v2 --branch': Object.assign(new Error('refused'), { stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }),
    'beta status --porcelain=v2 --branch': STATUS_CLEAN,
    'beta log -1 --no-decorate --format=%h%x1f%ct%x1f%s': commit('a1b2c3d', 1794468058, 'MIS-114: the list'),
  })
  const scan = await listRepositories(dir, { run })

  assert.equal(scan.count, 2, 'both repositories stay listed')
  assert.deepEqual(scan.errors.map((row) => row.name), ['alpha'])
  assert.equal(scan.errors[0].message, 'not a git repository (or any of the parent directories): .git')
  const alpha = scan.repositories.find((row) => row.name === 'alpha')
  assert.equal(alpha.error, 'not a git repository (or any of the parent directories): .git')
  assert.equal(alpha.lastCommit, null)

  // At the end of the list: a row without a commit has no date to announce.
  assert.deepEqual(scan.repositories.map((row) => row.name), ['beta', 'alpha'])
})

test('a repository without a commit is not an error', async (t) => {
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }])
  const { run } = fakeGit({
    'alpha status --porcelain=v2 --branch': '# branch.oid (initial)\n# branch.head main\n',
    'alpha log -1 --no-decorate --format=%h%x1f%ct%x1f%s': Object.assign(new Error('no commits'), { stderr: 'fatal: your current branch \'main\' does not have any commits yet\n' }),
  })
  const scan = await listRepositories(dir, { run })

  assert.equal(scan.count, 1)
  assert.equal(scan.errors.length, 0, 'no commit is not an unreadable repository')
  assert.equal(scan.repositories[0].lastCommit, null)
  assert.equal(scan.repositories[0].branch, 'main')
})

test('the scan holds a process cap, and respects it', async (t) => {
  const entries = Array.from({ length: 12 }, (_, index) => ({ name: `repo${index}`, git: 'dir' }))
  const dir = await root(t, entries)
  const answers = {}
  for (const entry of entries) {
    answers[`${entry.name} status --porcelain=v2 --branch`] = STATUS_CLEAN
    answers[`${entry.name} log -1 --no-decorate --format=%h%x1f%ct%x1f%s`] = commit('a1b2c3d', 1000, 'subject')
  }
  const { run, calls, peak } = fakeGit(answers, { delay: 2 })
  const scan = await listRepositories(dir, { run })

  assert.equal(scan.count, 12)
  assert.equal(calls.length, 24)
  assert.ok(peak() <= SCAN_CONCURRENCY, `at most ${SCAN_CONCURRENCY} git at once, saw ${peak()}`)
  assert.ok(peak() > 1, 'the scan does start several git processes in parallel')
})

test('names pass as arguments, never into a shell', async (t) => {
  // A folder name can contain a space or a substitution: it stays a single
  // argument after `-C`, and nothing is interpreted.
  const tricky = 'repo $(touch pwned) `whoami`'
  const dir = await root(t, [{ name: tricky, git: 'dir' }])
  const { run, calls } = fakeGit({
    [`${tricky} status --porcelain=v2 --branch`]: STATUS_CLEAN,
    [`${tricky} log -1 --no-decorate --format=%h%x1f%ct%x1f%s`]: commit('a1b2c3d', 1000, 'subject'),
  })
  await listRepositories(dir, { run })

  assert.ok(calls.length > 0)
  for (const call of calls) {
    assert.equal(call.dir, join(dir, tricky), 'the name arrives whole, in a single argument')
  }
})

test('a repository name received from the client is checked first', async () => {
  const refused = ['', '.', '..', '.git', ' a', 'a ', 'a/b', 'a\\b', 'a\0b', null, 42, 'a\u0000']
  for (const name of refused) {
    assert.equal(isValidRepositoryName(name), false, `rejected: ${JSON.stringify(name)}`)
  }
  assert.equal(isValidRepositoryName('missions'), true)
  assert.equal(isValidRepositoryName('so.dash-sdk'), true)

  const dir = await mkdtemp(join(tmpdir(), 'missions-repos-'))
  try {
    for (const name of refused) {
      await assert.rejects(readRepository(dir, name, { run: async () => assert.fail('git must not be started') }), (error) => {
        assert.equal(error.status, 400)
        assert.match(error.message, /invalid repository name/)
        return true
      })
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("a repository's detail: remote, upstream, ahead/behind, no commits key", async (t) => {
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }])
  const { run, calls } = fakeGit({
    'alpha status --porcelain=v2 --branch': STATUS_BUSY,
    'alpha remote get-url origin': 'https://github.com/daedalforge/missions.git\n',
  })
  const detail = await readRepository(dir, 'alpha', { run })

  assert.equal(detail.name, 'alpha')
  assert.equal(detail.path, join(dir, 'alpha'))
  assert.equal(detail.kind, 'clone')
  assert.equal(detail.branch, 'feat/mis-116')
  assert.equal(detail.upstream, 'origin/feat/mis-116')
  assert.equal(detail.ahead, 2)
  assert.equal(detail.behind, 1)
  assert.equal(detail.dirty, 2)
  assert.equal(detail.remote, 'https://github.com/daedalforge/missions.git')
  assert.equal('commits' in detail, false, 'the commit list left the detail for History')
  assert.equal('tracking' in detail, false, 'the detail does not promise the push internal field')
  assert.deepEqual(calls.map((call) => call.command).sort(), [
    'remote get-url origin',
    'status --porcelain=v2 --branch',
  ])
})

test('an unknown repository is a 404, a git that refuses a 502', async (t) => {
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }, { name: 'plain' }])

  await assert.rejects(readRepository(dir, 'plain', { run: async () => assert.fail('git must not be started') }), (error) => {
    assert.equal(error.status, 404)
    assert.match(error.message, /no git repository named plain/)
    return true
  })

  const { run } = fakeGit({
    'alpha status --porcelain=v2 --branch': Object.assign(new Error('refused'), { stderr: 'fatal: unable to read config\n' }),
  })
  await assert.rejects(readRepository(dir, 'alpha', { run }), (error) => {
    assert.equal(error.status, 502)
    assert.equal(error.message, 'unable to read config')
    return true
  })
})

test('a repository without remote or commit stays readable', async (t) => {
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }])
  const { run } = fakeGit({
    'alpha status --porcelain=v2 --branch': '# branch.head main\n',
    'alpha remote get-url origin': Object.assign(new Error('no remote'), { stderr: "error: No such remote 'origin'\n" }),
  })
  const detail = await readRepository(dir, 'alpha', { run })

  assert.equal(detail.remote, null, 'no remote is a state, not a failure')
  assert.equal('commits' in detail, false)
})

test('a detached HEAD is read by its commit, and the status parses its headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'missions-repos-'))
  try {
    await mkdir(join(dir, 'alpha', '.git'), { recursive: true })
    const { run, calls } = fakeGit({
      'alpha status --porcelain=v2 --branch': '# branch.oid 1a2b3c4d\n# branch.head (detached)\n',
      'alpha rev-parse --short HEAD': '1a2b3c4\n',
      'alpha remote get-url origin': '\n',
      'alpha log -n 10 --no-decorate --format=%h%x1f%ct%x1f%s': commit('1a2b3c4', 100, 'detached'),
    })
    const detail = await readRepository(dir, 'alpha', { run })

    assert.equal(detail.detached, true)
    assert.equal(detail.branch, null)
    assert.equal(detail.head, '1a2b3c4')
    assert.equal(detail.remote, null)
    assert.ok(calls.some((call) => call.command === 'rev-parse --short HEAD'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the status and the log re-read without losing a line', () => {
  assert.deepEqual(parseStatus(''), { branch: null, detached: false, upstream: null, tracking: false, ahead: 0, behind: 0, dirty: 0, conflict: false })
  assert.deepEqual(parseStatus(STATUS_BUSY), {
    branch: 'feat/mis-116', detached: false, upstream: 'origin/feat/mis-116', tracking: true, ahead: 2, behind: 1, dirty: 2, conflict: false,
  })
  assert.deepEqual(parseStatus('# branch.head (detached)\n# branch.ab +0 -0\n'), {
    branch: null, detached: true, upstream: null, tracking: true, ahead: 0, behind: 0, dirty: 0, conflict: false,
  })

  // An unmerged entry (`u UU …`) is the conflict the drawer names.
  const conflicted = parseStatus('# branch.head feat/x\nu UU N... 100644 100644 100644 aaa bbb src/app.js\n? notes.txt\n')
  assert.equal(conflicted.conflict, true)
  assert.equal(conflicted.dirty, 2, 'the conflict remains a dirty file')

  // A subject can contain the separator: only the hash and the date are fixed.
  const parsed = parseLog(log(commit('abc1234', 1794468058, 'subject\u001fwith a separator'), commit('def5678', 0, 'unreadable date')))
  assert.deepEqual(parsed, [
    { sha: 'abc1234', date: 1794468058 * 1000, subject: 'subject\u001fwith a separator' },
    { sha: 'def5678', date: null, subject: 'unreadable date' },
  ])
  assert.deepEqual(parseLog(''), [])
})

test('a branch is checked before reaching git', () => {
  for (const good of ['main', 'feat/mis-125', 'release/1.2', 'a_b.c-d']) {
    assert.equal(isValidBranchName(good), true, good)
  }
  for (const bad of ['', ' main', 'main ', '-x', '--all', 'a..b', 'a@{1}', 'a b', 'a//b', 'a/', 'HEAD', '@', 'a\\b', null, 12]) {
    assert.equal(isValidBranchName(bad), false, String(bad))
  }
})

test('worktree list is read in lines, with the worktree here', () => {
  const text = [
    'worktree /Users/me/projects/alpha',
    'HEAD 1a2b3c4d',
    'branch refs/heads/main',
    '',
    'worktree /Users/me/projects/beta',
    'HEAD 5e6f7a8b',
    'detached',
    '',
  ].join('\n')
  assert.deepEqual(parseWorktreeList(text, { current: '/Users/me/projects/alpha' }), [
    { path: '/Users/me/projects/alpha', branch: 'main', head: '1a2b3c4d', current: true },
    { path: '/Users/me/projects/beta', branch: null, head: '5e6f7a8b', current: false },
  ])
})

test('a history page tells its branch, total and continuation', async (t) => {
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }])
  const { run, calls } = fakeGit({
    'alpha for-each-ref --format=%(refname:short) refs/heads': 'main\nfeat/a\n',
    'alpha rev-list --count refs/heads/main': '3094\n',
    'alpha log --format=%h%x1f%ct%x1f%s -n 50 --skip=0 refs/heads/main': log(
      commit('a1b2c3d', 1794468058, 'MIS-116: add the tab'),
      commit('5de99bc', 1794467058, 'MIS-114: stack the labels'),
    ),
    'alpha rev-list --count refs/heads/feat/a': '51\n',
    'alpha log --format=%h%x1f%ct%x1f%s -n 50 --skip=50 refs/heads/feat/a': commit('d00d1e0', 1794460000, 'end'),
  })

  const page = await readHistory(dir, 'alpha', { run })
  assert.equal(page.branch, 'main', 'with no branch requested, main is read')
  assert.deepEqual(page.branches, ['main', 'feat/a'], 'the selector has its choices in the answer')
  assert.equal(page.total, 3094)
  assert.equal(page.hasMore, true, 'page 1 of 3,094 commits has more')
  assert.deepEqual(page.commits.map((row) => row.sha), ['a1b2c3d', '5de99bc'])
  assert.equal(page.commits[0].date, 1794468058000)

  const second = await readHistory(dir, 'alpha', { run, branch: 'feat/a', skip: 50 })
  assert.equal(second.branch, 'feat/a')
  assert.equal(second.hasMore, false, 'page 2 of 51 commits is the last')
  assert.deepEqual(second.commits.map((row) => row.sha), ['d00d1e0'])
  assert.equal(calls.filter((call) => /--skip=50/.test(call.command)).length, 1)
  assert.ok(calls.some((call) => /refs\/heads\/feat\/a/.test(call.command)), 'the branch is passed as a ref, not a bare name')
})

test('without main, the history opens on the current branch', async (t) => {
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }])
  const { run } = fakeGit({
    'alpha for-each-ref --format=%(refname:short) refs/heads': 'dev\nfeat/x\n',
    'alpha rev-parse --abbrev-ref HEAD': 'dev\n',
    'alpha rev-list --count refs/heads/dev': '2\n',
    'alpha log --format=%h%x1f%ct%x1f%s -n 50 --skip=0 refs/heads/dev': log(
      commit('a1b2c3d', 1794468058, 'one'),
      commit('5de99bc', 1794467058, 'two'),
    ),
  })

  const page = await readHistory(dir, 'alpha', { run })
  assert.equal(page.branch, 'dev', 'main is missing: the current branch takes its place')
  assert.deepEqual(page.branches, ['dev', 'feat/x'])
  assert.equal(page.total, 2)
  assert.equal(page.hasMore, false)
})

test('a refused or unknown branch is a request error', async (t) => {
  const dir = await root(t, [{ name: 'alpha', git: 'dir' }])
  const { run, calls } = fakeGit({
    'alpha for-each-ref --format=%(refname:short) refs/heads': 'main\n',
  })

  await assert.rejects(readHistory(dir, 'alpha', { run, branch: '--all' }), (error) => {
    assert.equal(error.status, 400)
    assert.match(error.message, /invalid branch name/)
    return true
  })
  await assert.rejects(readHistory(dir, 'alpha', { run, branch: 'feature/zzz' }), (error) => {
    assert.equal(error.status, 400)
    assert.match(error.message, /unknown branch/)
    return true
  })
  await assert.rejects(readHistory(dir, 'alpha', { run, skip: -3 }), (error) => {
    assert.equal(error.status, 400)
    return true
  })

  assert.equal(calls.some((call) => /--all/.test(call.command)), false, 'the refused name never reaches git')
  assert.equal(calls.some((call) => /feature\/zzz/.test(call.command)), false)
})

/**
 * The adoption: the only gesture that writes. Each test mounts two disposable
 * folders — a clone and its worktree — and answers git from a table, to see
 * not only the answer but the exact order of the commands.
 */
async function pair(t) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-adopt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'repo', '.git'), { recursive: true })
  await mkdir(join(dir, 'repo-feat'), { recursive: true })
  await writeFile(join(dir, 'repo-feat', '.git'), `gitdir: ${join(dir, 'repo', '.git', 'worktrees', 'repo-feat')}\n`)
  return dir
}

const branchState = (name) => `# branch.oid 1a2b3c4d\n# branch.head ${name}\n`
const mainWorktree = (dir) => `worktree ${join(dir, 'repo')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`

test('the adoption detaches, puts the branch in the main checkout, then removes the folder', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': branchState('feat/x'),
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat status --porcelain --ignored=matching': '',
    'repo-feat switch --detach': '',
    'repo switch feat/x': '',
    [`repo worktree remove ${join(dir, 'repo-feat')}`]: '',
  })

  const result = await adoptWorktree(dir, 'repo-feat', { run })

  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'repo-feat worktree list --porcelain',
    'repo-feat status --porcelain=v2 --branch',
    'repo status --porcelain=v2 --branch',
    'repo-feat status --porcelain --ignored=matching',
    'repo-feat switch --detach',
    'repo switch feat/x',
    `repo worktree remove ${join(dir, 'repo-feat')}`,
  ], 'the order is the safety: detach, switch, remove')
  assert.deepEqual(result, {
    ok: true,
    source: 'repo-feat',
    branch: 'feat/x',
    main: { name: 'repo', path: join(dir, 'repo') },
    removed: true,
    reason: null,
  })
})

test('a dirty main checkout refuses the adoption before writing anything', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': branchState('feat/x'),
    'repo status --porcelain=v2 --branch': `${branchState('main')}1 .M N... 100644 100644 100644 aaa bbb yarn.lock\n`,
    'repo status --porcelain': ' M yarn.lock\n',
  })

  const error = await adoptWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.side, 'main')
  assert.deepEqual(error.files, ['yarn.lock'])
  assert.equal(error.message, 'repo has uncommitted changes (one file: yarn.lock) — commit or stash them first')
  assert.equal(calls.some((call) => / switch /.test(` ${call.command} `)), false, 'no switch, no removal')
  assert.equal(calls.some((call) => call.command.startsWith('worktree remove')), false)
})

test('a dirty worktree refuses too, even with a clean main checkout', async (t) => {
  const dir = await pair(t)
  const { run } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': `${branchState('feat/x')}1 .M N... 100644 100644 100644 aaa bbb src/a.js\n1 .M N... 100644 100644 100644 ccc ddd src/b.js\n`,
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat status --porcelain': ' M src/a.js\n M src/b.js\n',
  })

  const error = await adoptWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.side, 'worktree')
  assert.deepEqual(error.files, ['src/a.js', 'src/b.js'])
  assert.match(error.message, /^the worktree repo-feat has uncommitted changes \(2 files: src\/a\.js, src\/b\.js\)/)
})

test('a detached worktree has no branch to bring back', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': '# branch.oid 1a2b3c4d\n# branch.head (detached)\n',
    'repo status --porcelain=v2 --branch': branchState('main'),
  })

  const error = await adoptWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the worktree repo-feat is detached: it has no branch to bring back')
  assert.equal(calls.some((call) => call.command.includes('switch')), false, 'no command is started')
})

test('a switch git refuses puts the worktree back on its branch', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    // The detach happened, so git moves HEAD before refusing: the same read
    // command answers three times, in the order of reality.
    'repo-feat status --porcelain=v2 --branch': [branchState('feat/x'), '# branch.head (detached)\n', branchState('feat/x')],
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat status --porcelain --ignored=matching': '',
    'repo-feat switch --detach': '',
    'repo switch feat/x': Object.assign(new Error('refused'), { stderr: 'fatal: Unable to create index.lock\n' }),
    'repo-feat switch feat/x': '',
  })

  const error = await adoptWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.match(error.message, /^git refused to switch repo to feat\/x: Unable to create index\.lock/)
  assert.match(error.message, /— repo-feat was put back on feat\/x$/)
  const order = calls.map((call) => `${call.name} ${call.command}`)
  assert.ok(
    order.indexOf('repo-feat switch feat/x') > order.indexOf('repo switch feat/x'),
    'the rollback comes after the refusal, not before',
  )
  assert.equal(calls.some((call) => call.command.startsWith('worktree remove')), false)
})

test('a worktree git keeps is a partial removal, not a failure', async (t) => {
  const dir = await pair(t)
  const { run } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': branchState('feat/x'),
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat switch --detach': '',
    'repo switch feat/x': '',
    [`repo worktree remove ${join(dir, 'repo-feat')}`]: Object.assign(new Error('refused'), { stderr: 'fatal: cannot remove: locked\n' }),
  })

  const result = await adoptWorktree(dir, 'repo-feat', { run })

  assert.equal(result.removed, false)
  assert.match(result.reason, /locked/)
  assert.equal(result.branch, 'feat/x', 'the branch did move: only the removal failed')
})

test('outside the root, a clone, a main checkout already on the branch: refusal before writing', async (t) => {
  const dir = await pair(t)
  const refusal = async (answers, name = 'repo-feat') =>
    adoptWorktree(dir, name, { run: fakeGit(answers).run }).then(() => null, (refusal) => refusal)

  const elsewhere = await refusal({ 'repo-feat worktree list --porcelain': 'worktree /Users/me/elsewhere/repo\nHEAD 1a2b3c4d\nbranch refs/heads/main\n' })
  assert.equal(elsewhere.status, 409)
  assert.match(elsewhere.message, /lives outside the workspace root/)

  const clone = await refusal({}, 'repo')
  assert.equal(clone.status, 400)
  assert.match(clone.message, /is not a worktree/)

  const same = await refusal({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': branchState('feat/x'),
    'repo status --porcelain=v2 --branch': branchState('feat/x'),
  })
  assert.equal(same.status, 409)
  assert.match(same.message, /^repo already holds feat\/x$/)
})

test('ignored files are named before being deleted', async (t) => {
  // `git worktree remove` takes them without a word: node_modules is
  // regenerable, .env is not. Nothing moves until they are named.
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': branchState('feat/x'),
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat status --porcelain --ignored=matching': '!! node_modules/\n!! .env\n!! .cache/\n!! dist/\n!! build/\n',
  })

  const error = await adoptWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.ignored, true)
  assert.equal(error.side, 'worktree')
  assert.deepEqual(error.files, ['node_modules', '.env', '.cache', 'dist'], 'four names, not a stream')
  assert.equal(
    error.message,
    'the worktree repo-feat holds 5 ignored entries (node_modules, .env, .cache, dist, …) that git deletes with the folder — send acceptIgnored to remove them with it',
  )
  assert.equal(calls.some((call) => call.command.startsWith('switch')), false, 'nothing moved')
})

test('a second answer accepts the ignored files, and the folder leaves with them', async (t) => {
  const dir = await pair(t)
  // No answer for `--ignored=matching`: the test would prove one call too many.
  const { run } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': branchState('feat/x'),
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat switch --detach': '',
    'repo switch feat/x': '',
    [`repo worktree remove ${join(dir, 'repo-feat')}`]: '',
  })

  const result = await adoptWorktree(dir, 'repo-feat', { run, acceptIgnored: true })

  assert.equal(result.ok, true)
  assert.equal(result.removed, true)
})

test('a hook that fails after detaching does not block the recovery', async (t) => {
  // A post-checkout hook exits 1 *after* git moved HEAD: the code cannot
  // trust the exit code, it re-reads the tree.
  const dir = await pair(t)
  const { run } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': [branchState('feat/x'), '# branch.head (detached)\n'],
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat status --porcelain --ignored=matching': '',
    'repo-feat switch --detach': Object.assign(new Error('hook'), { stderr: 'fatal: hook refused\n' }),
    'repo switch feat/x': '',
    [`repo worktree remove ${join(dir, 'repo-feat')}`]: '',
  })

  const result = await adoptWorktree(dir, 'repo-feat', { run })

  assert.equal(result.ok, true)
  assert.equal(result.branch, 'feat/x')
})

test('a hook that fails after the main checkout switch does not fail the recovery', async (t) => {
  const dir = await pair(t)
  const { run } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': branchState('feat/x'),
    'repo status --porcelain=v2 --branch': [branchState('main'), branchState('feat/x')],
    'repo-feat status --porcelain --ignored=matching': '',
    'repo-feat switch --detach': '',
    'repo switch feat/x': Object.assign(new Error('hook'), { stderr: 'fatal: hook refused\n' }),
    [`repo worktree remove ${join(dir, 'repo-feat')}`]: '',
  })

  const result = await adoptWorktree(dir, 'repo-feat', { run })

  assert.equal(result.ok, true)
  assert.equal(result.removed, true, 'the branch is in the main checkout: the removal follows')
})

test('when the rollback is impossible, the message says where the trees are', async (t) => {
  const dir = await pair(t)
  const { run } = fakeGit({
    'repo-feat worktree list --porcelain': mainWorktree(dir),
    'repo-feat status --porcelain=v2 --branch': [
      branchState('feat/x'),
      '# branch.head (detached)\n',
      '# branch.head (detached)\n',
    ],
    'repo status --porcelain=v2 --branch': branchState('main'),
    'repo-feat status --porcelain --ignored=matching': '',
    'repo-feat switch --detach': '',
    'repo switch feat/x': Object.assign(new Error('refused'), { stderr: 'fatal: index.lock\n' }),
    'repo-feat switch feat/x': Object.assign(new Error('refused'), { stderr: 'fatal: index.lock\n' }),
  })

  const error = await adoptWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.match(error.message, /— repo-feat is still detached and feat\/x is checked out nowhere: fix the cause, then run git -C /)
})

test('a main checkout reached by a symlink outside the root is refused', async (t) => {
  // The scan lists only direct children; a child that is a link to the outside
  // would remain a row. The real follow-up must not touch it.
  const dir = await mkdtemp(join(tmpdir(), 'missions-adopt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const outside = join(dir, 'elsewhere')
  const root = join(dir, 'root')
  await mkdir(join(outside, 'repo', '.git'), { recursive: true })
  await mkdir(root, { recursive: true })
  await symlink(join(outside, 'repo'), join(root, 'repo'))
  await mkdir(join(root, 'wt'), { recursive: true })
  await writeFile(join(root, 'wt', '.git'), `gitdir: ${join(outside, 'repo', '.git', 'worktrees', 'wt')}\n`)
  // git names the main checkout by the path it was given: the symlink under
  // the root, whose real target is elsewhere.
  const { run, calls } = fakeGit({
    'wt worktree list --porcelain': `worktree ${join(root, 'repo')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
  })

  const error = await adoptWorktree(root, 'wt', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.match(error.message, /^the main worktree of wt lives outside the workspace root/)
  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'wt worktree list --porcelain',
  ], 'the refusal falls before any state read, and before any write')
})

/**
 * Push: a worktree's branch leaves for its upstream. Each test answers git
 * from a table, to judge the exact argument and the order of the reads; real
 * git has its own file (`test/push.test.mjs`), where it is the remote ref that
 * answers.
 */
const state = (head, { upstream = null, ahead = 0, behind = 0 } = {}) =>
  [
    '# branch.oid 1a2b3c4d',
    `# branch.head ${head}`,
    ...(upstream ? [`# branch.upstream ${upstream}`, `# branch.ab +${ahead} -${behind}`] : []),
  ].join('\n')

test('a first push sets the upstream on origin', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': [
      state('gh-20-hover'),
      state('gh-20-hover', { upstream: 'origin/gh-20-hover' }),
    ],
    'repo-feat remote get-url origin': 'git@github.com:daedalforge/missions.git\n',
    'repo-feat push --set-upstream origin gh-20-hover': '',
  })

  const result = await pushWorktree(dir, 'repo-feat', { run })

  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'repo-feat status --porcelain=v2 --branch',
    'repo-feat remote get-url origin',
    'repo-feat push --set-upstream origin gh-20-hover',
    'repo-feat status --porcelain=v2 --branch',
  ], 'origin is read before the push, the state re-read after')
  assert.deepEqual(result, {
    ok: true,
    pushed: true,
    forced: false,
    name: 'repo-feat',
    branch: 'gh-20-hover',
    upstream: 'origin/gh-20-hover',
    ahead: 0,
    behind: 0,
  }, 'the second scan no longer says "never pushed"')
  // A write crossing the network never asks a terminal that does not exist for
  // a password, and keeps the write timeout.
  const pushCall = calls.find((call) => call.command.startsWith('push'))
  assert.equal(pushCall.options.env.GIT_TERMINAL_PROMPT, '0')
  assert.ok(pushCall.options.timeout > GIT_TIMEOUT_MS)
})

test('a branch ahead of its upstream goes under lease, to the upstream it names', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': [
      state('gh-20-hover', { upstream: 'origin/gh-20-hover', ahead: 2 }),
      state('gh-20-hover', { upstream: 'origin/gh-20-hover' }),
    ],
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/gh-20-hover\n',
    'repo-feat push --force-with-lease origin gh-20-hover:refs/heads/gh-20-hover': '',
  })

  const result = await pushWorktree(dir, 'repo-feat', { run })

  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'repo-feat status --porcelain=v2 --branch',
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover',
    'repo-feat push --force-with-lease origin gh-20-hover:refs/heads/gh-20-hover',
    'repo-feat status --porcelain=v2 --branch',
  ], 'the remote and the remote ref come from the upstream, named only once')
  assert.equal(result.pushed, true)
  assert.equal(result.forced, true, 'a branch with an upstream goes under lease')
  assert.equal(result.upstream, 'origin/gh-20-hover', 'the upstream does not change')
  assert.equal(result.ahead, 0, 'the re-read state no longer counts any commit ahead')
})

test('an up-to-date branch starts no push', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'origin/gh-20-hover' }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/gh-20-hover\n',
  })

  const result = await pushWorktree(dir, 'repo-feat', { run })

  assert.deepEqual(result, {
    ok: true,
    pushed: false,
    upToDate: true,
    name: 'repo-feat',
    branch: 'gh-20-hover',
    upstream: 'origin/gh-20-hover',
    behind: 0,
  })
  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'repo-feat status --porcelain=v2 --branch',
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover',
  ], 'no push process: the route answers without any git write')
})

test('a branch that is only behind does not push, and says so', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'origin/gh-20-hover', behind: 2 }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/gh-20-hover\n',
  })

  const result = await pushWorktree(dir, 'repo-feat', { run })

  assert.deepEqual(result, {
    ok: true,
    pushed: false,
    upToDate: false,
    name: 'repo-feat',
    branch: 'gh-20-hover',
    upstream: 'origin/gh-20-hover',
    behind: 2,
  }, 'rewriting the upstream backwards would delete commits: that is not a push')
  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'repo-feat status --porcelain=v2 --branch',
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover',
  ], 'the lag is read without starting a push')
})

test('main is never pushed', async (t) => {
  const dir = await pair(t)

  // On main: the refusal falls at the state read, before any other command.
  const onMain = fakeGit({ 'repo-feat status --porcelain=v2 --branch': state('main') })
  const mainRefusal = await pushWorktree(dir, 'repo-feat', { run: onMain.run }).then(() => null, (refusal) => refusal)

  assert.equal(mainRefusal.status, 409)
  assert.equal(mainRefusal.message, 'the worktree repo-feat is on main: the panel never pushes main')
  assert.deepEqual(onMain.calls.map((call) => call.command), ['status --porcelain=v2 --branch'], 'no write')

  // A work branch whose upstream is main: the refusal falls before the push.
  const upstreamMain = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'origin/main', ahead: 2 }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/main\n',
  })
  const upstreamRefusal = await pushWorktree(dir, 'repo-feat', { run: upstreamMain.run }).then(() => null, (refusal) => refusal)

  assert.equal(upstreamRefusal.status, 409)
  assert.equal(
    upstreamRefusal.message,
    'the branch of repo-feat (gh-20-hover) tracks origin/main, which is main: the panel never pushes main',
  )
  assert.equal(upstreamMain.calls.some((call) => call.command.startsWith('push')), false, 'no push to main')

  // Nothing to send, but the upstream targets main: the guard falls before the
  // "up to date" answer, otherwise the banner would say "up to date with origin/main".
  const upstreamMainUpToDate = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'origin/main' }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/main\n',
  })
  const upToDateRefusal = await pushWorktree(dir, 'repo-feat', { run: upstreamMainUpToDate.run }).then(() => null, (refusal) => refusal)

  assert.equal(upToDateRefusal.status, 409)
  assert.match(upToDateRefusal.message, /tracks origin\/main, which is main/)
  assert.equal(upstreamMainUpToDate.calls.some((call) => call.command.startsWith('push')), false)

  // A local upstream (`.` in the branch configuration) is not a remote: the
  // push would write a branch of the same repository.
  const localUpstream = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'main', ahead: 1 }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': '.\0refs/heads/main\n',
  })
  const localRefusal = await pushWorktree(dir, 'repo-feat', { run: localUpstream.run }).then(() => null, (refusal) => refusal)

  assert.equal(localRefusal.status, 409)
  assert.equal(localRefusal.message, 'the upstream of repo-feat (main) is local: a push needs a remote')
  assert.equal(localUpstream.calls.some((call) => call.command.startsWith('push')), false)
})

test('the push follows the upstream it names, never an assumed origin', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': [
      state('gh-20-hover', { upstream: 'fork/other', ahead: 1 }),
      state('gh-20-hover', { upstream: 'fork/other' }),
    ],
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'fork\0refs/heads/other\n',
    'repo-feat push --force-with-lease fork gh-20-hover:refs/heads/other': '',
  })

  await pushWorktree(dir, 'repo-feat', { run })

  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'repo-feat status --porcelain=v2 --branch',
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover',
    'repo-feat push --force-with-lease fork gh-20-hover:refs/heads/other',
    'repo-feat status --porcelain=v2 --branch',
  ], 'the remote and the remote ref are the upstream\'s, not the branch name')
})

test('an upstream without a tracking ref is not "up to date": the push leaves', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    // git names the upstream without measuring divergence: no `branch.ab` line.
    'repo-feat status --porcelain=v2 --branch': '# branch.oid 1a2b3c4d\n# branch.head gh-20-hover\n# branch.upstream origin/gh-20-hover\n',
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/gh-20-hover\n',
    'repo-feat push --force-with-lease origin gh-20-hover:refs/heads/gh-20-hover': '',
  })

  const result = await pushWorktree(dir, 'repo-feat', { run })

  assert.equal(result.pushed, true, 'without a readable divergence, it is git\'s lease that answers')
  assert.ok(calls.some((call) => call.command.startsWith('push')))
})

test('an upstream that no longer names a ref is refused before the push', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'origin/gh-20-hover', ahead: 1 }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': '',
  })

  const refusal = await pushWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(refusal.status, 409)
  assert.equal(refusal.message, 'the upstream of repo-feat (origin/gh-20-hover) is gone')
  assert.equal(calls.some((call) => call.command.startsWith('push')), false, 'nothing to lease, nothing to write')
})

test('an unreadable upstream is a 502, without a push', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'origin/gh-20-hover', ahead: 1 }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': Object.assign(new Error('broken'), {
      stderr: 'fatal: not a git repository\n',
    }),
  })

  const error = await pushWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502, 'a read git cannot make is a failure, not a 409 refusal')
  assert.equal(error.message, 'git cannot read the upstream of repo-feat')
  assert.equal(calls.some((call) => call.command.startsWith('push')), false, 'no write')
})

test('a clone, a detached worktree, an unknown name: refusal before any write', async (t) => {
  const dir = await pair(t)
  const refusal = async (answers, name = 'repo-feat') =>
    pushWorktree(dir, name, { run: fakeGit(answers).run }).then(() => null, (refusal) => refusal)

  const clone = await refusal({}, 'repo')
  assert.equal(clone.status, 400)
  assert.equal(clone.message, 'repo is not a worktree: it has no branch to push')

  const absent = await refusal({}, 'ghost')
  assert.equal(absent.status, 404)
  assert.match(absent.message, /no git repository named ghost/)

  const traverse = await refusal({}, '../etc')
  assert.equal(traverse.status, 400)

  const detached = fakeGit({ 'repo-feat status --porcelain=v2 --branch': '# branch.head (detached)\n' })
  const detachedRefusal = await pushWorktree(dir, 'repo-feat', { run: detached.run }).then(() => null, (refusal) => refusal)
  assert.equal(detachedRefusal.status, 409)
  assert.equal(detachedRefusal.message, 'the worktree repo-feat is detached: there is no branch to push')
  assert.deepEqual(detached.calls.map((call) => call.command), ['status --porcelain=v2 --branch'], 'the state read, nothing more')

  const invalid = await refusal({ 'repo-feat status --porcelain=v2 --branch': state('feat..x') })
  assert.equal(invalid.status, 409)
  assert.match(invalid.message, /^the branch of repo-feat \(feat\.\.x\) is not a name git will accept$/)
})

test('a worktree without origin does not push', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover'),
    'repo-feat remote get-url origin': Object.assign(new Error('missing'), { stderr: "fatal: No such remote 'origin'\n" }),
  })

  const error = await pushWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the worktree repo-feat has no origin remote to push to')
  assert.equal(calls.some((call) => call.command.startsWith('push')), false, 'no push without a remote')
})

test('a git refusal is a 502 with its last line, and writes nothing else', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': state('gh-20-hover', { upstream: 'origin/gh-20-hover', ahead: 3 }),
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/gh-20-hover\n',
    'repo-feat push --force-with-lease origin gh-20-hover:refs/heads/gh-20-hover': Object.assign(new Error('refused'), {
      stderr: 'fatal: [rejected] gh-20-hover -> gh-20-hover (stale info)\nfatal: failed to push some refs\n',
    }),
  })

  const error = await pushWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.equal(error.message, 'failed to push some refs', "git's last line, with no prefix added")
  assert.deepEqual(calls.map((call) => `${call.name} ${call.command}`), [
    'repo-feat status --porcelain=v2 --branch',
    'repo-feat for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover',
    'repo-feat push --force-with-lease origin gh-20-hover:refs/heads/gh-20-hover',
  ], 'a refusal does not re-read the state: it changed nothing')
})

test('an unreadable state is a 502, without a push', async (t) => {
  const dir = await pair(t)
  const { run, calls } = fakeGit({
    'repo-feat status --porcelain=v2 --branch': Object.assign(new Error('broken'), { stderr: 'fatal: not a git repository\n' }),
  })

  const error = await pushWorktree(dir, 'repo-feat', { run }).then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.equal(error.message, 'git cannot read repo-feat')
  assert.deepEqual(calls.map((call) => call.command), ['status --porcelain=v2 --branch'])
})

/** The scan answers for a clean, named entry. */
