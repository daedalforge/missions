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

gitTest('une branche en avance sur son amont part sous bail et garde son amont', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await pushWorktree(root, 'repo-feat')
  await commitDans(worktree, 'deux')
  await commitDans(worktree, 'trois')

  const appels = []
  const result = await pushWorktree(root, 'repo-feat', { run: tracant(appels) })

  assert.equal(result.pushed, true)
  assert.equal(result.forced, true, 'une branche qui a un amont part sous bail')
  assert.equal(result.ahead, 0, 'l’état relu ne compte plus d’avance')
  assert.equal(result.upstream, 'origin/gh-20-hover', 'l’amont ne change pas')
  assert.deepEqual(appels.filter((args) => args[0] === 'push'), [
    ['push', '--force-with-lease', 'origin', 'gh-20-hover:refs/heads/gh-20-hover'],
  ], 'l’amont nomme le remote et la ref distante, et l’envoi tient un bail')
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

gitTest('une divergence au premier envoi est refusée, rien n’a bougé', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'hover')
  const local = await tete(worktree)
  // Une autre histoire occupe déjà la branche sur origin : la même branche,
  // deux histoires. C'est le non-fast-forward qu'un terminal refuserait ; il
  // n'y a pas d'amont, donc pas de bail : c'est le premier envoi qui est refusé.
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

gitTest('un bail périmé est refusé : l’autre a poussé, rien n’a bougé', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await pushWorktree(root, 'repo-feat')

  // Un autre clone pousse sur la même branche, et le poste ne fetche pas : la
  // ref de suivi locale ne le sait pas — c'est exactement ce que le bail voit.
  const ailleurs = await mkdtemp(join(tmpdir(), 'missions-push-etranger-'))
  t.after(() => rm(ailleurs, { recursive: true, force: true }))
  const autre = join(ailleurs, 'autre')
  await git(ailleurs, 'clone', '-q', remote, 'autre')
  await git(autre, 'config', 'user.email', 'test@example.com')
  await git(autre, 'config', 'user.name', 'test')
  await git(autre, 'switch', '-q', '-c', 'gh-20-hover', 'origin/gh-20-hover')
  await commitDans(autre, 'etranger')
  await git(autre, 'push', '-q', 'origin', 'gh-20-hover')
  const distante = await tete(remote, 'gh-20-hover')

  await commitDans(worktree, 'local')
  const locale = await tete(worktree)
  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.match(error.message, /failed to push some refs/i)
  assert.equal(await tete(remote, 'gh-20-hover'), distante, 'le commit de l’autre est intact')
  assert.equal(await tete(worktree), locale, 'la branche locale n’a pas bougé')
})

gitTest('un amont sans ref de suivi ne devine pas le bail', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await pushWorktree(root, 'repo-feat')
  // La ref de suivi disparaît, la ref distante reste : git ne peut pas bailler.
  await git(worktree, 'update-ref', '-d', 'refs/remotes/origin/gh-20-hover')
  await commitDans(worktree, 'deux')
  const distante = await tete(remote, 'gh-20-hover')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 502)
  assert.match(error.message, /failed to push some refs/i)
  assert.equal(await tete(remote, 'gh-20-hover'), distante, 'sans bail vérifiable, rien n’est écrasé')
})

gitTest('sous push.default = matching, seul l’amont de la branche est envoyé', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await pushWorktree(root, 'repo-feat')
  // Un réglage qui, sur un `git push` nu, mettrait toutes les branches de la
  // copie dans l'envoi — main comprise.
  await git(worktree, 'config', 'push.default', 'matching')
  await commitDans(worktree, 'deux')
  const distanteMain = await tete(remote, 'main')

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.pushed, true)
  assert.equal(await tete(remote, 'main'), distanteMain, 'main ne part pas avec la branche')
  assert.equal(await tete(remote, 'gh-20-hover'), await tete(worktree), 'le refspec explicite a envoyé la branche seule')
})

gitTest('une branche repliée réécrit son amont sous bail', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await commitDans(worktree, 'deux')
  await pushWorktree(root, 'repo-feat')
  // Le repli : la branche repart de main en un seul commit, comme le prompt
  // de remise en un commit. Sa ref distante ne la contient plus.
  await git(worktree, 'reset', '-q', '--soft', 'main')
  await git(worktree, 'commit', '-q', '-m', 'gh-20: un seul commit')
  const local = await tete(worktree)

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.pushed, true)
  assert.equal(result.forced, true)
  assert.equal(await tete(remote, 'gh-20-hover'), local, 'le bail a réécrit la ref distante')
  assert.equal(result.ahead, 0)
})

gitTest('un worktree sur main n’est jamais poussé', async (t) => {
  const { root, remote, clone } = await trio(t)
  // Le clone lâche main pour qu'un worktree puisse la prendre.
  await git(clone, 'switch', '-q', '--detach')
  await git(clone, 'worktree', 'add', '-q', join(root, 'repo-main'), 'main')
  const distante = await tete(remote, 'main')

  const error = await pushWorktree(root, 'repo-main').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the worktree repo-main is on main: the panel never pushes main')
  assert.equal(await tete(remote, 'main'), distante, 'main n’a pas bougé')
})

gitTest('une branche à jour qui suit main n’est jamais poussée', async (t) => {
  const { root, remote, worktree } = await trio(t)
  // La branche est à la tête de main : `+0 -0`, rien à envoyer. La garde doit
  // tomber avant la réponse « à jour », sinon le bandeau dirait « up to date
  // with origin/main » au lieu du refus.
  await git(worktree, 'branch', '--set-upstream-to=origin/main', 'gh-20-hover')
  const statut = await git(worktree, 'status', '--porcelain=v2', '--branch')
  assert.match(statut, /# branch\.ab \+0 -0/, 'le cas testé est bien celui du retour anticipé')
  const distante = await tete(remote, 'main')
  const avant = await tete(worktree)

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(
    error.message,
    'the branch of repo-feat (gh-20-hover) tracks origin/main, which is main: the panel never pushes main',
  )
  assert.equal(await tete(remote, 'main'), distante, 'main n’a pas bougé')
  assert.equal(await tete(worktree), avant, 'la branche locale n’a pas bougé')
  assert.equal(
    await git(remote, 'rev-parse', '--verify', '--quiet', 'gh-20-hover').then(() => 'là', () => 'absente'),
    'absente',
    'aucune ref distante n’a été créée',
  )
})

gitTest('un amont local n’est jamais poussé', async (t) => {
  const { root, worktree, clone } = await trio(t)
  // `branch.<b>.remote = .` : l'envoi écrirait une branche du même dépôt.
  await git(worktree, 'branch', '--set-upstream-to=main', 'gh-20-hover')
  const avant = await tete(worktree)
  const distanteMain = await tete(clone, 'main')

  const error = await pushWorktree(root, 'repo-feat').then(() => null, (refusal) => refusal)

  assert.equal(error.status, 409)
  assert.equal(error.message, 'the upstream of repo-feat (main) is local: a push needs a remote')
  assert.equal(await tete(worktree), avant, 'la branche locale n’a pas bougé')
  assert.equal(await tete(clone, 'main'), distanteMain, 'aucune branche locale n’a été réécrite')
})

gitTest('un amont élagué n’est pas « à jour » : l’envoi recrée la ref', async (t) => {
  const { root, remote, worktree } = await trio(t)
  await commitDans(worktree, 'un')
  await pushWorktree(root, 'repo-feat')
  // La ref distante disparaît, et son élagage local ne laisse aucune divergence.
  await git(remote, 'update-ref', '-d', 'refs/heads/gh-20-hover')
  await git(worktree, 'remote', 'prune', 'origin')
  const local = await tete(worktree)

  const result = await pushWorktree(root, 'repo-feat')

  assert.equal(result.pushed, true, 'sans divergence lisible, le retour anticipé ne ment pas')
  assert.equal(result.forced, true)
  assert.equal(await tete(remote, 'gh-20-hover'), local, 'la ref distante est recréée')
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
