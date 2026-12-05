import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'

import { loadTasks, orderTasks, saveTask, TASKS_FILE } from '../lib/tasks.js'

/**
 * The personal task store: one `tasks.yml`, a `tasks:` list
 * and the `nextId` counter that keeps a deleted identifier from coming back.
 *
 * These tests write real files in a temporary folder: the format,
 * the header, the refusals and the atomicity are part of the contract.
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
    title: Remind the accountant
    description: |-
      Facture #4210,
      payment expected on the 15th.
    priority: high
    category: Admin
    due: '2026-12-10'
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
nextId: 2
`

test('creating a task writes it to tasks.yml with its description and its three other fields', async (t) => {
  const dir = await fixtures(t)
  const description = 'Invoice #4210,\npayment expected on the 15th.'

  // When the task is created with a title, a description, a priority and a due date
  const result = await saveTask(dir, {
    action: 'create',
    title: 'Remind the accountant',
    description,
    priority: 'high',
    due: '2026-12-10',
  })

  // Then the write returns the task and the file carries the contract
  assert.equal(result.action, 'create')
  assert.equal(result.task.id, 1)
  assert.equal(result.task.title, 'Remind the accountant')
  assert.equal(result.task.description, description)
  assert.equal(result.task.priority, 'high')
  assert.equal(result.task.due, '2026-12-10')
  assert.equal(result.task.done, false)
  assert.match(result.task.createdAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(result.task.createdAt, result.task.updatedAt)

  // And the multiline description writes as a block, without a category key
  const text = await readFile(join(dir, TASKS_FILE), 'utf8')
  assert.match(text, /^# Machine tasks — never versioned\.\n/)
  assert.match(text, /\n    description: \|-\n      Invoice #4210,\n      payment expected on the 15th\.\n/)
  assert.match(text, /\n    due: '2026-12-10'\n/)
  assert.match(text, /\n    createdAt: '\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z'\n/)
  assert.equal(/category/.test(text), false)

  // And the read returns the description on its two lines, without a category key
  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.errors, [])
  assert.deepEqual(loaded.tasks, [result.task])
  assert.equal('category' in loaded.tasks[0], false)
})

test('a task without priority takes normal, and its optional fields stay empty', async (t) => {
  const dir = await fixtures(t)

  // When only a title is given
  const { task } = await saveTask(dir, { action: 'create', title: '  Prepare the document  ' })

  // Then the default priority applies and the optionals are null
  assert.equal(task.title, 'Prepare the document')
  assert.equal(task.description, null)
  assert.equal(task.priority, 'normal')
  assert.equal(task.due, null)
  assert.equal(task.done, false)

  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.tasks, [task])
})

test('changing the title, the description, the priority and the due date updates the task', async (t) => {
  const dir = await fixtures(t, { [TASKS_FILE]: ONE_TASK })
  const [before] = (await loadTasks(dir)).tasks

  // When the title, the description, the priority and the due date change
  const result = await saveTask(dir, {
    action: 'update',
    id: 1,
    title: 'Remind the accountant and the chartered accountant',
    description: 'Invoice #4210 paid,\nreceipt to file.',
    priority: 'urgent',
    due: '2026-12-20',
  })

  // Then the task keeps its identifier, gains the new values and its update date
  assert.equal(result.action, 'update')
  assert.equal(result.task.id, 1)
  assert.equal(result.task.title, 'Remind the accountant and the chartered accountant')
  assert.equal(result.task.description, 'Invoice #4210 paid,\nreceipt to file.')
  assert.equal(result.task.priority, 'urgent')
  assert.equal(result.task.due, '2026-12-20')
  assert.equal(result.task.createdAt, before.createdAt)
  assert.ok(result.task.updatedAt >= before.updatedAt)

  // And the first write removes the category key inherited from the file
  const text = await readFile(join(dir, TASKS_FILE), 'utf8')
  assert.equal(/category/.test(text), false)

  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.tasks, [result.task])
})

test('ticking a task moves it after the open ones, without moving the file', async (t) => {
  const dir = await fixtures(t)
  const first = (await saveTask(dir, { action: 'create', title: 'First' })).task
  const second = (await saveTask(dir, { action: 'create', title: 'Second' })).task

  // When the first is ticked
  const checked = await saveTask(dir, { action: 'toggle', id: first.id, done: true })

  // Then the display list puts the open one before the done one, and the file keeps creation order
  assert.equal(checked.task.done, true)
  const loaded = await loadTasks(dir)
  assert.deepEqual(orderTasks(loaded.tasks).map((task) => task.title), ['Second', 'First'])
  assert.deepEqual(loaded.tasks.map((task) => task.title), ['First', 'Second'])

  // When it is unticked
  const unchecked = await saveTask(dir, { action: 'toggle', id: first.id, done: false })

  // Then it comes back among the open ones
  assert.equal(unchecked.task.done, false)
  assert.deepEqual(orderTasks((await loadTasks(dir)).tasks).map((task) => task.title), ['First', 'Second'])
  assert.equal(second.id, 2)
})

test('deleting a task removes it and its identifier is never reused', async (t) => {
  const dir = await fixtures(t)
  const first = (await saveTask(dir, { action: 'create', title: 'First' })).task
  const second = (await saveTask(dir, { action: 'create', title: 'Second' })).task

  // When the last task is deleted and another is then created
  await saveTask(dir, { action: 'delete', id: second.id })
  const created = await saveTask(dir, { action: 'create', title: 'After deletion' })

  // Then the deleted task is gone and its identifier is not returned
  assert.equal(created.task.id, second.id + 1)
  const loaded = await loadTasks(dir)
  assert.deepEqual(loaded.tasks.map((task) => [task.id, task.title]), [
    [first.id, 'First'],
    [created.task.id, 'After deletion'],
  ])
})

test('an unknown identifier is refused with 404 for every write', async (t) => {
  const dir = await fixtures(t, { [TASKS_FILE]: ONE_TASK })
  const before = await readFile(join(dir, TASKS_FILE), 'utf8')

  // When a write targets an absent task
  for (const request of [
    { action: 'update', id: 42, title: 'Ghost' },
    { action: 'toggle', id: 42, done: true },
    { action: 'delete', id: 42 },
  ]) {
    await assert.rejects(saveTask(dir, request), (error) => error.status === 404 && /unknown task: 42/.test(error.message))
  }

  // Then the file did not move
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)
})

test('invalid input is refused with 400 without writing', async (t) => {
  const dir = await fixtures(t)

  // When the creation carries an empty title, an unknown priority or an unreal due date
  const invalids = [
    { action: 'create', title: '   ' },
    { action: 'create', title: 'Task', priority: 'foo' },
    { action: 'create', title: 'Task', due: '2026-02-30' },
    { action: 'create', title: 'Task', due: '10/12/2026' },
    { action: 'create', title: 'Task', due: '2026-13-01' },
    { action: 'create', title: 'Task', due: '2026-02-29' },
    { action: 'create', title: 'Task', description: 42 },
    { action: 'create', title: 'Task', done: 'yes' },
    { action: 'update', id: 'x', title: 'Task' },
    { action: 'rename', id: 1 },
  ]

  // Then each refusal answers 400 and the file does not exist
  for (const request of invalids) {
    await assert.rejects(saveTask(dir, request), (error) => error.status === 400, JSON.stringify(request))
  }
  await assert.rejects(readFile(join(dir, TASKS_FILE), 'utf8'), { code: 'ENOENT' })

  // A real due date passes, including 29 February of a leap year
  const leap = await saveTask(dir, { action: 'create', title: 'Bissextile', due: '2024-02-29' })
  assert.equal(leap.task.due, '2024-02-29')

  // A non-boolean done flag is refused on an existing task
  await assert.rejects(
    saveTask(dir, { action: 'toggle', id: leap.task.id, done: 'yes' }),
    (error) => error.status === 400,
  )
})

test('a folder without a file is not an error, just an empty list', async (t) => {
  const dir = await fixtures(t)

  // When the store does not exist yet
  const missing = await loadTasks(join(dir, 'absent'))

  // Then the read returns an empty list without error, and accepts a URL
  assert.deepEqual(missing, { tasks: [], errors: [] })
  const url = await loadTasks(pathToFileURL(`${dir}/`))
  assert.deepEqual(url, { tasks: [], errors: [] })
})

test('a broken file is reported and no write rewrites it', async (t) => {
  const dir = await fixtures(t, { [TASKS_FILE]: 'tasks: [id: 1\n' })
  const before = await readFile(join(dir, TASKS_FILE), 'utf8')

  // When the file is unreadable
  const loaded = await loadTasks(dir)

  // Then the read reports it without guessing
  assert.equal(loaded.tasks.length, 0)
  assert.equal(loaded.errors.length, 1)
  assert.equal(loaded.errors[0].project, 'tasks')
  assert.match(loaded.errors[0].message, /tasks\.yml:/)

  // And every write is refused with 409, file intact
  await assert.rejects(
    saveTask(dir, { action: 'create', title: 'Task' }),
    (error) => error.status === 409 && /tasks\.yml:/.test(error.message),
  )
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)
})

test('an invalid entry is reported, the valid ones stay readable, and the write is refused', async (t) => {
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

  // When the file is readable but carries an invalid entry
  const loaded = await loadTasks(dir)

  // Then the entry is reported, the valid one stays visible, and nothing is rewritten
  assert.deepEqual(loaded.tasks.map((task) => task.id), [1])
  assert.equal(loaded.errors.length, 1)
  assert.match(loaded.errors[0].message, /task 2: priority must be one of/)
  await assert.rejects(
    saveTask(dir, { action: 'create', title: 'Task' }),
    (error) => error.status === 409,
  )
  await assert.rejects(
    saveTask(dir, { action: 'delete', id: 1 }),
    (error) => error.status === 409,
  )
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)

  // The hand-fixed file returns its tasks on the next read
  await writeFile(join(dir, TASKS_FILE), ONE_TASK)
  const fixed = await loadTasks(dir)
  assert.deepEqual(fixed.errors, [])
  assert.deepEqual(fixed.tasks.map((task) => task.id), [1])
})

test('a duplicated identifier is reported and refuses the write', async (t) => {
  const entry = `  - id: 1
    title: Doublon
    priority: normal
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
`
  const dir = await fixtures(t, { [TASKS_FILE]: `tasks:\n${entry}${entry}nextId: 2\n` })
  const before = await readFile(join(dir, TASKS_FILE), 'utf8')

  // When the file carries the same identifier twice
  const loaded = await loadTasks(dir)

  // Then the second entry is reported, the first stays, and nothing is written
  assert.deepEqual(loaded.tasks.map((task) => task.id), [1])
  assert.equal(loaded.errors.length, 1)
  assert.match(loaded.errors[0].message, /task 1: duplicate id/)
  await assert.rejects(
    saveTask(dir, { action: 'create', title: 'Task' }),
    (error) => error.status === 409,
  )
  assert.equal(await readFile(join(dir, TASKS_FILE), 'utf8'), before)
})

test('two simultaneous writes are not lost', async (t) => {
  const dir = await fixtures(t)

  // When four writes start at the same time
  await Promise.all([
    saveTask(dir, { action: 'create', title: 'One' }),
    saveTask(dir, { action: 'create', title: 'Two' }),
    saveTask(dir, { action: 'create', title: 'Three' }),
    saveTask(dir, { action: 'create', title: 'Four' }),
  ])

  // Then the four tasks are there, with four distinct identifiers
  const { tasks, errors } = await loadTasks(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual(tasks.map((task) => task.title), ['One', 'Two', 'Three', 'Four'])
  assert.equal(new Set(tasks.map((task) => task.id)).size, 4)
})

test('an existing file keeps its comments and its other keys', async (t) => {
  const dir = await fixtures(t, {
    [TASKS_FILE]: `# Machine tasks — never versioned.
# my note
tasks: []
note: to keep
nextId: 1
`,
  })

  // When a task is added
  await saveTask(dir, { action: 'create', title: 'Task' })

  // Then the comment and the foreign key are still there
  const text = await readFile(join(dir, TASKS_FILE), 'utf8')
  assert.match(text, /# my note/)
  assert.equal(parse(text).note, 'to keep')
})

test('orderTasks does not mutate the received list', async () => {
  // Given three tasks, the done one in the middle of the file
  const tasks = [
    { id: 1, title: 'A', done: false },
    { id: 2, title: 'B', done: true },
    { id: 3, title: 'C', done: false },
  ]

  // When the display list is computed
  const ordered = orderTasks(tasks)

  // Then the original keeps its order, and the copy puts the open ones before
  assert.deepEqual(tasks.map((task) => task.id), [1, 2, 3])
  assert.deepEqual(ordered.map((task) => task.id), [1, 3, 2])
})
