import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'

import { loadTasks, orderTasks, saveTask, TASKS_FILE } from '../lib/tasks.js'

/**
 * Le magasin des tâches personnelles : un seul `tasks.yml`, une liste `tasks:`
 * et le compteur `nextId` qui empêche de rendre un identifiant supprimé.
 *
 * Ces tests écrivent de vrais fichiers dans un dossier temporaire : le format,
 * l'en-tête, les refus et l'atomicité font partie du contrat.
 */
async function fixtures(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-tasks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, content)
  }
  return dir
}

const ONE_TASK = `tasks:
  - id: 1
    title: Relancer le comptable
    description: |-
      Facture #4210,
      paiement attendu le 15.
    priority: high
    category: Admin
    due: '2026-12-10'
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
nextId: 2
`

test('créer une tâche l’écrit dans tasks.yml avec sa description et ses trois autres champs', async (t) => {
  const dir = await fixtures(t)
  const description = 'Facture #4210,\npaiement attendu le 15.'

  // When la tâche est créée avec un titre, une description, une priorité et une échéance
  const result = await saveTask(dir, {
    action: 'create',
    title: 'Relancer le comptable',
    description,
    priority: 'high',
    due: '2026-12-10',
  })

  // Then l'écriture rend la tâche et le fichier porte le contrat
  assert.equal(result.action, 'create')
  assert.equal(result.task.id, 1)
  assert.equal(result.task.title, 'Relancer le comptable')
  assert.equal(result.task.description, description)
  assert.equal(result.task.priority, 'high')
  assert.equal(result.task.due, '2026-12-10')
  assert.equal(result.task.done, false)
  assert.match(result.task.createdAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(result.task.createdAt, result.task.updatedAt)

  // And la description multiligne s'écrit en bloc, sans clé category
  const text = await readFile(join(dir, TASKS_FILE), 'utf8')
  assert.match(text, /^# Tâches du poste — jamais versionné\.\n/)
  assert.match(text, /\n    description: \|-\n      Facture #4210,\n      paiement attendu le 15\.\n/)
  assert.match(text, /\n    due: '2026-12-10'\n/)
  assert.match(text, /\n    createdAt: '\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z'\n/)
  assert.equal(/category/.test(text), false)

  // And la lecture rend la description sur ses deux lignes, sans clé category
  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.errors, [])
  assert.deepEqual(loaded.tasks, [result.task])
  assert.equal('category' in loaded.tasks[0], false)
})

test('une tâche sans priorité prend normal, et ses champs optionnels restent vides', async (t) => {
  const dir = await fixtures(t)

  // When seule une titre est fourni
  const { task } = await saveTask(dir, { action: 'create', title: '  Préparer le document  ' })

  // Then la priorité par défaut s'applique et les optionnels sont nuls
  assert.equal(task.title, 'Préparer le document')
  assert.equal(task.description, null)
  assert.equal(task.priority, 'normal')
  assert.equal(task.due, null)
  assert.equal(task.done, false)

  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.tasks, [task])
})

test('modifier le titre, la description, la priorité et l’échéance met à jour la tâche', async (t) => {
  const dir = await fixtures(t, { [TASKS_FILE]: ONE_TASK })
  const [before] = (await loadTasks(dir)).tasks

  // When le titre, la description, la priorité et l'échéance changent
  const result = await saveTask(dir, {
    action: 'update',
    id: 1,
    title: 'Relancer le comptable et l’expert-comptable',
    description: 'Facture #4210 payée,\nreçu à classer.',
    priority: 'urgent',
    due: '2026-12-20',
  })

  // Then la tâche garde son identifiant, gagne les nouvelles valeurs et sa date de mise à jour
  assert.equal(result.action, 'update')
  assert.equal(result.task.id, 1)
  assert.equal(result.task.title, 'Relancer le comptable et l’expert-comptable')
  assert.equal(result.task.description, 'Facture #4210 payée,\nreçu à classer.')
  assert.equal(result.task.priority, 'urgent')
  assert.equal(result.task.due, '2026-12-20')
  assert.equal(result.task.createdAt, before.createdAt)
  assert.ok(result.task.updatedAt >= before.updatedAt)

  // And la première écriture retire la clé category héritée du fichier
  const text = await readFile(join(dir, TASKS_FILE), 'utf8')
  assert.equal(/category/.test(text), false)

  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.tasks, [result.task])
})

test('cocher une tâche la passe après les ouvertes, sans déplacer le fichier', async (t) => {
  const dir = await fixtures(t)
  const first = (await saveTask(dir, { action: 'create', title: 'Première' })).task
  const second = (await saveTask(dir, { action: 'create', title: 'Seconde' })).task

  // When la première est cochée
  const checked = await saveTask(dir, { action: 'toggle', id: first.id, done: true })

  // Then la liste d'affichage range l'ouverte devant la terminée, et le fichier garde l'ordre de création
  assert.equal(checked.task.done, true)
  const loaded = await loadTasks(dir)
  assert.deepEqual(orderTasks(loaded.tasks).map((task) => task.title), ['Seconde', 'Première'])
  assert.deepEqual(loaded.tasks.map((task) => task.title), ['Première', 'Seconde'])

  // When elle est décochée
  const unchecked = await saveTask(dir, { action: 'toggle', id: first.id, done: false })

  // Then elle revient parmi les ouvertes
  assert.equal(unchecked.task.done, false)
  assert.deepEqual(orderTasks((await loadTasks(dir)).tasks).map((task) => task.title), ['Première', 'Seconde'])
  assert.equal(second.id, 2)
})

test('supprimer une tâche la retire et son identifiant n’est jamais réutilisé', async (t) => {
  const dir = await fixtures(t)
  const first = (await saveTask(dir, { action: 'create', title: 'Première' })).task
  const second = (await saveTask(dir, { action: 'create', title: 'Seconde' })).task

  // When la dernière tâche est supprimée puis qu'une autre est créée
  await saveTask(dir, { action: 'delete', id: second.id })
  const created = await saveTask(dir, { action: 'create', title: 'Après suppression' })

  // Then la tâche supprimée a disparu et son identifiant n'est pas rendu
  assert.equal(created.task.id, second.id + 1)
  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.tasks.map((task) => [task.id, task.title]), [
    [first.id, 'Première'],
    [created.task.id, 'Après suppression'],
  ])
})

test('un identifiant inconnu est refusé avec 404 pour chaque écriture', async (t) => {
  const dir = await fixtures(t, { [TASKS_FILE]: ONE_TASK })
  const before = await readFile(join(dir, TASKS_FILE), 'utf8')

  // When une écriture vise une tâche absente
  for (const request of [
    { action: 'update', id: 42, title: 'Fantôme' },
    { action: 'toggle', id: 42, done: true },
    { action: 'delete', id: 42 },
  ]) {
    await assert.rejects(saveTask(dir, request), (error) => error.status === 404 && /unknown task: 42/.test(error.message))
  }

  // Then le fichier n'a pas bougé
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)
})

test('une saisie invalide est refusée avec 400 sans écrire', async (t) => {
  const dir = await fixtures(t)

  // When la création porte un titre vide, une priorité inconnue ou une échéance irréelle
  const invalids = [
    { action: 'create', title: '   ' },
    { action: 'create', title: 'Tâche', priority: 'foo' },
    { action: 'create', title: 'Tâche', due: '2026-02-30' },
    { action: 'create', title: 'Tâche', due: '10/12/2026' },
    { action: 'create', title: 'Tâche', due: '2026-13-01' },
    { action: 'create', title: 'Tâche', due: '2026-02-29' },
    { action: 'create', title: 'Tâche', description: 42 },
    { action: 'create', title: 'Tâche', done: 'yes' },
    { action: 'update', id: 'x', title: 'Tâche' },
    { action: 'rename', id: 1 },
  ]

  // Then chaque refus répond 400 et le fichier n'existe pas
  for (const request of invalids) {
    await assert.rejects(saveTask(dir, request), (error) => error.status === 400, JSON.stringify(request))
  }
  await assert.rejects(readFile(join(dir, TASKS_FILE), 'utf8'), { code: 'ENOENT' })

  // Une échéance réelle passe, y compris le 29 février d'une année bissextile
  const leap = await saveTask(dir, { action: 'create', title: 'Bissextile', due: '2024-02-29' })
  assert.equal(leap.task.due, '2024-02-29')

  // Un drapeau terminé non booléen est refusé sur une tâche qui existe
  await assert.rejects(
    saveTask(dir, { action: 'toggle', id: leap.task.id, done: 'yes' }),
    (error) => error.status === 400,
  )
})

test('un dossier sans fichier n’est pas une erreur, juste une liste vide', async (t) => {
  const dir = await fixtures(t)

  // When le magasin n'existe pas encore
  const missing = await loadTasks(join(dir, 'absent'))

  // Then la lecture rend une liste vide sans erreur, et accepte une URL
  assert.deepEqual(missing, { tasks: [], errors: [] })
  const url = await loadTasks(pathToFileURL(`${dir}/`))
  assert.deepEqual(url, { tasks: [], errors: [] })
})

test('un fichier cassé est signalé et aucune écriture ne le réécrit', async (t) => {
  const dir = await fixtures(t, { [TASKS_FILE]: 'tasks: [id: 1\n' })
  const before = await readFile(join(dir, TASKS_FILE), 'utf8')

  // When le fichier est illisible
  const loaded = await loadTasks(dir)

  // Then la lecture le signale sans rien deviner
  assert.equal(loaded.tasks.length, 0)
  assert.equal(loaded.errors.length, 1)
  assert.equal(loaded.errors[0].project, 'tasks')
  assert.match(loaded.errors[0].message, /tasks\.yml:/)

  // And toute écriture est refusée en 409, fichier intact
  await assert.rejects(
    saveTask(dir, { action: 'create', title: 'Tâche' }),
    (error) => error.status === 409 && /tasks\.yml:/.test(error.message),
  )
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)
})

test('une entrée invalide est signalée, les valides restent lisibles, et l’écriture est refusée', async (t) => {
  const dir = await fixtures(t, {
    [TASKS_FILE]: `tasks:
  - id: 1
    title: Valide
    priority: normal
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
  - id: 2
    title: Invalide
    priority: foo
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
nextId: 3
`,
  })
  const before = await readFile(join(dir, TASKS_FILE), 'utf8')

  // When le fichier est lisible mais porte une entrée invalide
  const loaded = await loadTasks(dir)

  // Then l'entrée est signalée, la valide reste visible, et rien n'est réécrit
  assert.deepEqual(loaded.tasks.map((task) => task.id), [1])
  assert.equal(loaded.errors.length, 1)
  assert.match(loaded.errors[0].message, /task 2: priority must be one of/)
  await assert.rejects(
    saveTask(dir, { action: 'create', title: 'Tâche' }),
    (error) => error.status === 409,
  )
  await assert.rejects(
    saveTask(dir, { action: 'delete', id: 1 }),
    (error) => error.status === 409,
  )
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)

  // Le fichier corrigé à la main rend ses tâches à la lecture suivante
  await writeFile(join(dir, TASKS_FILE), ONE_TASK)
  const fixed = await loadTasks(dir)
  assert.deepEqual(fixed.errors, [])
  assert.deepEqual(fixed.tasks.map((task) => task.id), [1])
})

test('un identifiant dupliqué est signalé et refuse l’écriture', async (t) => {
  const entry = `  - id: 1
    title: Doublon
    priority: normal
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
`
  const dir = await fixtures(t, { [TASKS_FILE]: `tasks:\n${entry}${entry}nextId: 2\n` })
  const before = await readFile(join(dir, TASKS_FILE), 'utf8')

  // When le fichier porte deux fois le même identifiant
  const loaded = await loadTasks(dir)

  // Then la seconde entrée est signalée, la première reste, et rien n'est écrit
  assert.deepEqual(loaded.tasks.map((task) => task.id), [1])
  assert.equal(loaded.errors.length, 1)
  assert.match(loaded.errors[0].message, /task 1: duplicate id/)
  await assert.rejects(
    saveTask(dir, { action: 'create', title: 'Tâche' }),
    (error) => error.status === 409,
  )
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)
})

test('deux écritures simultanées ne se perdent pas', async (t) => {
  const dir = await fixtures(t)

  // When quatre écritures partent en même temps
  await Promise.all([
    saveTask(dir, { action: 'create', title: 'Une' }),
    saveTask(dir, { action: 'create', title: 'Deux' }),
    saveTask(dir, { action: 'create', title: 'Trois' }),
    saveTask(dir, { action: 'create', title: 'Quatre' }),
  ])

  // Then les quatre tâches sont là, avec quatre identifiants distincts
  const { tasks, errors } = await loadTasks(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual(tasks.map((task) => task.title), ['Une', 'Deux', 'Trois', 'Quatre'])
  assert.equal(new Set(tasks.map((task) => task.id)).size, 4)
})

test('un fichier existant garde ses commentaires et ses autres clés', async (t) => {
  const dir = await fixtures(t, {
    [TASKS_FILE]: `# Tâches du poste — jamais versionné.
# ma note
tasks: []
note: à garder
nextId: 1
`,
  })

  // When une tâche est ajoutée
  await saveTask(dir, { action: 'create', title: 'Tâche' })

  // Then le commentaire et la clé étrangère sont toujours là
  const text = await readFile(join(dir, TASKS_FILE), 'utf8')
  assert.match(text, /# ma note/)
  assert.equal(parse(text).note, 'à garder')
})

test('orderTasks ne mute pas la liste reçue', async () => {
  // Given trois tâches, la terminée au milieu du fichier
  const tasks = [
    { id: 1, title: 'A', done: false },
    { id: 2, title: 'B', done: true },
    { id: 3, title: 'C', done: false },
  ]

  // When la liste d'affichage est calculée
  const ordered = orderTasks(tasks)

  // Then l'originale garde son ordre, et la copie range les ouvertes devant
  assert.deepEqual(tasks.map((task) => task.id), [1, 2, 3])
  assert.deepEqual(ordered.map((task) => task.id), [1, 3, 2])
})
