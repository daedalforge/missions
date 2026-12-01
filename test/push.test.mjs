import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { execGit, listRepositories, pushWorktree } from '../lib/repositories.js'

/**
 * L'envoi contre un vrai git : un dépôt nu, son clone et le worktree d'une
 * branche. Les tests de `repositories.test.mjs` fixent l'argument et l'ordre
 * par une table ; ici, seule la ref du dépôt nu peut dire si le commit est
 * arrivé, si l'amont a été posé et si un refus laisse tout en place.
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

/** Un test réel : annoncé ignoré quand git n'est pas là. */
const gitTest = (name, fn) => test(name, async (t) => {
  if (!disponible) return t.skip('git absent de la machine')
  await fn(t)
})

/**
 * Le terrain : un dépôt nu hors de la racine, son clone dans la racine, et un
 * worktree lié sur sa propre branche. Le scan ne voit que les deux derniers.
 */
async function trio(t) {
  const root = await mkdtemp(join(tmpdir(), 'missions-push-'))
  const ailleurs = await mkdtemp(join(tmpdir(), 'missions-push-remote-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  t.after(() => rm(ailleurs, { recursive: true, force: true }))
  const remote = join(ailleurs, 'origin.git')
  await git(ailleurs, 'init', '-q', '--bare', remote)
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

/** Un commit de plus dans un arbre, nommé par son fichier. */
async function commitDans(dir, nom) {
  await writeFile(join(dir, `${nom}.txt`), `${nom}\n`)
  await git(dir, 'add', '.')
  await git(dir, 'commit', '-q', '-m', nom)
}

const tete = async (cwd, ref = 'HEAD') => (await git(cwd, 'rev-parse', ref)).trim()

/** Un lanceur qui note les arguments reçus, puis laisse vraiment parler git. */
function tracant(appels) {
  return async (file, args, options) => {
    appels.push(args.slice(args.indexOf('-C') + 2))
    return execGit(file, args, options)
  }
}

gitTest('un worktree jamais poussé part sur origin et pose son amont', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'hover')
  const local = await tete(worktree)

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.ok, true)
  assert.equal(result.pushed, true)
  assert.equal(result.name, 'repo-feat')
  assert.equal(result.branch, 'gh-20-hover')
  assert.equal(result.upstream, 'origin/gh-20-hover', 'le premier envoi pose l’amont')
  assert.equal(await tete(remote, 'gh-20-hover'), local, 'la ref distante reçoit le commit')
  assert.equal((await git(worktree, 'rev-parse', '--abbrev-ref', '@{upstream}')).trim(), 'origin/gh-20-hover')

  // Le scan relu ne dit plus « never pushed » et ne compte plus d'avance.
  const apres = await listRepositories(root)
  const ligne = apres.repositories.find((row) => row.name === 'repo-feat')
  assert.equal(ligne.upstream, 'origin/gh-20-hover')
  assert.equal(ligne.ahead, 0)
})

gitTest('une branche en avance sur son amont part sans changer d’amont', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await pushWorktree(root, 'repo-feat')
  await commitDans(worktree, 'deux')
  await commitDans(worktree, 'trois')

  const appels = []
  const result = await pushWorktree(root, 'repo-feat', { run: tracant(appels) })

  assert.equal(result.pushed, true)
  assert.equal(result.ahead, 0, 'l’état relu ne compte plus d’avance')
  assert.equal(result.upstream, 'origin/gh-20-hover', 'l’amont ne change pas')
  assert.deepEqual(appels.filter((args) => args[0] === 'push'), [['push']], '`git push`, sans -u ni remote nommé')
  assert.equal(await tete(remote, 'gh-20-hover'), await tete(worktree), 'les deux commits sont arrivés')
})

gitTest('rien à pousser ne lance pas de push', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await pushWorktree(root, 'repo-feat')
  const distante = await tete(remote, 'gh-20-hover')

  const appels = []
  const result = await pushWorktree(root, 'repo-feat', { run: tracant(appels) })

  assert.equal(result.pushed, false)
  assert.equal(result.upToDate, true, 'la route répond sans git')
  assert.equal(result.upstream, 'origin/gh-20-hover')
  assert.equal(appels.some((args) => args[0] === 'push'), false, 'aucun processus d’envoi')
  assert.equal(await tete(remote, 'gh-20-hover'), distante, 'la ref distante ne bouge pas')
})

gitTest('une divergence est refusée, la ref distante et l’amont restent en place', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'hover')
  const local = await tete(worktree)
  // Une autre histoire occupe déjà la branche sur origin : la même branche,
  // deux histoires. C'est le non-fast-forward qu'un terminal refuserait.
  const ailleurs = await mkdtemp(join(tmpdir(), 'missions-push-ailleurs-'))
  t.after(() => rm(ailleurs, { recursive: true, force: true }))
  const autre = join(ailleurs, 'autre')
  await git(ailleurs, 'clone', '-q', remote, 'autre')
  await git(autre, 'config', 'user.email', 'test@example.com')
  await git(autre, 'config', 'user.name', 'test')
  await writeFile(join(autre, 'autre.txt'), 'autre\n')
  await git(autre, 'add', '.')
  await git(autre, 'commit', '-q', '-m', 'autre')
  await git(autre, 'push', '-q', 'origin', 'HEAD:refs/heads/gh-20-hover')
  const distante = await tete(remote, 'gh-20-hover')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  // Le message est la dernière ligne de git, sans préfixe ajouté : sur une
  // divergence, git termine par son rappel `hint:` — c'est sa parole, pas la
  // nôtre, et le module ne la réécrit pas.
  assert.match(error.message, /fast-forward|failed to push some refs|hint:/i)
  assert.equal(await tete(remote, 'gh-20-hover'), distante, 'la ref distante n’a pas bougé')
  assert.equal(await tete(worktree), local, 'la branche locale n’a pas bougé')
  const amont = await git(worktree, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}')
    .then((value) => value.trim(), () => null)
  assert.equal(amont, null, 'l’amont refusé n’a pas été posé')
})

gitTest('un worktree détaché ne pousse rien', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'hover')
  await git(worktree, 'checkout', '-q', '--detach')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the worktree repo-feat is detached: there is no branch to push')
  assert.equal(await git(remote, 'branch', '--list', 'gh-20-hover').then((value) => value.trim(), () => ''), '', 'rien n’a été créé à distance')
})
