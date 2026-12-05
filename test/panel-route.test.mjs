import assert from 'node:assert/strict'
import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { parse } from 'yaml'

import { MISSION_FILE } from '../lib/branches.js'
import { apply } from '../lib/index.js'
import { clearCache } from '../lib/trackers/index.js'
import { forgetToken } from '../lib/trackers/github.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

/**
 * The declaration route, end to end on the host side.
 *
 * The panel never writes a path: it sends a key and two names, the route
 * chooses the folder, validates and writes. These tests mount the real handler
 * with a fake web server and real requests, in a temporary folder.
 */
async function mount(t, config = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-route-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  let handler = null
  // The temporary folder reproduces the repository: `missions/projects.yml` on
  // one side, `workflows/model/` on the other — a model looked up in the wrong
  // place must not pass for a model found.
  await mkdir(join(dir, 'missions'), { recursive: true })
  apply(
    { effect: (fn) => fn(), webServer: { register: (route) => { handler = route.handler } } },
    { projectsFile: join(dir, 'missions', 'projects.yml'), ...config },
  )
  assert.ok(handler, 'the route is registered')
  return { dir, handler }
}

async function call(handler, { method = 'GET', path, body, raw, origin, extraHeaders = {}, remoteAddress = '127.0.0.1' } = {}) {
  const chunks = raw !== undefined ? [Buffer.from(raw)] : body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url: path,
    headers: { ...(origin ? { origin } : {}), ...extraHeaders },
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }

  let status = 0
  let headers = null
  let payload = ''
  const res = {
    writeHead(value, sent) {
      status = value
      headers = sent
    },
    end(value) {
      payload = String(value ?? '')
    },
  }

  await handler(req, res)
  return { status, headers, body: payload ? JSON.parse(payload) : null }
}

test('POST declares the branch and its base in the mission folder', async (t) => {
  const { dir, handler } = await mount(t)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'daedalforge/missions#49', branch: 'gh-49', base: 'main' },
  })

  assert.equal(response.status, 200)
  assert.match(String(response.headers['content-type']), /application\/json/)
  assert.deepEqual(response.body, {
    key: 'daedalforge/missions#49',
    folder: 'daedalforge-missions-49',
    project: null,
    branch: 'gh-49',
    base: 'main',
  })
  const text = await readFile(join(dir, 'missions', 'daedalforge-missions-49', MISSION_FILE), 'utf8')
  assert.match(text, /^key: daedalforge\/missions#49$/m)
  assert.match(text, /^branch: gh-49$/m)
})

test('POST declares several pairs and answers the list', async (t) => {
  const { dir, handler } = await mount(t)
  const branches = [
    { branch: 'fix/mis-90-p1', base: 'main' },
    { branch: 'fix/mis-90-p2', base: 'fix/mis-90-p1' },
    { branch: 'fix/mis-90', base: 'fix/mis-90-p2' },
  ]

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'MIS-90', folder: 'MIS-90', project: 'missions', branches },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body.branches, branches)
  assert.equal(response.body.branch, 'fix/mis-90-p1', 'the first pair stays branch')
  assert.equal(response.body.base, 'main', 'the first pair stays base')

  const text = await readFile(join(dir, 'missions', 'MIS-90', MISSION_FILE), 'utf8')
  const declared = parse(text)
  assert.deepEqual(declared.branches, branches)
  assert.equal(declared.branch, undefined)
  assert.equal(declared.base, undefined)
})

test('POST clears a removed field, GET is refused', async (t) => {
  const { dir, handler } = await mount(t)
  await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'daedalforge/missions#49', branch: 'gh-49', base: 'main' },
  })

  const cleared = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'daedalforge/missions#49', branch: 'gh-49', base: '' },
  })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.base, null)
  const text = await readFile(join(dir, 'missions', 'daedalforge-missions-49', MISSION_FILE), 'utf8')
  assert.equal(parse(text).base, undefined)

  const refused = await call(handler, { method: 'GET', path: '/missions/api/branches' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'POST')
  assert.match(refused.body.error, /method not allowed/)

  const notPost = await call(handler, { method: 'POST', path: '/missions/api/list' })
  assert.equal(notPost.status, 405)
  assert.equal(notPost.headers.allow, 'GET')
})

test('POST pins a mission in pins.yml, GET is refused', async (t) => {
  const { dir, handler } = await mount(t)

  const pinned = await call(handler, { method: 'POST', path: '/missions/api/pin', body: { key: 'MIS-14', pinned: true } })
  assert.equal(pinned.status, 200)
  assert.deepEqual(pinned.body, { key: 'MIS-14', pinned: true })
  const text = await readFile(join(dir, 'missions', 'pins.yml'), 'utf8')
  assert.match(text, /^# Machine pins — never versioned\.$/m)
  assert.match(text, /pinned:\n  - MIS-14\n/)

  const cleared = await call(handler, { method: 'POST', path: '/missions/api/pin', body: { key: 'MIS-14', pinned: false } })
  assert.equal(cleared.status, 200)
  assert.deepEqual(cleared.body, { key: 'MIS-14', pinned: false })
  assert.deepEqual(parse(await readFile(join(dir, 'missions', 'pins.yml'), 'utf8')).pinned, [])

  const refused = await call(handler, { method: 'GET', path: '/missions/api/pin' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'POST')
  assert.match(refused.body.error, /method not allowed/)
})

test('a pin without a key or mistyped answers 400 without writing', async (t) => {
  const { dir, handler } = await mount(t)

  const withoutKey = await call(handler, { method: 'POST', path: '/missions/api/pin', body: { key: '  ', pinned: true } })
  assert.equal(withoutKey.status, 400)
  assert.equal(withoutKey.body.error, 'key is missing')

  const mistyped = await call(handler, { method: 'POST', path: '/missions/api/pin', body: { key: 'MIS-14', pinned: 'yes' } })
  assert.equal(mistyped.status, 400)
  assert.equal(mistyped.body.error, 'pinned must be a boolean')

  const body = await call(handler, { method: 'POST', path: '/missions/api/pin', raw: '{' })
  assert.equal(body.status, 400)

  await assert.rejects(readFile(join(dir, 'missions', 'pins.yml'), 'utf8'), { code: 'ENOENT' })
})

test('the read carries the pin of each mission and the errors of the file', async (t) => {
  clearCache()
  t.after(() => clearCache())
  const fetchImpl = async (url) => {
    const href = String(url)
    const json = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) })
    if (href.endsWith('/user')) return json({ login: 'me' })
    return json([
      { number: 2, state: 'open', title: 'Pinned', labels: [{ name: 'ready' }] },
      { number: 3, state: 'open', title: 'Free', labels: [{ name: 'ready' }] },
    ])
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
`)

  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    await writeFile(join(dir, 'missions', 'pins.yml'), 'pinned:\n  - MIS-2\n')
    const withPin = await call(handler, { path: '/missions/api/list' })
    assert.equal(withPin.status, 200)
    assert.deepEqual(withPin.body.missions.map((mission) => [mission.key, mission.pinned]), [['MIS-2', true], ['MIS-3', false]])

    await writeFile(join(dir, 'missions', 'pins.yml'), 'pinned: [MIS-2\n')
    const broken = await call(handler, { path: '/missions/api/list' })
    assert.equal(broken.status, 200)
    assert.ok(broken.body.errors.some((error) => error.project === 'pins'), 'the broken file is reported')
    assert.ok(broken.body.missions.every((mission) => mission.pinned === false), 'no pin is guessed')
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('the task routes read and write tasks.yml without calling a tracker', async (t) => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    throw new Error('tracker called')
  }
  const { dir, handler } = await mount(t, { fetchImpl })

  // Given the store is absent, the read returns an empty list
  const empty = await call(handler, { path: '/missions/api/tasks' })
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body, { tasks: [], errors: [] })

  // When a task is created with its title, its description, its priority and its due date
  const created = await call(handler, {
    method: 'POST',
    path: '/missions/api/tasks',
    body: {
      action: 'create',
      title: 'Follow up with the accountant',
      description: 'Invoice #4210,\npayment expected on the 15th.',
      priority: 'high',
      due: '2026-12-10',
    },
  })

  // Then the response carries the task and the list, and the file contains it
  assert.equal(created.status, 200)
  assert.equal(created.body.action, 'create')
  assert.equal(created.body.task.id, 1)
  assert.equal(created.body.task.priority, 'high')
  assert.equal(created.body.task.description, 'Invoice #4210,\npayment expected on the 15th.')
  assert.deepEqual(created.body.tasks.map((task) => task.title), ['Follow up with the accountant'])
  const text = await readFile(join(dir, 'missions', 'tasks.yml'), 'utf8')
  assert.match(text, /^# Machine tasks — never versioned\./)
  assert.equal(parse(text).tasks[0].due, '2026-12-10')
  assert.equal(parse(text).tasks[0].description, 'Invoice #4210,\npayment expected on the 15th.')
  assert.equal(/category/.test(text), false)

  // And the next read re-reads the same task
  const read = await call(handler, { path: '/missions/api/tasks' })
  assert.equal(read.status, 200)
  assert.deepEqual(read.body.tasks, created.body.tasks)

  // When a second task is created then the first is checked
  await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'create', title: 'Renew the subscription' } })
  const toggled = await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'toggle', id: 1, done: true } })

  // Then the returned list puts the open one before the finished one
  assert.equal(toggled.status, 200)
  assert.deepEqual(toggled.body.tasks.map((task) => [task.id, task.done]), [[2, false], [1, true]])

  // When the second is updated then deleted
  const updated = await call(handler, {
    method: 'POST',
    path: '/missions/api/tasks',
    body: { action: 'update', id: 2, title: 'Renew the subscription', description: 'Before January 5th.', priority: 'urgent', due: '2027-01-05' },
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.task.priority, 'urgent')
  assert.equal(updated.body.task.due, '2027-01-05')

  const deleted = await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'delete', id: 2 } })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.body.id, 2)
  assert.deepEqual(deleted.body.tasks.map((task) => task.id), [1])

  // Then no request left for a tracker and no mission was born
  assert.deepEqual(calls, [])
})

test('the counter route publishes open tasks alone, never an unproven number', async (t) => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    throw new Error('tracker called')
  }
  const { dir, handler } = await mount(t, { fetchImpl })

  // Given two open tasks and one finished
  await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'create', title: 'First' } })
  await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'create', title: 'Second' } })
  await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'create', title: 'Finished' } })
  await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'toggle', id: 3, done: true } })

  // When the counter is read
  const count = await call(handler, { path: '/missions/api/tasks/count' })

  // Then it counts only the open ones, without an error and without a tracker call
  assert.equal(count.status, 200)
  assert.deepEqual(count.body, { count: 2, errors: [] })
  assert.deepEqual(calls, [])

  // And a method other than GET is refused
  const refused = await call(handler, { method: 'POST', path: '/missions/api/tasks/count' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET')

  // Given an unreadable store
  await writeFile(join(dir, 'missions', 'tasks.yml'), 'tasks: [id: 1\n')

  // When the counter reads it
  const broken = await call(handler, { path: '/missions/api/tasks/count' })

  // Then it carries its error with the count: no number is proven
  assert.equal(broken.status, 200)
  assert.equal(broken.body.errors.length, 1)
  assert.equal(broken.body.errors[0].project, 'tasks')
  assert.equal(broken.body.count, 0)
  assert.deepEqual(calls, [])
})

test('an invalid or unknown task is refused without writing the file', async (t) => {
  const { dir, handler } = await mount(t)

  // When the creation carries an empty title, an unknown priority or an unreal due date
  for (const body of [
    { action: 'create', title: '   ' },
    { action: 'create', title: 'Task', priority: 'foo' },
    { action: 'create', title: 'Task', due: '2026-02-30' },
    { action: 'create', title: 'Task', due: '10/12/2026' },
  ]) {
    const response = await call(handler, { method: 'POST', path: '/missions/api/tasks', body })
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.match(response.body.error, /title|priority|due/)
  }
  await assert.rejects(readFile(join(dir, 'missions', 'tasks.yml'), 'utf8'), { code: 'ENOENT' })

  // And an unknown identifier answers 404 on every write
  await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'create', title: 'Task' } })
  for (const body of [
    { action: 'update', id: 42, title: 'Ghost' },
    { action: 'toggle', id: 42, done: true },
    { action: 'delete', id: 42 },
  ]) {
    const response = await call(handler, { method: 'POST', path: '/missions/api/tasks', body })
    assert.equal(response.status, 404, JSON.stringify(body))
    assert.match(response.body.error, /unknown task: 42/)
  }

  // And a method other than GET and POST is refused
  const refused = await call(handler, { method: 'PUT', path: '/missions/api/tasks' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET, POST')
})

test('a broken or invalid store reads as an error and refuses writes with 409', async (t) => {
  const { dir, handler } = await mount(t)
  const path = join(dir, 'missions', 'tasks.yml')

  // Given a file with unreadable YAML
  await writeFile(path, 'tasks: [id: 1\n')
  const broken = await call(handler, { path: '/missions/api/tasks' })
  assert.equal(broken.status, 200)
  assert.equal(broken.body.tasks.length, 0)
  assert.equal(broken.body.errors.length, 1)
  assert.equal(broken.body.errors[0].project, 'tasks')

  // When a write targets it
  const refused = await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'create', title: 'Task' } })
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /tasks\.yml:/)

  // Then the file was not rewritten
  assert.equal(await readFile(path, 'utf8'), 'tasks: [id: 1\n')

  // Given a readable file carrying an invalid entry
  const invalid = `tasks:
  - id: 1
    title: Valid
    priority: normal
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
  - id: 2
    title: Invalid
    priority: foo
    done: false
    createdAt: '2026-12-03T10:00:00.000Z'
    updatedAt: '2026-12-03T10:00:00.000Z'
nextId: 3
`
  await writeFile(path, invalid)

  // When the tab reads it then attempts a write
  const partial = await call(handler, { path: '/missions/api/tasks' })
  assert.equal(partial.status, 200)
  assert.deepEqual(partial.body.tasks.map((task) => task.id), [1])
  assert.match(partial.body.errors[0].message, /task 2: priority must be one of/)

  const conflict = await call(handler, { method: 'POST', path: '/missions/api/tasks', body: { action: 'create', title: 'Task' } })
  assert.equal(conflict.status, 409)

  // Then the file is intact
  assert.equal(await readFile(path, 'utf8'), invalid)
})

test('the open read ignores closed ones, the done read asks for them', async (t) => {
  const calls = []
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    const json = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) })
    if (href.endsWith('/user')) return json({ login: 'me' })
    if (href.includes('state=closed')) {
      return json([{ number: 9, state: 'closed', title: 'Closed', labels: [] }])
    }
    return json([{ number: 2, state: 'open', title: 'Open', labels: [{ name: 'ready' }] }])
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
`)
  // A closed mission is readable only when its folder declares it.
  await mkdir(join(dir, 'missions', 'MIS-9'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-9', MISSION_FILE), 'key: MIS-9\nbranch: feat/mis-9\nbase: main\n')

  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const opened = await call(handler, { path: '/missions/api/list' })
    assert.equal(opened.status, 200)
    assert.deepEqual(opened.body.missions.map((m) => m.key), ['MIS-2'])
    assert.equal(calls.filter((href) => href.includes('state=closed')).length, 0)

    const done = await call(handler, { path: '/missions/api/list?done=1' })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body.missions.map((m) => m.key), ['MIS-9'])
    assert.equal(done.body.missions[0].state, 'done')
    assert.equal(calls.filter((href) => href.includes('state=closed')).length, 1)
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('the Done count follows the declared perimeter, project by project', async (t) => {
  // The tracker exposes one declared closed issue (9) and one that nothing
  // declares (8): only the first enters the perimeter. A second project without
  // a folder must cost no request.
  const calls = []
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    const json = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) })
    if (href.endsWith('/user')) return json({ login: 'me' })
    if (href.includes('state=closed')) {
      return json([
        { number: 9, state: 'closed', title: 'Close', labels: [] },
        { number: 8, state: 'closed', title: 'Undeclared closed', labels: [] },
      ])
    }
    return json([{ number: 2, state: 'open', title: 'Open', labels: [{ name: 'ready' }] }])
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  t.after(() => clearCache())
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
  - id: sig
    name: Signet board
    reference: SIG
    tracker: github
    github:
      owner: daedalforge
      repo: signet
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
  - id: signet
    name: Signet
    repo: ~/projects/signet
`)
  await mkdir(join(dir, 'missions', 'MIS-9'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-9', MISSION_FILE), 'key: MIS-9\nbranch: feat/mis-9\nbase: main\n')

  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    clearCache()
    const count = await call(handler, { path: '/missions/api/done/count' })
    assert.equal(count.status, 200)
    assert.deepEqual(count.body, { count: 1, errors: [] })
    // A single closed read: the one from the project that declares at least one key.
    const closedCalls = calls.filter((href) => href.includes('state=closed'))
    assert.equal(closedCalls.length, 1)
    assert.match(closedCalls[0], /\/repos\/daedalforge\/missions\/issues/)
    assert.equal(calls.some((href) => href.includes('/repos/daedalforge/signet/')), false, 'no request for a project without a declared key')

    // The count is the one of the rows Done would show for the same read.
    const rows = await call(handler, { path: '/missions/api/list?done=1' })
    assert.equal(rows.body.missions.filter((mission) => mission.state === 'done').length, count.body.count)

    // Declaration removed: the perimeter empties, without a single tracker call.
    clearCache()
    await rm(join(dir, 'missions', 'MIS-9'), { recursive: true, force: true })
    calls.length = 0
    const empty = await call(handler, { path: '/missions/api/done/count' })
    assert.deepEqual(empty.body, { count: 0, errors: [] })
    assert.equal(calls.filter((href) => href.includes('state=closed')).length, 0)
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('the Done count and rows share their read at mount', async (t) => {
  const calls = []
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    const json = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) })
    if (href.endsWith('/user')) return json({ login: 'me' })
    if (href.includes('state=closed')) {
      // The closed read is slow: both routes start before either has filled the
      // cache, as at mount on Done.
      await new Promise((resolve) => setTimeout(resolve, 50))
      return json([{ number: 9, state: 'closed', title: 'Closed', labels: [] }])
    }
    return json([])
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  t.after(() => clearCache())
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
`)
  await mkdir(join(dir, 'missions', 'MIS-9'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-9', MISSION_FILE), 'key: MIS-9\nbranch: feat/mis-9\nbase: main\n')

  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    // At mount on Done, the mount effect and the tab opening start together:
    // a single closed read must be paid.
    clearCache()
    calls.length = 0
    const [count, rows] = await Promise.all([
      call(handler, { path: '/missions/api/done/count' }),
      call(handler, { path: '/missions/api/list?done=1' }),
    ])
    assert.deepEqual(count.body, { count: 1, errors: [] })
    assert.equal(rows.body.missions.length, 1)
    assert.equal(calls.filter((href) => href.includes('state=closed')).length, 1, 'both routes share a single closed read')

    // A read already finished stays shared by both routes.
    clearCache()
    calls.length = 0
    const first = await call(handler, { path: '/missions/api/list?done=1' })
    assert.equal(first.body.missions.length, 1)
    const closedCalls = calls.filter((href) => href.includes('state=closed')).length
    const after = await call(handler, { path: '/missions/api/done/count' })
    assert.deepEqual(after.body, { count: 1, errors: [] })
    assert.equal(calls.filter((href) => href.includes('state=closed')).length, closedCalls, 'the count does not re-read the closed ones')
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('a broken declaration comes with the count of its errors', async (t) => {
  const calls = []
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    const json = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) })
    if (href.endsWith('/user')) return json({ login: 'me' })
    return json([])
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  t.after(() => clearCache())
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
`)
  // The folder exists but its declaration is unreadable: the perimeter becomes
  // partial, and the count can no longer claim a number.
  await mkdir(join(dir, 'missions', 'MIS-9'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-9', MISSION_FILE), 'key: [\n')

  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    clearCache()
    const count = await call(handler, { path: '/missions/api/done/count' })
    assert.equal(count.status, 200)
    assert.equal(count.body.count, 0)
    assert.equal(count.body.errors.length, 1)
    assert.match(count.body.errors[0].message, /MIS-9/)
    // No declared key: not a single closed request.
    assert.equal(calls.filter((href) => href.includes('state=closed')).length, 0)
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('the Done count answers only in GET', async (t) => {
  const { handler } = await mount(t)
  const refused = await call(handler, { method: 'POST', path: '/missions/api/done/count' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET')
  assert.match(refused.body.error, /method not allowed/)
})

test('an invalid body or an invalid declaration answers 400', async (t) => {
  const { dir, handler } = await mount(t)

  const broken = await call(handler, { method: 'POST', path: '/missions/api/branches', raw: '{"key":' })
  assert.equal(broken.status, 400)
  assert.match(broken.body.error, /invalid JSON body/)

  const empty = await call(handler, { method: 'POST', path: '/missions/api/branches' })
  assert.equal(empty.status, 400)
  assert.match(empty.body.error, /empty request body/)

  const noKey = await call(handler, { method: 'POST', path: '/missions/api/branches', body: {} })
  assert.equal(noKey.status, 400)
  assert.match(noKey.body.error, /key is missing/)

  const notAString = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'daedalforge/missions#49', branch: 42 },
  })
  assert.equal(notAString.status, 400)
  assert.match(notAString.body.error, /branch must be a string/)

  // Nothing was created by the refused requests.
  assert.deepEqual(await readdir(join(dir, 'missions')), [])
})

test('an oversized body is refused on its header', async (t) => {
  const { dir, handler } = await mount(t)

  const tooBig = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    raw: '{"key":"a#1"}',
    extraHeaders: { 'content-length': String(64 * 1024) },
  })
  assert.equal(tooBig.status, 400)
  assert.match(tooBig.body.error, /too large/)
  assert.deepEqual(await readdir(join(dir, 'missions')), [])
})

test('an oversized body receives its 400 on a real socket', async (t) => {
  const { dir, handler } = await mount(t)
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()

  const post = (headers, payload) => new Promise((resolve, reject) => {
    let settled = false
    const finish = (value) => {
      settled = true
      resolve(value)
    }
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/missions/api/branches', headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => finish({ status: res.statusCode, body }))
    })
    // The server may close the connection during the send: only the 400 counts.
    req.on('error', (error) => { if (!settled) reject(error) })
    req.end(payload)
  })

  const declared = await post(
    { 'content-type': 'application/json', 'content-length': String(64 * 1024) },
    'x'.repeat(64 * 1024),
  )
  assert.equal(declared.status, 400)
  assert.match(JSON.parse(declared.body).error, /too large/)

  const chunked = await post({ 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, 'x'.repeat(64 * 1024))
  assert.equal(chunked.status, 400)
  assert.match(JSON.parse(chunked.body).error, /too large/)

  // Nothing was written by the refused requests.
  assert.deepEqual(await readdir(join(dir, 'missions')), [])
})

test('a path cannot leave missions: the folder comes from the key', async (t) => {
  const { dir, handler } = await mount(t)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: '../../escape', branch: 'x', base: 'main' },
  })
  assert.equal(response.status, 200)
  assert.equal(response.body.folder, 'escape')
  assert.deepEqual(await readdir(join(dir, 'missions')), ['escape'])
})

test('GET journal reads the file of the declared mission', async (t) => {
  const { dir, handler } = await mount(t)
  await mkdir(join(dir, 'missions', 'MIS-69'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-69', MISSION_FILE), 'key: MIS-69\nbranch: feat/mis-69\nbase: main\n')
  await writeFile(join(dir, 'missions', 'MIS-69', 'journal.md'), '# Journal — MIS-69\n\n## 2026-11-11 — Framing\n')

  const response = await call(handler, { path: '/missions/api/journal?key=MIS-69' })
  assert.equal(response.status, 200)
  assert.equal(response.body.key, 'MIS-69')
  assert.equal(response.body.folder, 'MIS-69')
  assert.equal(response.body.path, 'MIS-69/journal.md')
  assert.equal(response.body.exists, true)
  assert.equal(response.body.source, '# Journal — MIS-69\n\n## 2026-11-11 — Framing\n')
  assert.ok(response.body.mtimeMs > 0)
})

test('GET journal does not throw on an unknown key and refuses another method', async (t) => {
  const { dir, handler } = await mount(t)

  const undeclared = await call(handler, { path: '/missions/api/journal?key=MIS-404' })
  assert.equal(undeclared.status, 200)
  assert.deepEqual(undeclared.body, { key: 'MIS-404', folder: null, path: null, exists: false, source: '', mtimeMs: 0 })

  // The declared folder exists but the journal has not been written yet: this
  // is the empty shape, not an error.
  const declared = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'MIS-69', branch: 'feat/mis-69', base: 'main' },
  })
  assert.equal(declared.status, 200)
  const noFile = await call(handler, { path: '/missions/api/journal?key=MIS-69' })
  assert.equal(noFile.status, 200)
  assert.equal(noFile.body.folder, 'MIS-69')
  assert.equal(noFile.body.exists, false)
  assert.equal(noFile.body.source, '')
  assert.equal(noFile.body.mtimeMs, 0)
  assert.deepEqual(await readdir(join(dir, 'missions', 'MIS-69')), [MISSION_FILE])

  const missing = await call(handler, { path: '/missions/api/journal' })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /key is missing/)

  const refused = await call(handler, { method: 'POST', path: '/missions/api/journal?key=MIS-69' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET')
})

test('GET checklist reads the file of the declared mission', async (t) => {
  const { dir, handler } = await mount(t)
  await mkdir(join(dir, 'missions', 'MIS-70'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-70', MISSION_FILE), 'key: MIS-70\nbranch: feat/mis-70\nbase: main\n')
  await writeFile(join(dir, 'missions', 'MIS-70', 'checklist.md'), '# Checklist — MIS-70\n\n- [x] The tests pass.\n')

  const response = await call(handler, { path: '/missions/api/checklist?key=MIS-70' })
  assert.equal(response.status, 200)
  assert.equal(response.body.key, 'MIS-70')
  assert.equal(response.body.folder, 'MIS-70')
  assert.equal(response.body.path, 'MIS-70/checklist.md')
  assert.equal(response.body.exists, true)
  assert.equal(response.body.source, '# Checklist — MIS-70\n\n- [x] The tests pass.\n')
  assert.ok(response.body.mtimeMs > 0)
})

test('GET checklist does not throw on an unknown key and refuses another method', async (t) => {
  const { dir, handler } = await mount(t)

  const undeclared = await call(handler, { path: '/missions/api/checklist?key=MIS-404' })
  assert.equal(undeclared.status, 200)
  assert.deepEqual(undeclared.body, { key: 'MIS-404', folder: null, path: null, exists: false, source: '', mtimeMs: 0 })

  // The declared folder exists but the checklist has not been written yet:
  // this is the empty shape, not an error.
  const declared = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'MIS-70', branch: 'feat/mis-70', base: 'main' },
  })
  assert.equal(declared.status, 200)
  const noFile = await call(handler, { path: '/missions/api/checklist?key=MIS-70' })
  assert.equal(noFile.status, 200)
  assert.equal(noFile.body.folder, 'MIS-70')
  assert.equal(noFile.body.exists, false)
  assert.equal(noFile.body.source, '')
  assert.equal(noFile.body.mtimeMs, 0)
  assert.deepEqual(await readdir(join(dir, 'missions', 'MIS-70')), [MISSION_FILE])

  const missing = await call(handler, { path: '/missions/api/checklist' })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /key is missing/)

  const refused = await call(handler, { method: 'POST', path: '/missions/api/checklist?key=MIS-70' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET')
})

test('GET checklist-index returns the rows of the declared missions, once', async (t) => {
  const { dir, handler } = await mount(t)
  for (const [key, folder] of [['MIS-70', 'MIS-70'], ['MIS-71', 'MIS-71']]) {
    await mkdir(join(dir, 'missions', folder), { recursive: true })
    await writeFile(join(dir, 'missions', folder, MISSION_FILE), `key: ${key}\nbranch: feat/${key.toLowerCase()}\nbase: main\n`)
  }
  await writeFile(join(dir, 'missions', 'MIS-70', 'checklist.md'), [
    '# Checklist — MIS-70',
    '',
    '## Left',
    '- [x] The tests pass.',
    '- [ ] The README is up to date.',
    '',
  ].join('\n'))

  const response = await call(handler, { path: '/missions/api/checklist-index' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.errors, [])
  assert.deepEqual(response.body.missions.map((mission) => mission.key), ['MIS-70', 'MIS-71'])

  const [first, second] = response.body.missions
  assert.equal(first.folder, 'MIS-70')
  assert.equal(first.exists, true)
  assert.deepEqual(first.counts, { total: 2, checked: 1, partial: 0, open: 1 })
  assert.deepEqual(first.lines, [
    { text: 'Checklist — MIS-70', state: null, heading: true },
    { text: 'Left', state: null, heading: true },
    { text: 'The tests pass.', state: 'checked' },
    { text: 'The README is up to date.', state: 'open' },
  ])

  // The declared folder without a checklist stays in the index, in its empty shape.
  assert.equal(second.exists, false)
  assert.deepEqual(second.lines, [])
  assert.deepEqual(second.counts, { total: 0, checked: 0, partial: 0, open: 0 })
})

test('GET checklist-index holds a short cache and pays it again on refresh', async (t) => {
  const { dir, handler } = await mount(t)
  await mkdir(join(dir, 'missions', 'MIS-70'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-70', MISSION_FILE), 'key: MIS-70\nbranch: feat/mis-70\nbase: main\n')
  await writeFile(join(dir, 'missions', 'MIS-70', 'checklist.md'), '- [ ] One.\n')

  const first = await call(handler, { path: '/missions/api/checklist-index' })
  assert.equal(first.body.missions[0].counts.total, 1)

  // The file changes between two keystrokes: the cache still serves it, without reading.
  await writeFile(join(dir, 'missions', 'MIS-70', 'checklist.md'), '- [x] One.\n- [ ] Two.\n')
  const cached = await call(handler, { path: '/missions/api/checklist-index' })
  assert.equal(cached.body.missions[0].counts.total, 1)
  assert.equal(cached.body.missions[0].counts.checked, 0)

  // The gesture that pays again.
  const refreshed = await call(handler, { path: '/missions/api/checklist-index?refresh=1' })
  assert.equal(refreshed.body.missions[0].counts.total, 2)
  assert.equal(refreshed.body.missions[0].counts.checked, 1)

  const refused = await call(handler, { method: 'POST', path: '/missions/api/checklist-index' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET')
})

test('an unknown route answers 404, a non-local call answers 403', async (t) => {
  const { handler } = await mount(t)

  const unknown = await call(handler, { path: '/missions/api/unknown' })
  assert.equal(unknown.status, 404)

  const remote = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'a#1', branch: 'b', base: 'c' },
    remoteAddress: '10.0.0.2',
  })
  assert.equal(remote.status, 403)

  const forgedOrigin = await call(handler, {
    method: 'POST',
    path: '/missions/api/branches',
    body: { key: 'a#1', branch: 'b', base: 'c' },
    origin: 'https://evil.example',
  })
  assert.equal(forgedOrigin.status, 403)
})

/** The models live next to `projects.yml`, as in the repository. */
async function copyWorkflows(dir) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  await mkdir(join(dir, 'missions'), { recursive: true })
  await mkdir(join(dir, 'workflows', 'model'), { recursive: true })
  await writeFile(join(dir, 'missions', 'projects.yml'), await readFile(join(root, 'test', 'fixtures', 'projects.yml')))
  for (const workflow of ['framing', 'execution', 'review', 'closure']) {
    await writeFile(join(dir, 'workflows', `${workflow}.md`), await readFile(join(root, 'workflows', `${workflow}.md`)))
    await writeFile(
      join(dir, 'workflows', 'model', `${workflow}.yml`),
      await readFile(join(root, 'workflows', 'model', `${workflow}.yml`)),
    )
  }
  await mkdir(join(dir, 'workflows', 'model', 'actions'), { recursive: true })
  await writeFile(
    join(dir, 'workflows', 'model', 'actions', 'splitting.yml'),
    await readFile(join(root, 'workflows', 'model', 'actions', 'splitting.yml')),
  )
}

/** The bare model, as the panel sends it back to the server. */
function bareModel(entry) {
  const { errors, orphanSections, headings, file, summary, counts, local, ...model } = entry
  return model
}

test('GET /workflows returns the four steps and the vocabulary', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const response = await call(handler, { path: '/missions/api/workflows' })

  assert.equal(response.status, 200)
  assert.equal(response.body.workflows.length, 4)
  assert.deepEqual(response.body.workflows.map((entry) => entry.workflow), ['framing', 'execution', 'review', 'closure'])
  assert.deepEqual(response.body.writers, ['requester', 'session', 'tool'])
  assert.ok(response.body.states.includes('ready'))
  for (const entry of response.body.workflows) {
    assert.deepEqual(entry.errors, [], entry.workflow)
    assert.ok(entry.nodes.length > 0)
    assert.ok(entry.headings.length > 0)
  }
  assert.equal(response.body.workflows[0].text, undefined, 'the text stays in the model route')
})

test('without projectsFile, GET /workflows lists the five package models, marked versioned', async (t) => {
  // Given: the host mounted without a projects file, as in the default deployment.
  const { handler } = await mount(t, { projectsFile: null })

  // When
  const response = await call(handler, { path: '/missions/api/workflows' })

  // Then: the five versioned package models are there, and nothing else is.
  assert.equal(response.status, 200)
  const versioned = response.body.workflows.filter((entry) => entry.local !== true)
  assert.deepEqual(versioned.map((entry) => entry.workflow), ['framing', 'execution', 'review', 'closure', 'statuses'])
  for (const entry of versioned) {
    assert.equal(entry.local, false)
    assert.match(entry.file, /^workflows\/model\/[a-z-]+\.yml$/)
    assert.doesNotMatch(entry.file, /undefined/)
  }
  // The machine's real local workflows, when present, stay local and in their folder.
  for (const entry of response.body.workflows.filter((entry) => entry.local === true)) {
    assert.match(entry.file, /^workflows\/local\/model\/[a-z-]+\.yml$/)
  }
})

test('POST /workflows/model writes a valid model', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const list = await call(handler, { path: '/missions/api/workflows' })
  const model = bareModel(list.body.workflows[0])
  model.nodes[0].label = 'Read the ticket, then its context'

  const saved = await call(handler, { method: 'POST', path: '/missions/api/workflows/model', body: { workflow: 'framing', model } })

  assert.equal(saved.status, 200)
  assert.equal(saved.body.model.nodes[0].label, 'Read the ticket, then its context')
  assert.deepEqual(saved.body.errors, [])
  const written = await readFile(join(dir, 'workflows', 'model', 'framing.yml'), 'utf8')
  assert.match(written, /then its context/)
})

test('POST /workflows/model refuses an invalid model and writes nothing', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  const before = await readFile(join(dir, 'workflows', 'model', 'framing.yml'), 'utf8')

  const list = await call(handler, { path: '/missions/api/workflows' })
  const model = bareModel(list.body.workflows[0])
  model.entry = 'refined'

  const refused = await call(handler, { method: 'POST', path: '/missions/api/workflows/model', body: { workflow: 'framing', model } })

  assert.equal(refused.status, 400)
  assert.equal(refused.body.error, 'model invalid')
  assert.equal(refused.body.errors[0].code, 'unknown-state')
  assert.equal(await readFile(join(dir, 'workflows', 'model', 'framing.yml'), 'utf8'), before)
})

test('GET /workflows/model returns the YAML, an unknown pair answers 400', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const response = await call(handler, { path: '/missions/api/workflows/model?workflow=review' })
  assert.equal(response.status, 200)
  assert.match(response.body.text, /^workflow: review/)
  assert.equal(response.body.file, 'workflows/model/review.yml')

  const missing = await call(handler, { path: '/missions/api/workflows/model' })
  assert.equal(missing.status, 400)

  const unknown = await call(handler, { path: '/missions/api/workflows/model?workflow=deploy' })
  assert.equal(unknown.status, 400)

  const refused = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows/model',
    body: { workflow: 'deploy', model: {} },
  })
  assert.equal(refused.status, 400)
})

test('POST /workflows receives only the title, the description and the type', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const created = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows',
    body: {
      title: 'Incidents',
      description: 'The incidents of the workspace.',
      kind: 'step',
    },
  })

  assert.equal(created.status, 201)
  assert.equal(created.body.workflow, 'incidents', 'the key is the title slug')
  assert.equal(created.body.document, 'workflows/incidents.md', 'the document follows the key')
  assert.equal(created.body.entry.kind, 'step')
  assert.equal(created.body.entry.description, 'The incidents of the workspace.')
  assert.deepEqual(created.body.entry.nodes, [])
  assert.equal(await readFile(join(dir, 'workflows', 'incidents.md'), 'utf8'), '# Incidents\n\n## What we do\n')
  const model = await readFile(join(dir, 'workflows', 'model', 'incidents.yml'), 'utf8')
  assert.match(model, /document: workflows\/incidents\.md/)
  assert.match(model, /description: The incidents of the workspace\./)

  const again = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows',
    body: { title: 'Incidents', kind: 'step' },
  })
  assert.equal(again.status, 400)
  assert.equal(again.body.errors[0].code, 'duplicate-key')
  assert.match(await readFile(join(dir, 'workflows', 'model', 'incidents.yml'), 'utf8'), /title: Incidents/)
})

test('POST /workflows refuses an invalid key, document and exit', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  const body = { workflow: 'incidents', title: 'Incidents', kind: 'step', document: 'workflows/incidents.md', entry: 'to-refine', exit: ['ready'] }

  const keyCall = await call(handler, { method: 'POST', path: '/missions/api/workflows', body: { ...body, workflow: '../main' } })
  assert.equal(keyCall.status, 400)
  assert.equal(keyCall.body.errors[0].field, 'key')
  assert.equal(keyCall.body.errors[0].code, 'invalid-key')

  const document = await call(handler, { method: 'POST', path: '/missions/api/workflows', body: { ...body, document: '../incidents.md' } })
  assert.equal(document.status, 400)
  assert.equal(document.body.errors[0].code, 'invalid-document')

  const exit = await call(handler, { method: 'POST', path: '/missions/api/workflows', body: { ...body, exit: ['shipped'] } })
  assert.equal(exit.status, 400)
  assert.equal(exit.body.errors[0].code, 'unknown-state')

  assert.equal(await readFile(join(dir, 'workflows', 'model', 'incidents.yml'), 'utf8').catch(() => null), null, 'nothing is written')
})

test('POST /workflows pre-fills a statuses workflow, and the list returns it', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const created = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows',
    body: {
      workflow: 'statuses',
      title: 'Mission statuses',
      kind: 'statuses',
      document: 'workflows/statuses.md',
      entry: 'to-refine',
      exit: ['done'],
    },
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.entry.kind, 'statuses')
  assert.deepEqual(created.body.entry.nodes.map((node) => node.id), ['to-refine', 'ready', 'in-progress', 'in-review', 'ready-for-prod', 'done'])
  assert.deepEqual(created.body.entry.edges, [])
  assert.equal(await readFile(join(dir, 'workflows', 'statuses.md'), 'utf8'), '# Mission statuses\n')

  const list = await call(handler, { path: '/missions/api/workflows' })
  assert.equal(list.body.workflows.length, 5)
  assert.deepEqual(list.body.workflows.map((entry) => entry.workflow), ['framing', 'execution', 'review', 'closure', 'statuses'])
  assert.equal(list.body.workflows.at(-1).kind, 'statuses')
  assert.deepEqual(list.body.workflows.at(-1).counts, { nodes: 6, edges: 0 })
})

test('GET /workflows also returns the action flows, linked to their node', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const response = await call(handler, { path: '/missions/api/workflows' })

  assert.equal(response.status, 200)
  assert.equal(response.body.actionFlows.length, 1)
  const flow = response.body.actionFlows[0]
  assert.equal(flow.kind, 'action-flow')
  assert.equal(flow.flow, 'splitting')
  assert.equal(flow.workflow, 'review')
  assert.equal(flow.action, 'split')
  assert.equal(flow.section, 'When the PR is too big')
  assert.equal(flow.writer, 'session')
  assert.equal(flow.file, 'workflows/model/actions/splitting.yml')
  assert.equal(flow.local, false)
  assert.deepEqual(flow.counts, { entry: 2, steps: 8, forbidden: 7 })
  assert.deepEqual(flow.errors, [])
  assert.equal(flow.text, undefined, 'the text stays in the flow route')
})

test('GET /action-flows/model returns the YAML, an unknown flow answers 400', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const response = await call(handler, { path: '/missions/api/action-flows/model?flow=splitting' })
  assert.equal(response.status, 200)
  assert.match(response.body.text, /^kind: action-flow/)
  assert.equal(response.body.file, 'workflows/model/actions/splitting.yml')
  assert.equal(response.body.entry.steps.length, 8)
  assert.deepEqual(response.body.errors, [])

  const missing = await call(handler, { path: '/missions/api/action-flows/model' })
  assert.equal(missing.status, 400)

  const unknown = await call(handler, { path: '/missions/api/action-flows/model?flow=deploy' })
  assert.equal(unknown.status, 400)
})

test('POST /action-flows/model saves a valid flow and re-reads the file', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  const list = await call(handler, { path: '/missions/api/workflows' })
  const { errors, local, file, text, counts, ...model } = list.body.actionFlows[0]
  model.title = 'Split a PR that is too big (reread)'
  model.steps = [model.steps[1], model.steps[0], ...model.steps.slice(2)]
  model.gate = 'the requester confirmed the bounds'

  const saved = await call(handler, {
    method: 'POST',
    path: '/missions/api/action-flows/model',
    body: { flow: 'splitting', model },
  })

  assert.equal(saved.status, 200)
  assert.equal(saved.body.flow, 'splitting')
  assert.equal(saved.body.file, 'workflows/model/actions/splitting.yml')
  assert.equal(saved.body.entry.title, 'Split a PR that is too big (reread)')
  assert.equal(saved.body.entry.gate, 'the requester confirmed the bounds')
  assert.deepEqual(saved.body.entry.steps.slice(0, 2), [model.steps[0], model.steps[1]])
  const written = parse(await readFile(join(dir, 'workflows', 'model', 'actions', 'splitting.yml'), 'utf8'))
  assert.equal(written.title, 'Split a PR that is too big (reread)')
  assert.deepEqual(written.steps, model.steps)
  assert.equal(written.gate, 'the requester confirmed the bounds')

  const listed = await call(handler, { path: '/missions/api/workflows' })
  assert.equal(listed.body.actionFlows[0].title, 'Split a PR that is too big (reread)')
})

test('POST /action-flows/model refuses each divergence and writes nothing', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  const list = await call(handler, { path: '/missions/api/workflows' })
  const { errors, local, file, text, counts, ...base } = list.body.actionFlows[0]
  const path = join(dir, 'workflows', 'model', 'actions', 'splitting.yml')
  const before = await readFile(path, 'utf8')

  const cases = [
    ['an empty gate', { gate: '' }, 'gate', 'missing-gate'],
    ['an unknown writer', { writer: 'robot' }, 'writer', 'unknown-writer'],
    ['an unknown action', { action: 'deployer' }, 'action', 'unknown-action'],
    ['a divergent section', { section: 'What we observe' }, 'section', 'divergent-section'],
    ['a flow different from the file', { flow: 'other' }, 'flow', 'different-flow'],
    ['duplicate steps', { steps: ['the same', 'the same'] }, 'steps[1]', 'duplicate-step'],
  ]

  for (const [name, patch, field, code] of cases) {
    const refused = await call(handler, {
      method: 'POST',
      path: '/missions/api/action-flows/model',
      body: { flow: 'splitting', model: { ...base, ...patch } },
    })
    assert.equal(refused.status, 400, name)
    assert.equal(refused.body.errors[0].field, field, name)
    assert.equal(refused.body.errors[0].code, code, name)
    assert.equal(await readFile(path, 'utf8'), before, `${name}: the file stays intact`)
  }
})

test('POST /action-flows/model refuses an already taken pair with 409', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  await writeFile(join(dir, 'workflows', 'model', 'actions', 'splitting-bis.yml'), [
    'kind: action-flow',
    'flow: splitting-bis',
    'title: Splitting bis',
    'workflow: review',
    'action: split',
    'section: When the PR is too big',
    'writer: session',
    'entry:',
    '  - a condition',
    'steps:',
    '  - a step',
    'gate: a gate',
    'forbidden:',
    '  - a forbidden action',
    'proof: a proof',
    '',
  ].join('\n'), 'utf8')
  const path = join(dir, 'workflows', 'model', 'actions', 'splitting-bis.yml')
  const before = await readFile(path, 'utf8')

  const refused = await call(handler, {
    method: 'POST',
    path: '/missions/api/action-flows/model',
    body: {
      flow: 'splitting-bis',
      model: {
        kind: 'action-flow',
        flow: 'splitting-bis',
        title: 'Splitting bis',
        workflow: 'review',
        action: 'split',
        section: 'When the PR is too big',
        writer: 'session',
        entry: ['a condition'],
        steps: ['a step'],
        gate: 'a gate',
        forbidden: ['a forbidden action'],
        proof: 'a proof',
      },
    },
  })

  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, 'action flow conflict')
  assert.ok(refused.body.errors.some((error) => error.code === 'duplicate-pair'))
  assert.equal(await readFile(path, 'utf8'), before)
})

test('a local flow is listed local, read and edited in its folder', async (t) => {
  // Given: a flow stored under workflows/local/model/actions/.
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  const local = join(dir, 'workflows', 'local', 'model', 'actions')
  await mkdir(local, { recursive: true })
  await writeFile(join(local, 'record.yml'), [
    'kind: action-flow',
    'flow: record',
    'title: Record the validation',
    'workflow: review',
    'action: record-validation',
    'section: What we record',
    'writer: session',
    'entry:',
    '  - a PR is open',
    'steps:',
    '  - read the reviews',
    'gate: each PR carries its verdict',
    'forbidden:',
    '  - approving a PR',
    'proof: the cited validation',
    '',
  ].join('\n'), 'utf8')

  // When: the list and the flow route.
  const listed = await call(handler, { path: '/missions/api/workflows' })
  const read = await call(handler, { path: '/missions/api/action-flows/model?flow=record' })

  // Then: the flow is marked local, read from its folder, and validated.
  const flow = listed.body.actionFlows.find((entry) => entry.flow === 'record')
  assert.ok(flow)
  assert.equal(flow.local, true)
  assert.equal(flow.file, 'workflows/local/model/actions/record.yml')
  assert.deepEqual(flow.errors, [])
  assert.equal(read.status, 200)
  assert.equal(read.body.local, true)
  assert.match(read.body.file, /^workflows\/local\/model\/actions\/record\.yml$/)

  // And the in-place edit goes through the same route.
  const { errors, local: storage, file, text, counts, ...model } = flow
  model.gate = 'each PR carries its verdict, dated'
  const saved = await call(handler, {
    method: 'POST',
    path: '/missions/api/action-flows/model',
    body: { flow: 'record', model },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.local, true)
  assert.equal(saved.body.entry.gate, 'each PR carries its verdict, dated')
})

/** A tracker response: what `requestJson` reads from a real `fetch`. */
function trackerResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  }
}

/**
 * A complete project declaration: loading validates the mapping table, so a
 * bare project would be refused before the route even runs.
 */
const BLOCKED_PROJECTS = `canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
      points: "sp:"
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
`

async function mountBlocked(t, fetchImpl) {
  const mounted = await mount(t, { fetchImpl })
  await mkdir(join(mounted.dir, 'missions'), { recursive: true })
  await writeFile(join(mounted.dir, 'missions', 'projects.yml'), BLOCKED_PROJECTS)
  return mounted
}

test('POST sets the blocked label then comments the reason', async (t) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ?? null })
    return trackerResponse({
      html_url: 'https://github.com/daedalforge/missions/issues/110#issuecomment-9',
    })
  }
  const { handler } = await mountBlocked(t, fetchImpl)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/blocked',
    body: { key: 'MIS-110', blocked: true, message: 'Waiting for the data ticket.' },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    key: 'MIS-110',
    blocked: true,
    comment: 'https://github.com/daedalforge/missions/issues/110#issuecomment-9',
    project: null,
  })
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
    'POST https://api.github.com/repos/daedalforge/missions/issues/110/labels',
    'POST https://api.github.com/repos/daedalforge/missions/issues/110/comments',
  ])
  assert.deepEqual(JSON.parse(calls[0].body), { labels: ['blocked'] })
})

test('POST removes the label without a comment', async (t) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${String(url)}`)
    return trackerResponse({})
  }
  const { handler } = await mountBlocked(t, fetchImpl)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/blocked',
    body: { key: 'MIS-110', blocked: false },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { key: 'MIS-110', blocked: false, comment: null, project: null })
  assert.deepEqual(calls, ['DELETE https://api.github.com/repos/daedalforge/missions/issues/110/labels/blocked'])
})

test('a block without a reason is refused before any tracker call', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/blocked',
    body: { key: 'MIS-110', blocked: true, message: '   ' },
  })

  assert.equal(response.status, 400)
  assert.match(response.body.error, /a reason is required to block a mission/)
  assert.equal(touched, 0)
})

test('an absent or unknown key does not touch the tracker', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const withoutKey = await call(handler, { method: 'POST', path: '/missions/api/blocked', body: { blocked: false } })
  assert.equal(withoutKey.status, 400)
  assert.match(withoutKey.body.error, /key is missing/)

  const unknown = await call(handler, {
    method: 'POST',
    path: '/missions/api/blocked',
    body: { key: 'ZZZ-1', blocked: false },
  })
  assert.equal(unknown.status, 404)
  assert.match(unknown.body.error, /no project declares ZZZ-1/)
  assert.equal(touched, 0)
})

test('GET is refused: the route writes only in POST', async (t) => {
  const { handler } = await mountBlocked(t, async () => trackerResponse({}))

  const response = await call(handler, { method: 'GET', path: '/missions/api/blocked' })

  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'POST')
  assert.match(response.body.error, /method not allowed/)
})

test('a tracker refusal becomes an upstream error, not a panel fault', async (t) => {
  const { handler } = await mountBlocked(t, async () => trackerResponse({ message: 'Bad credentials' }, { status: 401 }))

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/blocked',
    body: { key: 'MIS-110', blocked: true, message: 'Waiting.' },
  })

  assert.equal(response.status, 502)
  assert.match(response.body.error, /GitHub token missing or invalid/)
})

/** The same table, but the project cannot map `low`: the host says so. */
const NULL_PRIORITY_PROJECTS = BLOCKED_PROJECTS.replace('        low: priority:low', '        low: null')

test('POST priority removes the other labels then sets the target label', async (t) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ?? null })
    return trackerResponse({})
  }
  const { handler } = await mountBlocked(t, fetchImpl)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/priority',
    body: { key: 'MIS-110', priority: 'high' },
  })

  assert.equal(response.status, 200)
  // The panel sent a canonical word; the host chose the tracker's value.
  assert.deepEqual(response.body, { key: 'MIS-110', value: 'priority:high', priority: 'high', project: null })
  assert.deepEqual(calls.map((c) => `${c.method} ${decodeURIComponent(c.url)}`), [
    'DELETE https://api.github.com/repos/daedalforge/missions/issues/110/labels/priority:urgent',
    'DELETE https://api.github.com/repos/daedalforge/missions/issues/110/labels/priority:normal',
    'DELETE https://api.github.com/repos/daedalforge/missions/issues/110/labels/priority:low',
    'POST https://api.github.com/repos/daedalforge/missions/issues/110/labels',
  ])
  assert.deepEqual(JSON.parse(calls[3].body), { labels: ['priority:high'] })
})

test('an absent key is refused before the tracker', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const response = await call(handler, { method: 'POST', path: '/missions/api/priority', body: { priority: 'high' } })
  assert.equal(response.status, 400)
  assert.match(response.body.error, /key is missing/)
  assert.equal(touched, 0)
})

test('an absent priority is refused before the tracker', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const response = await call(handler, { method: 'POST', path: '/missions/api/priority', body: { key: 'MIS-110' } })
  assert.equal(response.status, 400)
  assert.match(response.body.error, /priority is missing/)
  assert.equal(touched, 0)
})

test('a priority outside the vocabulary is refused before the tracker', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/priority',
    body: { key: 'MIS-110', priority: 'medium' },
  })
  assert.equal(response.status, 400)
  assert.match(response.body.error, /unknown priority: medium/)
  assert.equal(touched, 0)
})

test('a key no project declares answers 404 without touching the tracker', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/priority',
    body: { key: 'ZZZ-1', priority: 'high' },
  })
  assert.equal(response.status, 404)
  assert.match(response.body.error, /no project declares ZZZ-1/)
  assert.equal(touched, 0)
})

test('a priority the project does not map answers 400 without touching the tracker', async (t) => {
  let touched = 0
  const { dir, handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })
  // Loading edge case: `low` is declared but mapped to `null`.
  await writeFile(join(dir, 'missions', 'projects.yml'), NULL_PRIORITY_PROJECTS)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/priority',
    body: { key: 'MIS-110', priority: 'low' },
  })
  assert.equal(response.status, 400)
  assert.match(response.body.error, /priority low has no tracker value for mis/)
  assert.equal(touched, 0)
})

test('GET is refused on the priority route', async (t) => {
  const { handler } = await mountBlocked(t, async () => trackerResponse({}))

  const response = await call(handler, { method: 'GET', path: '/missions/api/priority' })

  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'POST')
  assert.match(response.body.error, /method not allowed/)
})

test('a tracker refusal on priority becomes an upstream error', async (t) => {
  const { handler } = await mountBlocked(t, async () => trackerResponse({ message: 'Bad credentials' }, { status: 401 }))

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/priority',
    body: { key: 'MIS-110', priority: 'low' },
  })

  assert.equal(response.status, 502)
  assert.match(response.body.error, /GitHub token missing or invalid/)
})

/** The same project, without a points prefix: the size then has no native form. */
const NULL_POINTS_PROJECTS = BLOCKED_PROJECTS.replace('      points: "sp:"\n', '')

/** A Jira project that declares its story points field, next to the canonical table. */
const JIRA_POINTS_PROJECTS = `canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: ex
    name: Example board
    reference: EX
    tracker: jira
    jira:
      site: https://example.atlassian.net
      cloud_id: cloud-1
      email: me@example.test
      story_points_field: customfield_10032
    map:
      states:
        to-refine: To Do
        ready: Ready
        in-progress: In Progress
        in-review: In Review
      types:
        bug: Bug
        story: Story
      priorities:
        urgent: Highest
        high: High
        normal: Medium
        low: Low
projects:
  - id: alpha
    name: Alpha
    repo: ~/projects/alpha
`

test('POST points sets the size label and returns the native form', async (t) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${decodeURIComponent(String(url))}`)
    // The issue already carried a size: the route replaces it.
    if ((init.method ?? 'GET') === 'GET') return trackerResponse({ labels: [{ name: 'ready' }, { name: 'sp:8' }] })
    return trackerResponse({})
  }
  const { handler } = await mountBlocked(t, fetchImpl)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/points',
    body: { key: 'MIS-110', points: 5 },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { key: 'MIS-110', value: 'sp:5', points: 5, project: null })
  assert.deepEqual(calls, [
    'GET https://api.github.com/repos/daedalforge/missions/issues/110',
    'DELETE https://api.github.com/repos/daedalforge/missions/issues/110/labels/sp:8',
    'POST https://api.github.com/repos/daedalforge/missions/issues/110/labels',
  ])
})

test('POST points on Jira writes the project field, only once', async (t) => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ?? null })
    return trackerResponse(undefined, { status: 204 })
  }
  const { dir, handler } = await mountBlocked(t, fetchImpl)
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_POINTS_PROJECTS)
  const before = { token: process.env.JIRA_API_TOKEN, email: process.env.JIRA_EMAIL }
  process.env.JIRA_API_TOKEN = 'test-jira-token'
  process.env.JIRA_EMAIL = 'me@example.test'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/points',
      body: { key: 'EX-7', points: 3 },
    })

    assert.equal(response.status, 200)
    assert.deepEqual(response.body, { key: 'EX-7', field: 'customfield_10032', points: 3, project: null })
    assert.deepEqual(calls.map((entry) => `${entry.method} ${entry.url}`), [
      'PUT https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/EX-7',
    ])
    assert.deepEqual(JSON.parse(calls[0].body), { fields: { customfield_10032: 3 } })
  } finally {
    if (before.token === undefined) delete process.env.JIRA_API_TOKEN
    else process.env.JIRA_API_TOKEN = before.token
    if (before.email === undefined) delete process.env.JIRA_EMAIL
    else process.env.JIRA_EMAIL = before.email
  }
})

test('POST points accepts the half point on GitHub as on Jira', async (t) => {
  const githubCalls = []
  const jiraCalls = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.includes('atlassian')) {
      jiraCalls.push({ url: target, method: init.method ?? 'GET', body: init.body ?? null })
      return trackerResponse(undefined, { status: 204 })
    }
    githubCalls.push(`${init.method ?? 'GET'} ${decodeURIComponent(target)}`)
    // The issue already carried `sp:3`: the half point replaces it.
    if ((init.method ?? 'GET') === 'GET') return trackerResponse({ labels: [{ name: 'ready' }, { name: 'sp:3' }] })
    return trackerResponse({})
  }
  const { dir, handler } = await mountBlocked(t, fetchImpl)

  const github = await call(handler, {
    method: 'POST',
    path: '/missions/api/points',
    body: { key: 'MIS-110', points: 0.5 },
  })

  assert.equal(github.status, 200)
  assert.deepEqual(github.body, { key: 'MIS-110', value: 'sp:0.5', points: 0.5, project: null })
  assert.deepEqual(githubCalls, [
    'GET https://api.github.com/repos/daedalforge/missions/issues/110',
    'DELETE https://api.github.com/repos/daedalforge/missions/issues/110/labels/sp:3',
    'POST https://api.github.com/repos/daedalforge/missions/issues/110/labels',
  ])

  // Jira: the same half point, on the field the project declares.
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_POINTS_PROJECTS)
  const before = { token: process.env.JIRA_API_TOKEN, email: process.env.JIRA_EMAIL }
  process.env.JIRA_API_TOKEN = 'test-jira-token'
  process.env.JIRA_EMAIL = 'me@example.test'
  try {
    const jira = await call(handler, {
      method: 'POST',
      path: '/missions/api/points',
      body: { key: 'EX-7', points: 0.5 },
    })

    assert.equal(jira.status, 200)
    assert.deepEqual(jira.body, { key: 'EX-7', field: 'customfield_10032', points: 0.5, project: null })
    assert.deepEqual(jiraCalls.map((entry) => `${entry.method} ${entry.url}`), [
      'PUT https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/EX-7',
    ])
    assert.deepEqual(JSON.parse(jiraCalls[0].body), { fields: { customfield_10032: 0.5 } })
  } finally {
    if (before.token === undefined) delete process.env.JIRA_API_TOKEN
    else process.env.JIRA_API_TOKEN = before.token
    if (before.email === undefined) delete process.env.JIRA_EMAIL
    else process.env.JIRA_EMAIL = before.email
  }
})

test('POST points refuses an absent key before any tracker call', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const response = await call(handler, { method: 'POST', path: '/missions/api/points', body: { points: 5 } })

  assert.equal(response.status, 400)
  assert.match(response.body.error, /key is missing/)
  assert.equal(touched, 0)
})

test('POST points refuses an absent or out-of-scale size before any call', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const missing = await call(handler, { method: 'POST', path: '/missions/api/points', body: { key: 'MIS-110' } })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /points is missing/)

  for (const points of [0, 1.5, 0.25, 4, 13.5, -2, 'five', '']) {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/points',
      body: { key: 'MIS-110', points },
    })
    assert.equal(response.status, 400, `the size ${JSON.stringify(points)} is refused`)
    assert.match(response.body.error, /points/)
  }
  assert.equal(touched, 0)
})

test('POST points refuses a key nobody declares', async (t) => {
  let touched = 0
  const { handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/points',
    body: { key: 'ZZZ-1', points: 3 },
  })

  assert.equal(response.status, 404)
  assert.match(response.body.error, /no project declares ZZZ-1/)
  assert.equal(touched, 0)
})

test('POST points refuses a project whose size has no native form', async (t) => {
  let touched = 0
  const { dir, handler } = await mountBlocked(t, async () => {
    touched += 1
    return trackerResponse({})
  })
  await writeFile(join(dir, 'missions', 'projects.yml'), NULL_POINTS_PROJECTS)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/points',
    body: { key: 'MIS-110', points: 3 },
  })

  assert.equal(response.status, 400)
  assert.match(response.body.error, /points have no tracker value for mis/)
  assert.equal(touched, 0)
})

test('GET is refused on the points route', async (t) => {
  const { handler } = await mountBlocked(t, async () => trackerResponse({}))

  const response = await call(handler, { method: 'GET', path: '/missions/api/points' })

  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'POST')
  assert.match(response.body.error, /method not allowed/)
})

test('a tracker refusal on points becomes an upstream error', async (t) => {
  const { handler } = await mountBlocked(t, async () => trackerResponse({ message: 'Bad credentials' }, { status: 401 }))

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/points',
    body: { key: 'MIS-110', points: 3 },
  })

  assert.equal(response.status, 502)
  assert.match(response.body.error, /GitHub token missing or invalid/)
})

/**
 * A throwaway working folder, with the repositories the scan must find there.
 * A clone carries a `.git` folder, a worktree a `.git` file, and a bare folder
 * carries neither. The git runner is fake: the route is judged on what it sends
 * and what it returns, not on the state of the machine.
 */
async function workspace(t, entries = [{ name: 'alpha' }, { name: 'beta' }]) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-workspace-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const entry of entries) {
    const spec = typeof entry === 'string' ? { name: entry } : entry
    await mkdir(join(dir, spec.name), { recursive: true })
    if (spec.kind === 'worktree') {
      await writeFile(join(dir, spec.name, '.git'), `gitdir: ${join(dir, '.git', 'worktrees', spec.name)}\n`)
    } else if (spec.kind !== 'plain') {
      await mkdir(join(dir, spec.name, '.git'))
    }
  }
  return dir
}

function fakeGitRun(answers = {}) {
  const calls = []
  const run = async (file, args) => {
    const at = args.indexOf('-C')
    const name = args[at + 1].split('/').pop()
    const command = args.slice(at + 2).join(' ')
    calls.push(`${name} ${command}`)
    const entry = answers[`${name} ${command}`]
    if (entry === undefined) throw Object.assign(new Error('unexpected command'), { stderr: '' })
    // A response may be a queue: a gesture that re-reads the state after writing
    // needs two different responses for the same read.
    const answer = Array.isArray(entry) ? entry.shift() : entry
    // An `Error` in response is a git failure: the module reads `stderr`.
    if (answer instanceof Error) throw Object.assign(answer, { stderr: answer.stderr ?? answer.message })
    return { stdout: answer, stderr: '' }
  }
  return { run, calls }
}

const ROUTE_STATUS = '# branch.head main\n# branch.ab +0 -0\n'
const ROUTE_COMMIT = 'a1b2c3d\x1f1794468058\x1fMIS-116: add the repositories tab'

test('GET repositories returns one entry per direct child, worktree included', async (t) => {
  // The framing fixture: 4 folders, 2 clones, 1 worktree, 1 non-git.
  const root = await workspace(t, [
    { name: 'alpha' },
    { name: 'beta' },
    { name: 'gamma', kind: 'worktree' },
    { name: 'plain', kind: 'plain' },
  ])
  const { run, calls } = fakeGitRun({
    'alpha status --porcelain=v2 --branch': ROUTE_STATUS,
    'alpha log -1 --no-decorate --format=%h%x1f%ct%x1f%s': ROUTE_COMMIT,
    'beta status --porcelain=v2 --branch': ROUTE_STATUS,
    'beta log -1 --no-decorate --format=%h%x1f%ct%x1f%s': ROUTE_COMMIT,
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n# branch.ab +0 -0\n',
    'gamma log -1 --no-decorate --format=%h%x1f%ct%x1f%s': ROUTE_COMMIT,
    'gamma worktree list --porcelain': `worktree ${join(root, 'alpha')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const response = await call(handler, { path: '/missions/api/repositories' })

  assert.equal(response.status, 200)
  assert.match(String(response.headers['content-type']), /application\/json/)
  assert.equal(response.headers['cache-control'], 'no-store', 'a scan never comes from the cache')
  assert.equal(response.body.root, root)
  assert.equal(response.body.count, 3, '4 folders, 3 repositories: the bare folder does not become a row')
  assert.ok(Number.isFinite(response.body.durationMs))
  assert.deepEqual(response.body.repositories.map((row) => row.name), ['alpha', 'beta', 'gamma'])
  assert.deepEqual(response.body.repositories.map((row) => row.kind), ['clone', 'clone', 'worktree'])
  assert.equal(response.body.repositories.find((row) => row.name === 'gamma').branch, 'gh-20-hover')
  assert.ok(!response.body.repositories.some((row) => row.name === 'plain'))
  assert.deepEqual(response.body.errors, [])
  const gamma = response.body.repositories.find((row) => row.name === 'gamma')
  assert.deepEqual(gamma.main, { name: 'alpha', path: join(root, 'alpha') }, 'the worktree names its main checkout')
  assert.equal(response.body.repositories.find((row) => row.name === 'alpha').main, null)
  assert.equal(calls.length, 7, 'two commands per repository, one more for the worktree, none for the bare folder')
})

test('GET repositories ignores the root requested by the client', async (t) => {
  const root = await workspace(t, ['alpha'])
  const { run } = fakeGitRun({
    'alpha status --porcelain=v2 --branch': ROUTE_STATUS,
    'alpha log -1 --no-decorate --format=%h%x1f%ct%x1f%s': ROUTE_COMMIT,
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  // The panel does not choose what is read: a root passed as a parameter is
  // ignored, the server's root remains the only one.
  const response = await call(handler, { path: '/missions/api/repositories?root=/etc' })
  assert.equal(response.status, 200)
  assert.equal(response.body.root, root)
})

test('GET repositories/count counts the clones without launching git', async (t) => {
  // The tab badge reads this count at mount: it must cost no git
  // process. The fake runner would throw on the least command, and
  // `calls` proves none was requested.
  const root = await workspace(t, [
    { name: 'alpha' },
    { name: 'beta' },
    { name: 'gamma', kind: 'worktree' },
    { name: 'plain', kind: 'plain' },
  ])
  const { run, calls } = fakeGitRun({})
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const response = await call(handler, { path: '/missions/api/repositories/count' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { count: 2 }, 'the clones only: the worktree and the bare folder do not count')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(calls, [], 'no git command for a count')

  // The server's root remains the only one: `?root=` is ignored.
  const elsewhere = await call(handler, { path: '/missions/api/repositories/count?root=/etc' })
  assert.equal(elsewhere.status, 200)
  assert.deepEqual(elsewhere.body, { count: 2 })

  // A read route, like the others.
  const post = await call(handler, { method: 'POST', path: '/missions/api/repositories/count', body: {} })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET')
})

test('GET repositories/count names an unreadable root', async (t) => {
  const { handler } = await mount(t, { workspaceRoot: join(tmpdir(), 'missions-absente-142') })

  const response = await call(handler, { path: '/missions/api/repositories/count' })
  assert.equal(response.status, 500)
  assert.match(response.body.error, /missions-absente-142/)
})

test('GET repositories/detail reads a repository, refuses a name, an unknown one and a POST', async (t) => {
  const root = await workspace(t, ['alpha'])
  // A folder without `.git` is not a repository: this is the route's 404.
  await mkdir(join(root, 'plain'))
  const { run } = fakeGitRun({
    'alpha status --porcelain=v2 --branch': ROUTE_STATUS,
    'alpha remote get-url origin': 'https://github.com/daedalforge/missions.git\n',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const ok = await call(handler, { path: '/missions/api/repositories/detail?name=alpha' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.name, 'alpha')
  assert.equal(ok.body.remote, 'https://github.com/daedalforge/missions.git')
  assert.equal('commits' in ok.body, false, 'the detail no longer carries a commits key')

  const missing = await call(handler, { path: '/missions/api/repositories/detail' })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /invalid repository name/)

  const traversal = await call(handler, { path: '/missions/api/repositories/detail?name=..%2F..%2Fetc' })
  assert.equal(traversal.status, 400, 'a name that leaves the root does not pass')

  const unknown = await call(handler, { path: '/missions/api/repositories/detail?name=plain' })
  assert.equal(unknown.status, 404)

  const post = await call(handler, { method: 'POST', path: '/missions/api/repositories', body: {} })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET')
})

test('GET repositories/commits serves a branch page, and refuses the rest', async (t) => {
  const root = await workspace(t, ['alpha'])
  const { run, calls } = fakeGitRun({
    'alpha for-each-ref --format=%(refname:short) refs/heads': 'main\nfeat/a\n',
    'alpha rev-list --count refs/heads/main': '3094\n',
    'alpha log --format=%h%x1f%ct%x1f%s -n 50 --skip=0 refs/heads/main': ROUTE_COMMIT + '\nbc0ffee\x1f1794467060\x1fMIS-114: stack the labels\n',
    'alpha rev-list --count refs/heads/feat/a': '51\n',
    'alpha log --format=%h%x1f%ct%x1f%s -n 50 --skip=50 refs/heads/feat/a': 'd00d1e0\x1f1794460800\x1fMIS-120: end\n',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const page = await call(handler, { path: '/missions/api/repositories/commits?name=alpha' })
  assert.equal(page.status, 200)
  assert.equal(page.body.branch, 'main', 'without a requested branch, main is read')
  assert.deepEqual(page.body.branches, ['main', 'feat/a'])
  assert.equal(page.body.total, 3094)
  assert.equal(page.body.hasMore, true)
  assert.deepEqual(page.body.commits[0], { sha: 'a1b2c3d', date: 1794468058000, subject: 'MIS-116: add the repositories tab' })

  const second = await call(handler, { path: '/missions/api/repositories/commits?name=alpha&branch=feat%2Fa&skip=50' })
  assert.equal(second.status, 200)
  assert.equal(second.body.branch, 'feat/a')
  assert.equal(second.body.hasMore, false)

  const option = await call(handler, { path: '/missions/api/repositories/commits?name=alpha&branch=--all' })
  assert.equal(option.status, 400, 'a branch name is a name, never an option')
  assert.match(option.body.error, /invalid branch name/)

  const unknown = await call(handler, { path: '/missions/api/repositories/commits?name=alpha&branch=feature%2Fzzz' })
  assert.equal(unknown.status, 400)
  assert.match(unknown.body.error, /unknown branch/)

  const skip = await call(handler, { path: '/missions/api/repositories/commits?name=alpha&skip=-3' })
  assert.equal(skip.status, 400)
  assert.equal(calls.some((call) => /--all/.test(call.command)), false, 'the refused name never reaches git')

  const post = await call(handler, { method: 'POST', path: '/missions/api/repositories/commits?name=alpha', body: {} })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET')
})

test('POST repositories/adopt writes once, and refuses everything else', async (t) => {
  const root = await workspace(t, ['alpha', { name: 'gamma', kind: 'worktree' }, { name: 'plain', kind: 'plain' }])
  const { run, calls } = fakeGitRun({
    'gamma worktree list --porcelain': `worktree ${join(root, 'alpha')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n',
    'alpha status --porcelain=v2 --branch': '# branch.head main\n',
    'gamma switch --detach': '',
    'alpha switch gh-20-hover': '',
    [`alpha worktree remove ${join(root, 'gamma')}`]: '',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const ok = await call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: { name: 'gamma' } })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, {
    ok: true,
    source: 'gamma',
    branch: 'gh-20-hover',
    main: { name: 'alpha', path: join(root, 'alpha') },
    removed: true,
    reason: null,
  })
  assert.equal(ok.headers['cache-control'], 'no-store', 'the response of a gesture does not come from the cache')

  // The route accepts only a POST: reading it is not a gesture.
  const get = await call(handler, { path: '/missions/api/repositories/adopt' })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')

  // A missing name, a folder without `.git`, a name that leaves the root.
  const missing = await call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: {} })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /invalid repository name/)
  const plain = await call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: { name: 'plain' } })
  assert.equal(plain.status, 404)
  const traversal = await call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: { name: '../etc' } })
  assert.equal(traversal.status, 400)
  assert.equal(calls.filter((line) => line.includes(' switch ')).length, 2, 'a single gesture: two switches, not four')
})

test('POST repositories/remove removes a worktree folder, without touching its branch', async (t) => {
  const root = await workspace(t, ['alpha', { name: 'gamma', kind: 'worktree' }])
  const { run, calls } = fakeGitRun({
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n',
    'gamma status --porcelain --ignored=matching': '',
    [`gamma worktree remove ${join(root, 'gamma')}`]: '',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  // A single gesture: `git worktree remove`, without `--force` and without a branch.
  const ok = await call(handler, { method: 'POST', path: '/missions/api/repositories/remove', body: { name: 'gamma' } })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, { name: 'gamma', removed: true })
  assert.equal(ok.headers['cache-control'], 'no-store', 'the response of a gesture does not come from the cache')
  assert.deepEqual(calls, ['gamma status --porcelain=v2 --branch', 'gamma status --porcelain --ignored=matching', `gamma worktree remove ${join(root, 'gamma')}`])

  // The route accepts only a POST: reading it is not a gesture.
  const get = await call(handler, { path: '/missions/api/repositories/remove' })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')

  // A missing name, a clone, a name that leaves the root.
  const missing = await call(handler, { method: 'POST', path: '/missions/api/repositories/remove', body: {} })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /invalid repository name/)
  const clone = await call(handler, { method: 'POST', path: '/missions/api/repositories/remove', body: { name: 'alpha' } })
  assert.equal(clone.status, 400)
  assert.match(clone.body.error, /alpha is not a worktree/)
  const unknown = await call(handler, { method: 'POST', path: '/missions/api/repositories/remove', body: { name: 'ghost' } })
  assert.equal(unknown.status, 404)
  const traversal = await call(handler, { method: 'POST', path: '/missions/api/repositories/remove', body: { name: '../etc' } })
  assert.equal(traversal.status, 400)
})

test('POST repositories/remove returns the worktree refusal, then accepts consented ignored entries', async (t) => {
  const root = await workspace(t, ['alpha', { name: 'gamma', kind: 'worktree' }])
  const { run, calls } = fakeGitRun({
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n1 .M N... 100644 100644 100644 aaa bbb README.md\n',
    'gamma status --porcelain': ' M README.md\n',
    'gamma status --porcelain --ignored=matching': '',
    [`gamma worktree remove ${join(root, 'gamma')}`]: '',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const refused = await call(handler, { method: 'POST', path: '/missions/api/repositories/remove', body: { name: 'gamma' } })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.side, 'worktree')
  assert.deepEqual(refused.body.files, ['README.md'])
  assert.equal(refused.body.error, 'the worktree gamma has uncommitted changes (one file: README.md) — commit or stash them first')
  assert.equal(calls.some((line) => /worktree remove/.test(line)), false, 'a refusal does not write')

  // A clean worktree but loaded with an ignored folder: the route names it and
  // waits for `acceptIgnored` before removing it along with the folder.
  const dirty = fakeGitRun({
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n',
    'gamma status --porcelain --ignored=matching': '!! node_modules/\n',
    [`gamma worktree remove ${join(root, 'gamma')}`]: '',
  })
  const second = await mount(t, { workspaceRoot: root, runGit: dirty.run })
  const ignored = await call(second.handler, { method: 'POST', path: '/missions/api/repositories/remove', body: { name: 'gamma' } })
  assert.equal(ignored.status, 409)
  assert.equal(ignored.body.side, 'worktree')
  assert.equal(ignored.body.ignored, true)
  assert.deepEqual(ignored.body.files, ['node_modules'])
  assert.match(ignored.body.error, /^the worktree gamma holds 1 ignored entry \(node_modules\)/)

  const consented = await call(second.handler, {
    method: 'POST',
    path: '/missions/api/repositories/remove',
    body: { name: 'gamma', acceptIgnored: true },
  })
  assert.equal(consented.status, 200)
  assert.deepEqual(consented.body, { name: 'gamma', removed: true })
})

test('POST repositories/adopt returns the state refusal, with its side and its files', async (t) => {
  const root = await workspace(t, ['alpha', { name: 'gamma', kind: 'worktree' }])
  const { run, calls } = fakeGitRun({
    'gamma worktree list --porcelain': `worktree ${join(root, 'alpha')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n',
    'alpha status --porcelain=v2 --branch': '# branch.head main\n1 .M N... 100644 100644 100644 aaa bbb yarn.lock\n',
    'alpha status --porcelain': ' M yarn.lock\n',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const refused = await call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: { name: 'gamma' } })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.side, 'main')
  assert.deepEqual(refused.body.files, ['yarn.lock'])
  assert.equal(refused.body.error, 'alpha has uncommitted changes (one file: yarn.lock) — commit or stash them first')
  assert.equal(calls.some((line) => line.includes(' switch ')), false, 'a refusal does not write')
})

test('POST repositories/push sends a worktree branch, and refuses everything else', async (t) => {
  const root = await workspace(t, ['alpha', { name: 'gamma', kind: 'worktree' }])
  const { run, calls } = fakeGitRun({
    'gamma status --porcelain=v2 --branch': [
      '# branch.head gh-20-hover\n',
      '# branch.head gh-20-hover\n# branch.upstream origin/gh-20-hover\n# branch.ab +0 -0\n',
    ],
    'gamma remote get-url origin': 'git@github.com:daedalforge/missions.git\n',
    'gamma push --set-upstream origin gh-20-hover': '',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  // A never-pushed worktree: the host sets `origin` as upstream, then re-reads.
  const ok = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'gamma' } })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, {
    ok: true,
    pushed: true,
    forced: false,
    name: 'gamma',
    branch: 'gh-20-hover',
    upstream: 'origin/gh-20-hover',
    ahead: 0,
    behind: 0,
  })
  assert.equal(ok.headers['cache-control'], 'no-store', 'the response of a gesture does not come from the cache')
  assert.deepEqual(calls, [
    'gamma status --porcelain=v2 --branch',
    'gamma remote get-url origin',
    'gamma push --set-upstream origin gh-20-hover',
    'gamma status --porcelain=v2 --branch',
  ])

  // The route accepts only a POST: reading it is not a gesture.
  const get = await call(handler, { path: '/missions/api/repositories/push' })
  assert.equal(get.status, 405)
  assert.equal(get.headers.allow, 'POST')

  // A missing name, a name that leaves the root, an unknown repository, a clone.
  const missing = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: {} })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /invalid repository name/)
  const traversal = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: '../etc' } })
  assert.equal(traversal.status, 400)
  const unknown = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'ghost' } })
  assert.equal(unknown.status, 404)
  const clone = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'alpha' } })
  assert.equal(clone.status, 400)
  assert.equal(clone.body.error, 'alpha is not a worktree: it has no branch to push')
  assert.equal(calls.filter((line) => line.startsWith('gamma push') || line.startsWith('alpha push')).length, 1, 'a single send, the one of the worktree')
})

test('POST repositories/push returns an up-to-date branch without a send', async (t) => {
  const root = await workspace(t, [{ name: 'gamma', kind: 'worktree' }])
  const { run, calls } = fakeGitRun({
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n# branch.upstream origin/gh-20-hover\n# branch.ab +0 -0\n',
    'gamma for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/gh-20-hover\n',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const ok = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'gamma' } })

  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, {
    ok: true,
    pushed: false,
    upToDate: true,
    name: 'gamma',
    branch: 'gh-20-hover',
    upstream: 'origin/gh-20-hover',
    behind: 0,
  }, 'the state is enough: the route pays no send process')
  assert.deepEqual(calls, [
    'gamma status --porcelain=v2 --branch',
    'gamma for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover',
  ], 'zero push calls: the upstream is read, nothing is written')
})

test('POST repositories/push names the state that blocks it, and writes nothing', async (t) => {
  const root = await workspace(t, [{ name: 'gamma', kind: 'worktree' }])
  const refused = async (answers) => {
    const { run, calls } = fakeGitRun(answers)
    const { handler } = await mount(t, { workspaceRoot: root, runGit: run })
    const response = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'gamma' } })
    return { response, calls }
  }

  // A detached HEAD has no branch to send: the route refuses before git.
  const detached = await refused({ 'gamma status --porcelain=v2 --branch': '# branch.head (detached)\n' })
  assert.equal(detached.response.status, 409)
  assert.equal(detached.response.body.error, 'the worktree gamma is detached: there is no branch to push')
  assert.deepEqual(detached.calls, ['gamma status --porcelain=v2 --branch'], 'no send for a detached worktree')

  // A worktree without `origin` or upstream has no remote to go to.
  const withoutOrigin = await refused({
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n',
    'gamma remote get-url origin': Object.assign(new Error('absent'), { stderr: "fatal: No such remote 'origin'\n" }),
  })
  assert.equal(withoutOrigin.response.status, 409)
  assert.equal(withoutOrigin.response.body.error, 'the worktree gamma has no origin remote to push to')
  assert.equal(withoutOrigin.calls.some((line) => line.startsWith('gamma push')), false)

  // A state git cannot read is not a refusal of the machine: 502.
  const unreadable = await refused({
    'gamma status --porcelain=v2 --branch': Object.assign(new Error('broken'), { stderr: 'fatal: not a git repository\n' }),

  })
  assert.equal(unreadable.response.status, 502)
  assert.equal(unreadable.response.body.error, 'git cannot read gamma')
  assert.deepEqual(unreadable.calls, ['gamma status --porcelain=v2 --branch'])

  // A git refusal keeps its last line, and the route returns it as is.
  const refusedPush = await refused({
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n# branch.upstream origin/gh-20-hover\n# branch.ab +2 -0\n',
    'gamma for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': 'origin\0refs/heads/gh-20-hover\n',
    'gamma push --force-with-lease origin gh-20-hover:refs/heads/gh-20-hover': Object.assign(new Error('refusal'), {
      stderr: 'fatal: [rejected] gh-20-hover -> gh-20-hover (stale info)\nfatal: failed to push some refs\n',
    }),
  })
  assert.equal(refusedPush.response.status, 502)
  assert.equal(refusedPush.response.body.error, 'failed to push some refs')
  assert.deepEqual(refusedPush.calls, [
    'gamma status --porcelain=v2 --branch',
    'gamma for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover',
    'gamma push --force-with-lease origin gh-20-hover:refs/heads/gh-20-hover',
  ])
})

test('POST repositories/push never pushes main, nor a branch that tracks main', async (t) => {
  const root = await workspace(t, [{ name: 'gamma', kind: 'worktree' }])
  const { run, calls } = fakeGitRun({
    'gamma status --porcelain=v2 --branch': [
      '# branch.head main\n',
      '# branch.head gh-20-hover\n# branch.upstream origin/main\n# branch.ab +1 -0\n',
      // Nothing to send, but the upstream targets main: refusal before the "up to date" answer.
      '# branch.head gh-20-hover\n# branch.upstream origin/main\n# branch.ab +0 -0\n',
    ],
    'gamma for-each-ref --format=%(upstream:remotename)%00%(upstream:remoteref) refs/heads/gh-20-hover': [
      'origin\0refs/heads/main\n',
      'origin\0refs/heads/main\n',
    ],
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const onMain = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'gamma' } })
  assert.equal(onMain.status, 409)
  assert.equal(onMain.body.error, 'the worktree gamma is on main: the panel never pushes main')

  const upstreamMain = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'gamma' } })
  assert.equal(upstreamMain.status, 409)
  assert.equal(upstreamMain.body.error, 'the branch of gamma (gh-20-hover) tracks origin/main, which is main: the panel never pushes main')

  const upstreamMainUpToDate = await call(handler, { method: 'POST', path: '/missions/api/repositories/push', body: { name: 'gamma' } })
  assert.equal(upstreamMainUpToDate.status, 409)
  assert.equal(upstreamMainUpToDate.body.error, 'the branch of gamma (gh-20-hover) tracks origin/main, which is main: the panel never pushes main')

  assert.equal(calls.some((line) => line.startsWith('gamma push')), false, 'no send to main')
})

test('GET repositories/tree no longer exists: the route answers 404', async (t) => {
  const root = await workspace(t, ['alpha'])
  const { run } = fakeGitRun({})
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const response = await call(handler, { path: '/missions/api/repositories/tree?name=alpha' })
  assert.equal(response.status, 404)
  assert.deepEqual(response.body, { error: 'unknown route' })
})

test('an unreadable root is a server error, not a 404', async (t) => {
  const { handler } = await mount(t, { workspaceRoot: join(tmpdir(), 'missions-absente-116') })

  const response = await call(handler, { path: '/missions/api/repositories' })
  assert.equal(response.status, 500)
  assert.match(response.body.error, /missions-absente-116/)
})

test('the repository routes refuse a non-local request', async (t) => {
  const root = await workspace(t, ['alpha'])
  const { run } = fakeGitRun({})
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  for (const path of [
    '/missions/api/repositories',
    '/missions/api/repositories/count',
    '/missions/api/repositories/detail?name=alpha',
    '/missions/api/repositories/commits?name=alpha',
  ]) {
    const response = await call(handler, { path, remoteAddress: '10.0.0.7' })
    assert.equal(response.status, 403, path)
  }
})

/**
 * The local closure: a key in, a proof read from the tracker, git gestures out.
 * The fake runner records everything: a refusal must have sent it no writing
 * verb.
 */
const LOCAL_CLOSE = { tip: 'a'.repeat(40), base: 'b'.repeat(40), merge: 'c'.repeat(40) }

function closeProjects(repo) {
  return `canonical:
  states: [to-refine, ready, in-progress, in-review, ready-for-prod]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
        ready-for-prod: ready-for-prod
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ${repo}
`
}

async function mountClose(t, { fetchImpl } = {}) {
  // The runner is installed afterwards: its answers depend on the paths this
  // mount creates, while the handler is already built.
  const runner = { fn: async () => { throw new Error('git runner not installed') } }
  const mounted = await mount(t, {
    runGit: (...args) => runner.fn(...args),
    fetchImpl,
    githubToken: 'test-token',
  })
  const repo = join(mounted.dir, 'repo')
  const worktree = join(mounted.dir, 'wt')
  await mkdir(join(repo, '.git'), { recursive: true })
  await mkdir(worktree, { recursive: true })
  await mkdir(join(mounted.dir, 'missions', 'MIS-136'), { recursive: true })
  await writeFile(join(mounted.dir, 'missions', 'projects.yml'), closeProjects(repo))
  await writeFile(
    join(mounted.dir, 'missions', 'MIS-136', MISSION_FILE),
    'key: MIS-136\nproject: missions\nbranch: feat/mis-136\nbase: main\n',
  )
  await writeFile(join(repo, '.git', 'machete'), 'main\n  feat/mis-136\n    fix/one\n')
  return { ...mounted, repo, worktree, useRun: (run) => { runner.fn = run } }
}

function closeTracker({ labels = ['ready-for-prod'] } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' })
    if (String(url).includes('/pulls')) {
      return trackerResponse([
        {
          number: 7,
          html_url: 'https://github.com/daedalforge/missions/pull/7',
          merged_at: '2026-11-12T10:00:00Z',
          merge_commit_sha: LOCAL_CLOSE.merge,
          // The squash shape: the PR's head is the local tip, and neither is on
          // `main` — only the merge commit is.
          head: { ref: 'feat/mis-136', sha: LOCAL_CLOSE.tip },
          base: { ref: 'main' },
        },
      ])
    }
    return trackerResponse({ number: 136, title: 'Close the local cleanly', state: 'open', labels: labels.map((name) => ({ name })) })
  }
  return { fetchImpl, calls }
}

test('POST local-close closes the checkout after the tracker proof', async (t) => {
  const tracker = closeTracker()
  const { dir, handler, repo, worktree, useRun } = await mountClose(t, { fetchImpl: tracker.fetchImpl })
  const { run, calls } = fakeGitRun({
    'repo rev-parse --git-common-dir': '.git',
    'repo rev-parse --verify --quiet refs/heads/feat/mis-136': LOCAL_CLOSE.tip,
    'repo rev-parse --verify --quiet origin/main': LOCAL_CLOSE.base,
    'repo worktree list --porcelain': [
      `worktree ${repo}`,
      `HEAD ${LOCAL_CLOSE.tip}`,
      'branch refs/heads/feat/mis-136',
      '',
      `worktree ${worktree}`,
      `HEAD ${LOCAL_CLOSE.tip}`,
      'branch refs/heads/feat/mis-136',
      '',
    ].join('\n'),
    'repo status --porcelain': '',
    'wt status --porcelain': '',
    [`repo merge-base --is-ancestor ${LOCAL_CLOSE.tip} ${LOCAL_CLOSE.tip}`]: '',
    [`repo rev-list --first-parent ${LOCAL_CLOSE.tip}..${LOCAL_CLOSE.tip}`]: '',
    [`repo merge-base --is-ancestor ${LOCAL_CLOSE.merge} origin/main`]: '',
    'repo fetch origin main': '',
    [`repo worktree remove ${worktree}`]: '',
    'repo checkout main': '',
    'repo merge --ff-only origin/main': '',
    'repo rev-parse HEAD': LOCAL_CLOSE.base,
    'repo branch -D feat/mis-136': '',
  })
  useRun(run)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/local-close',
    body: { key: 'MIS-136', project: 'missions' },
  })

  assert.equal(response.status, 200)
  assert.equal(response.body.branch, 'feat/mis-136')
  assert.equal(response.body.base, 'main')
  assert.deepEqual(response.body.worktreesRemoved, [worktree])
  assert.equal(response.body.branchRemoved, true)
  assert.equal(response.body.macheteUpdated, true)

  assert.equal(await readFile(join(repo, '.git', 'machete'), 'utf8'), 'main\n  fix/one\n')
  const journal = await readFile(join(dir, 'missions', 'MIS-136', 'journal.md'), 'utf8')
  assert.match(journal, /^# Journal — MIS-136/)
  assert.match(journal, /## \d{4}-\d{2}-\d{2} — Cl\u00f4ture/)
  assert.match(journal, /PR : #7/)

  assert.equal(tracker.calls.length, 2, 'two GETs, no tracker write')
  assert.deepEqual(tracker.calls.map((c) => c.method), ['GET', 'GET'])
  const commands = calls.join('\n')
  assert.ok(commands.indexOf('repo fetch origin main') < commands.indexOf('repo worktree remove'))
  assert.ok(commands.indexOf('repo worktree remove') < commands.indexOf('repo branch -D feat/mis-136'))
})

test('POST local-close proves each pair of a split mission and journals each PR', async (t) => {
  const tip1 = '1'.repeat(40)
  const merge2 = '9'.repeat(40)
  const trackerCalls = []
  const fetchImpl = async (url) => {
    trackerCalls.push(String(url))
    if (String(url).includes('/pulls')) {
      return trackerResponse([
        {
          number: 7,
          html_url: 'https://github.com/daedalforge/missions/pull/7',
          merged_at: '2026-11-12T10:00:00Z',
          merge_commit_sha: LOCAL_CLOSE.merge,
          head: { ref: 'feat/mis-136-p1', sha: tip1 },
          base: { ref: 'main' },
        },
        {
          number: 8,
          html_url: 'https://github.com/daedalforge/missions/pull/8',
          merged_at: '2026-11-13T10:00:00Z',
          merge_commit_sha: merge2,
          head: { ref: 'feat/mis-136', sha: LOCAL_CLOSE.tip },
          base: { ref: 'feat/mis-136-p1' },
        },
      ])
    }
    return trackerResponse({
      number: 136,
      title: 'Close the local cleanly',
      state: 'open',
      labels: [{ name: 'ready-for-prod' }],
    })
  }
  const { dir, handler, repo, worktree, useRun } = await mountClose(t, { fetchImpl })
  await writeFile(
    join(dir, 'missions', 'MIS-136', MISSION_FILE),
    [
      'key: MIS-136',
      'project: missions',
      'branches:',
      '  - branch: feat/mis-136-p1',
      '    base: main',
      '  - branch: feat/mis-136',
      '    base: feat/mis-136-p1',
      '',
    ].join('\n'),
  )

  const { run, calls } = fakeGitRun({
    'repo rev-parse --git-common-dir': '.git',
    'repo rev-parse --verify --quiet refs/heads/feat/mis-136-p1': tip1,
    'repo rev-parse --verify --quiet refs/heads/feat/mis-136': LOCAL_CLOSE.tip,
    'repo rev-parse --verify --quiet origin/main': LOCAL_CLOSE.base,
    'repo worktree list --porcelain': [
      `worktree ${repo}`,
      `HEAD ${LOCAL_CLOSE.tip}`,
      'branch refs/heads/feat/mis-136',
      '',
      `worktree ${worktree}`,
      `HEAD ${LOCAL_CLOSE.tip}`,
      'branch refs/heads/feat/mis-136',
      '',
    ].join('\n'),
    'repo status --porcelain': '',
    'wt status --porcelain': '',
    [`repo merge-base --is-ancestor ${tip1} ${tip1}`]: '',
    [`repo rev-list --first-parent ${tip1}..${tip1}`]: '',
    [`repo merge-base --is-ancestor ${LOCAL_CLOSE.tip} ${LOCAL_CLOSE.tip}`]: '',
    [`repo rev-list --first-parent ${LOCAL_CLOSE.tip}..${LOCAL_CLOSE.tip}`]: '',
    [`repo merge-base --is-ancestor ${LOCAL_CLOSE.merge} origin/main`]: '',
    [`repo merge-base --is-ancestor ${merge2} origin/main`]: '',
    'repo fetch origin main': '',
    [`repo worktree remove ${worktree}`]: '',
    'repo checkout main': '',
    'repo merge --ff-only origin/main': '',
    'repo rev-parse HEAD': LOCAL_CLOSE.base,
    'repo branch -D feat/mis-136-p1': '',
    'repo branch -D feat/mis-136': '',
  })
  useRun(run)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/local-close',
    body: { key: 'MIS-136', project: 'missions' },
  })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body.branchesRemoved, ['feat/mis-136-p1', 'feat/mis-136'])
  assert.equal(response.body.base, 'main', 'the mission base stays the first pair')
  assert.equal(trackerCalls.length, 4, 'two GETs per pair, no tracker write')
  assert.ok(calls.includes('repo branch -D feat/mis-136-p1'))
  assert.ok(calls.includes('repo branch -D feat/mis-136'))
  assert.equal(await readFile(join(repo, '.git', 'machete'), 'utf8'), 'main\n  fix/one\n')

  const journal = await readFile(join(dir, 'missions', 'MIS-136', 'journal.md'), 'utf8')
  assert.equal((journal.match(/^- PR : /gm) ?? []).length, 2, 'one - PR : line per pair')
  assert.match(journal, /- PR : #7 .*base `main`\./)
  assert.match(journal, /- PR : #8 .*base `feat\/mis-136-p1`\./)
})

test('POST local-close refuses by naming the pair whose PR is not merged', async (t) => {
  const tip1 = '1'.repeat(40)
  const fetchImpl = async (url) => {
    if (String(url).includes('/pulls')) {
      return trackerResponse([
        {
          number: 7,
          html_url: 'https://github.com/daedalforge/missions/pull/7',
          merged_at: '2026-11-12T10:00:00Z',
          merge_commit_sha: LOCAL_CLOSE.merge,
          head: { ref: 'feat/mis-136-p1', sha: tip1 },
          base: { ref: 'main' },
        },
        {
          number: 8,
          html_url: 'https://github.com/daedalforge/missions/pull/8',
          merged_at: null,
          merge_commit_sha: null,
          head: { ref: 'feat/mis-136', sha: LOCAL_CLOSE.tip },
          base: { ref: 'feat/mis-136-p1' },
        },
      ])
    }
    return trackerResponse({
      number: 136,
      title: 'Close the local cleanly',
      state: 'open',
      labels: [{ name: 'ready-for-prod' }],
    })
  }
  const { dir, handler, useRun } = await mountClose(t, { fetchImpl })
  await writeFile(
    join(dir, 'missions', 'MIS-136', MISSION_FILE),
    [
      'key: MIS-136',
      'project: missions',
      'branches:',
      '  - branch: feat/mis-136-p1',
      '    base: main',
      '  - branch: feat/mis-136',
      '    base: feat/mis-136-p1',
      '',
    ].join('\n'),
  )
  const { run, calls } = fakeGitRun({})
  useRun(run)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/local-close',
    body: { key: 'MIS-136', project: 'missions' },
  })

  assert.equal(response.status, 409)
  assert.match(response.body.error, /MIS-136 \(feat\/mis-136 on feat\/mis-136-p1\): pull request #8 is not merged/)
  assert.deepEqual(calls, [], 'a refusal runs no git verb')
})

test('POST local-close refuses a work commit hidden behind a sync merge', async (t) => {
  // W never reached the base, M merges `main` on top: looking at the tip alone
  // would accept, the first-parent walk from the PR head sees W.
  const tracker = closeTracker()
  const { handler, repo, worktree, useRun } = await mountClose(t, { fetchImpl: tracker.fetchImpl })
  const work = 'f'.repeat(40)
  const sync = 'd'.repeat(40)
  const { run, calls } = fakeGitRun({
    'repo rev-parse --git-common-dir': '.git',
    'repo rev-parse --verify --quiet refs/heads/feat/mis-136': LOCAL_CLOSE.tip,
    'repo rev-parse --verify --quiet origin/main': LOCAL_CLOSE.base,
    'repo worktree list --porcelain': [
      `worktree ${repo}`,
      `HEAD ${LOCAL_CLOSE.tip}`,
      'branch refs/heads/feat/mis-136',
      '',
      `worktree ${worktree}`,
      `HEAD ${LOCAL_CLOSE.tip}`,
      'branch refs/heads/feat/mis-136',
      '',
    ].join('\n'),
    'repo status --porcelain': '',
    'wt status --porcelain': '',
    [`repo merge-base --is-ancestor ${LOCAL_CLOSE.tip} ${LOCAL_CLOSE.tip}`]: '',
    [`repo rev-list --first-parent ${LOCAL_CLOSE.tip}..${LOCAL_CLOSE.tip}`]: `${LOCAL_CLOSE.tip}\n${work}`,
    [`repo rev-list --parents -n 1 ${LOCAL_CLOSE.tip}`]: `${LOCAL_CLOSE.tip} ${work} ${sync}`,
    [`repo merge-base --is-ancestor ${sync} origin/main`]: '',
    [`repo rev-list --parents -n 1 ${work}`]: `${work} ${LOCAL_CLOSE.tip}`,
  })
  useRun(run)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/local-close',
    body: { key: 'MIS-136', project: 'missions' },
  })

  assert.equal(response.status, 409)
  assert.match(response.body.error, /local commit fffffff is not on origin\/main/)
  const writing = calls.filter((command) =>
    /(branch -D |worktree remove |checkout |merge --ff-only|fetch )/.test(command),
  )
  assert.deepEqual(writing, [], 'a refusal deletes nothing')
  assert.equal(tracker.calls.length, 2)
})

test('POST local-close refuses a mission not ready-for-prod without writing', async (t) => {
  const tracker = closeTracker({ labels: ['in-review'] })
  const { run, calls } = fakeGitRun({})
  const { handler } = await mountClose(t, { runGit: run, fetchImpl: tracker.fetchImpl })

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/local-close',
    body: { key: 'MIS-136', project: 'missions' },
  })

  assert.equal(response.status, 409)
  assert.match(response.body.error, /not ready-for-prod/)
  assert.deepEqual(calls, [], 'no git verb sent')
  assert.deepEqual(tracker.calls.map((c) => c.method), ['GET', 'GET'])
})

test('POST local-close validates the key, the project and the method', async (t) => {
  const tracker = closeTracker()
  const { run } = fakeGitRun({})
  const { handler } = await mountClose(t, { runGit: run, fetchImpl: tracker.fetchImpl })

  const missing = await call(handler, { method: 'POST', path: '/missions/api/local-close', body: {} })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /key is missing/)

  const unknown = await call(handler, { method: 'POST', path: '/missions/api/local-close', body: { key: 'ZZZ-1', project: 'missions' } })
  assert.equal(unknown.status, 404)
  assert.match(unknown.body.error, /no project declares ZZZ-1/)

  const wrongMethod = await call(handler, { path: '/missions/api/local-close' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')
})

// ---------------------------------------------------------------------------
// The usage record: two routes, a local file, never a tracker.

test('GET of the record does not create the file and answers an empty record', async (t) => {
  const usageFile = join(await mkdtemp(join(tmpdir(), 'missions-usage-route-')), 'usage.json')
  const { handler } = await mount(t, { usageFile })

  const response = await call(handler, { path: '/missions/api/usage' })

  assert.equal(response.status, 200)
  assert.equal(response.body.broken, false)
  assert.equal(response.body.startedAt, null)
  assert.deepEqual(response.body.elements, {})
  assert.equal(response.headers['cache-control'], 'no-store')
  await assert.rejects(access(usageFile), { code: 'ENOENT' })
})

test('POST counts a gesture, re-reads it, and calls neither git nor the tracker', async (t) => {
  const calls = []
  const usageDir = await mkdtemp(join(tmpdir(), 'missions-usage-route-'))
  const usageFile = join(usageDir, 'nested', 'usage.json')
  const { handler } = await mount(t, {
    usageFile,
    fetchImpl: async (url) => { calls.push(String(url)); throw new Error('no network call expected') },
    runGit: () => { throw new Error('no git expected') },
  })

  const written = await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'tab.missions' } })
  assert.equal(written.status, 200)
  assert.deepEqual(written.body, { element: 'tab.missions', count: 1 })

  const read = await call(handler, { path: '/missions/api/usage' })
  const entry = read.body.elements['tab.missions']
  assert.equal(entry.count, 1)
  assert.match(entry.lastUsed, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(entry.lastUsed, entry.firstUsed)
  assert.deepEqual(entry.values, {})
  assert.deepEqual(calls, [])

  // The missing folder is created: a first gesture can be the first
  // write under `storages/`.
  await access(join(usageDir, 'nested'))
})

test('POST keeps the detail of a gesture, and two gestures make two', async (t) => {
  const usageFile = join(await mkdtemp(join(tmpdir(), 'missions-usage-route-')), 'usage.json')
  const { handler } = await mount(t, { usageFile })

  await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'filter.state', detail: 'ready' } })
  await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'filter.state', detail: 'ready' } })

  const read = await call(handler, { path: '/missions/api/usage' })
  assert.equal(read.body.elements['filter.state'].count, 2)
  assert.deepEqual(read.body.elements['filter.state'].values, { ready: 2 })
})

test('POST of an unknown identifier answers 400 and writes nothing', async (t) => {
  const usageFile = join(await mkdtemp(join(tmpdir(), 'missions-usage-route-')), 'usage.json')
  const { handler } = await mount(t, { usageFile })

  const response = await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'tab.nope' } })

  assert.equal(response.status, 400)
  assert.match(response.body.error, /unknown element: tab\.nope/)
  await assert.rejects(access(usageFile), { code: 'ENOENT' })
})

test('POST without an element or with an invalid detail answers 400 without writing', async (t) => {
  const usageFile = join(await mkdtemp(join(tmpdir(), 'missions-usage-route-')), 'usage.json')
  const { handler } = await mount(t, { usageFile })

  const missing = await call(handler, { method: 'POST', path: '/missions/api/usage', body: {} })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /element is missing/)

  const notAString = await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'tab.done', detail: 42 } })
  assert.equal(notAString.status, 400)
  assert.match(notAString.body.error, /detail must be a string/)

  const tooLong = await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'tab.done', detail: 'x'.repeat(65) } })
  assert.equal(tooLong.status, 400)
  assert.match(tooLong.body.error, /longer than 64/)

  const control = await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'tab.done', detail: 'bad\u0007detail' } })
  assert.equal(control.status, 400)
  assert.match(control.body.error, /control characters/)

  const empty = await call(handler, { method: 'POST', path: '/missions/api/usage', raw: '' })
  assert.equal(empty.status, 400)
  assert.match(empty.body.error, /empty request body/)

  const invalid = await call(handler, { method: 'POST', path: '/missions/api/usage', raw: '{ not json' })
  assert.equal(invalid.status, 400)
  assert.match(invalid.body.error, /invalid JSON body/)

  await assert.rejects(access(usageFile), { code: 'ENOENT' })
})

test('the usage route refuses other methods and remote origins', async (t) => {
  const usageFile = join(await mkdtemp(join(tmpdir(), 'missions-usage-route-')), 'usage.json')
  const { handler } = await mount(t, { usageFile })

  const refused = await call(handler, { method: 'PUT', path: '/missions/api/usage', body: {} })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET, POST')

  const remote = await call(handler, { path: '/missions/api/usage', remoteAddress: '10.0.0.7' })
  assert.equal(remote.status, 403)
})

test('a broken file reads as broken, then restarts at the next gesture', async (t) => {
  const fetchImpl = async (url) => {
    const href = String(url)
    const json = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) })
    if (href.endsWith('/user')) return json({ login: 'me' })
    return json([{ number: 2, state: 'open', title: 'Open', labels: [{ name: 'ready' }] }])
  }
  const usageFile = join(await mkdtemp(join(tmpdir(), 'missions-usage-route-')), 'usage.json')
  await writeFile(usageFile, 'half a file', 'utf8')
  const { dir, handler } = await mount(t, { usageFile, fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
`)

  const read = await call(handler, { path: '/missions/api/usage' })
  assert.equal(read.status, 200)
  assert.equal(read.body.broken, true)
  assert.deepEqual(read.body.elements, {})

  // The usage record is only a local file: even broken, it does not take the
  // mission list hostage. The list route answers, with its rows.
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const list = await call(handler, { path: '/missions/api/list' })
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.missions.map((mission) => mission.key), ['MIS-2'])
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }

  const written = await call(handler, { method: 'POST', path: '/missions/api/usage', body: { element: 'workflow.step', detail: 'execution' } })
  assert.equal(written.status, 200)
  assert.equal(written.body.count, 1)
  const restarted = await call(handler, { path: '/missions/api/usage' })
  assert.equal(restarted.body.broken, false)
  assert.equal(restarted.body.elements['workflow.step'].count, 1)
  assert.deepEqual(restarted.body.elements['workflow.step'].values, { execution: 1 })
})

/**
 * Archiving, end to end on the host side: the folder of a done mission leaves
 * `missions/` for `missions/archives/`. The test serves a fake tracker: the
 * proof of `done` is read on every call, the done read after the archive asks
 * nothing more since the folder is no longer declared.
 */
async function mountArchive(t, { issue = null, issues = null, closedStatus = 200 } = {}) {
  const closed = issues ?? (issue === null ? [] : [issue])
  const folders = issues ?? [CLOSED_42]
  const calls = []
  const json = (body, status = 200) => trackerResponse(body, { status })
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    if (href.endsWith('/user')) return json({ login: 'me' })
    if (href.includes('state=closed')) {
      if (closedStatus !== 200) return json({ message: 'Bad credentials' }, closedStatus)
      return json(closed)
    }
    return json([])
  }
  const mounted = await mount(t, { fetchImpl })
  await writeFile(join(mounted.dir, 'missions', 'projects.yml'), BLOCKED_PROJECTS)
  for (const closedIssue of folders) {
    const key = `MIS-${closedIssue.number}`
    await mkdir(join(mounted.dir, 'missions', key), { recursive: true })
    await writeFile(
      join(mounted.dir, 'missions', key, MISSION_FILE),
      `key: ${key}\nproject: missions\nbranch: feat/mis-${closedIssue.number}\nbase: main\n`,
    )
    await writeFile(join(mounted.dir, 'missions', key, 'journal.md'), `# Journal — ${key}\n`)
  }
  return { ...mounted, calls }
}

const CLOSED_42 = { number: 42, state: 'closed', title: 'Archive a mission', labels: [] }
const CLOSED_43 = { number: 43, state: 'closed', title: 'Another closed mission', labels: [] }

test('POST /archive moves a done mission and removes it from the done read', async (t) => {
  const { dir, handler } = await mountArchive(t, { issue: CLOSED_42 })
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })

    assert.equal(response.status, 200)
    assert.deepEqual(response.body, {
      archived: 'missions/archives/MIS-42',
      folder: 'MIS-42',
      project: 'missions',
    })
    assert.deepEqual((await readdir(join(dir, 'missions'))).sort(), ['archives', 'projects.yml'])
    assert.equal(
      await readFile(join(dir, 'missions', 'archives', 'MIS-42', 'journal.md'), 'utf8'),
      '# Journal — MIS-42\n',
    )
    assert.equal(
      await readFile(join(dir, 'missions', 'archives', 'MIS-42', MISSION_FILE), 'utf8'),
      'key: MIS-42\nproject: missions\nbranch: feat/mis-42\nbase: main\n',
    )

    const done = await call(handler, { path: '/missions/api/list?done=1' })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body.missions, [])

    // Second send: the folder is no longer declared, nothing is overwritten.
    const again = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })
    assert.equal(again.status, 409)
    assert.match(again.body.error, /no mission folder for MIS-42/)
    assert.equal(
      await readFile(join(dir, 'missions', 'archives', 'MIS-42', 'journal.md'), 'utf8'),
      '# Journal — MIS-42\n',
    )
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

/*
 * The case of a reused key: the archive of a first archiving is still there,
 * reduced to its declaration. The gesture must succeed and move the folder
 * inside — the 409 "already exists" refusal was blocking the panel.
 */
test('POST /archive settles on the existing archive of a re-declared key', async (t) => {
  const { dir, handler } = await mountArchive(t, { issue: CLOSED_42 })
  const declaration = 'key: MIS-42\nproject: missions\nbranch: feat/mis-42\nbase: main\n'
  await mkdir(join(dir, 'missions', 'archives', 'MIS-42'), { recursive: true })
  await writeFile(join(dir, 'missions', 'archives', 'MIS-42', MISSION_FILE), declaration)
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })

    assert.equal(response.status, 200)
    assert.deepEqual(response.body, {
      archived: 'missions/archives/MIS-42',
      folder: 'MIS-42',
      project: 'missions',
    })
    assert.deepEqual((await readdir(join(dir, 'missions'))).sort(), ['archives', 'projects.yml'])
    assert.deepEqual((await readdir(join(dir, 'missions', 'archives', 'MIS-42'))).sort(), [
      'journal.md',
      MISSION_FILE,
    ])
    assert.equal(
      await readFile(join(dir, 'missions', 'archives', 'MIS-42', MISSION_FILE), 'utf8'),
      declaration,
    )

    const done = await call(handler, { path: '/missions/api/list?done=1' })
    assert.equal(done.status, 200)
    assert.deepEqual(done.body.missions, [])
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('an archive refusal moves nothing: method, body, project, folder', async (t) => {
  const { dir, handler } = await mountArchive(t, { issue: CLOSED_42 })

  const wrongMethod = await call(handler, { path: '/missions/api/archive' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')

  const broken = await call(handler, { method: 'POST', path: '/missions/api/archive', raw: '{"key":' })
  assert.equal(broken.status, 400)
  assert.match(broken.body.error, /invalid JSON body/)

  const noKey = await call(handler, { method: 'POST', path: '/missions/api/archive', body: {} })
  assert.equal(noKey.status, 400)
  assert.match(noKey.body.error, /key is missing/)

  const unknownProject = await call(handler, {
    method: 'POST',
    path: '/missions/api/archive',
    body: { key: 'ZZZ-1', project: 'missions' },
  })
  assert.equal(unknownProject.status, 404)
  assert.match(unknownProject.body.error, /no project declares/)

  const unknownMission = await call(handler, {
    method: 'POST',
    path: '/missions/api/archive',
    body: { key: 'MIS-99', project: 'missions' },
  })
  assert.equal(unknownMission.status, 409)
  assert.match(unknownMission.body.error, /no mission folder for MIS-99/)

  assert.deepEqual((await readdir(join(dir, 'missions'))).sort(), ['MIS-42', 'projects.yml'])
  assert.equal(await readFile(join(dir, 'missions', 'MIS-42', 'journal.md'), 'utf8'), '# Journal — MIS-42\n')
})

test('refuses a mission the tracker does not say done', async (t) => {
  const { dir, handler } = await mountArchive(t, { issue: null })
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })
    assert.equal(response.status, 409)
    assert.match(response.body.error, /MIS-42 is not done/)
    assert.deepEqual((await readdir(join(dir, 'missions'))).sort(), ['MIS-42', 'projects.yml'])
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('an already occupied destination is refused without overwriting', async (t) => {
  const { dir, handler } = await mountArchive(t, { issue: CLOSED_42 })
  await mkdir(join(dir, 'missions', 'archives', 'MIS-42'), { recursive: true })
  await writeFile(join(dir, 'missions', 'archives', 'MIS-42', 'journal.md'), 'old\n')
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })
    assert.equal(response.status, 409)
    assert.match(response.body.error, /missions\/archives\/MIS-42 already exists/)
    assert.equal(await readFile(join(dir, 'missions', 'MIS-42', 'journal.md'), 'utf8'), '# Journal — MIS-42\n')
    assert.equal(await readFile(join(dir, 'missions', 'archives', 'MIS-42', 'journal.md'), 'utf8'), 'old\n')
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('an archive refusal does not truncate the Done read', async (t) => {
  const { dir, handler } = await mountArchive(t, { issues: [CLOSED_42, CLOSED_43] })
  await mkdir(join(dir, 'missions', 'archives', 'MIS-42'), { recursive: true })
  await writeFile(join(dir, 'missions', 'archives', 'MIS-42', 'journal.md'), 'old\n')
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const initial = await call(handler, { path: '/missions/api/list?done=1' })
    assert.deepEqual(initial.body.missions.map((mission) => mission.key).sort(), ['MIS-42', 'MIS-43'])

    const refused = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })
    assert.equal(refused.status, 409)
    assert.match(refused.body.error, /missions\/archives\/MIS-42 already exists/)

    // Without refresh: the read must serve all of Done, not the single key read
    // for the proof. The defect left MIS-42 alone here, or an empty list.
    const after = await call(handler, { path: '/missions/api/list?done=1' })
    assert.deepEqual(after.body.missions.map((mission) => mission.key).sort(), ['MIS-42', 'MIS-43'])
    assert.equal(await readFile(join(dir, 'missions', 'MIS-42', 'journal.md'), 'utf8'), '# Journal — MIS-42\n')
    assert.equal(await readFile(join(dir, 'missions', 'archives', 'MIS-42', 'journal.md'), 'utf8'), 'old\n')
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('an internal move failure answers 500 and moves nothing', async (t) => {
  const { dir, handler } = await mountArchive(t, { issue: CLOSED_42 })
  // `missions/archives` is a file: mkdir fails, outside ArchiveError. A
  // defect of the machine reads 500, not 502 (which is a tracker failure).
  await writeFile(join(dir, 'missions', 'archives'), 'not a folder\n')
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })
    assert.equal(response.status, 500)
    assert.match(response.body.error, /EEXIST|file already exists/)
    assert.equal(await readFile(join(dir, 'missions', 'MIS-42', 'journal.md'), 'utf8'), '# Journal — MIS-42\n')
    assert.equal(await readFile(join(dir, 'missions', 'archives'), 'utf8'), 'not a folder\n')
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('a tracker failure answers 502 and moves nothing', async (t) => {
  const { dir, handler } = await mountArchive(t, { closedStatus: 401 })
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive',
      body: { key: 'MIS-42', project: 'missions' },
    })
    assert.equal(response.status, 502)
    assert.match(response.body.error, /done missions: GitHub token missing or invalid/)
    assert.equal(await readFile(join(dir, 'missions', 'MIS-42', 'journal.md'), 'utf8'), '# Journal — MIS-42\n')
    await assert.rejects(readdir(join(dir, 'missions', 'archives')), { code: 'ENOENT' })
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

/**
 * Batch archiving: the keys returned by the Done tab in one request. A refused
 * row does not undo the others; a moved folder stays moved.
 */
test('POST /archive-batch archives the done ones and refuses the others in one response', async (t) => {
  const { dir, handler } = await mountArchive(t, { issues: [CLOSED_42, CLOSED_43] })
  await mkdir(join(dir, 'missions', 'MIS-44'), { recursive: true })
  await writeFile(join(dir, 'missions', 'MIS-44', MISSION_FILE), 'key: MIS-44\nproject: missions\nbranch: feat/mis-44\nbase: main\n')
  await writeFile(join(dir, 'missions', 'MIS-44', 'journal.md'), '# Journal — MIS-44\n')
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive-batch',
      body: {
        keys: ['MIS-42', 'MIS-43', 'MIS-44', 'MIS-99', 'ZZZ-1'],
        projects: { 'MIS-42': 'missions', 'MIS-43': 'missions', 'MIS-44': 'missions', 'MIS-99': 'missions' },
      },
    })

    assert.equal(response.status, 200)
    assert.deepEqual(
      response.body.archived.map((entry) => entry.archived),
      ['missions/archives/MIS-42', 'missions/archives/MIS-43'],
    )
    assert.deepEqual(response.body.refused, [
      { key: 'MIS-44', error: 'MIS-44 is not done' },
      { key: 'MIS-99', error: 'no mission folder for MIS-99' },
      { key: 'ZZZ-1', error: 'no project declares ZZZ-1' },
    ])
    assert.deepEqual((await readdir(join(dir, 'missions'))).sort(), ['MIS-44', 'archives', 'projects.yml'])
    assert.equal(await readFile(join(dir, 'missions', 'MIS-44', 'journal.md'), 'utf8'), '# Journal — MIS-44\n')

    const list = await call(handler, { path: '/missions/api/list?done=1' })
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.missions, [])
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('POST /archive-batch reports the refusal of one row without undoing the others', async (t) => {
  const { dir, handler } = await mountArchive(t, { issues: [CLOSED_42, CLOSED_43] })
  await mkdir(join(dir, 'missions', 'archives', 'MIS-43'), { recursive: true })
  await writeFile(join(dir, 'missions', 'archives', 'MIS-43', 'journal.md'), 'old\n')
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive-batch',
      body: { keys: ['MIS-42', 'MIS-43'], projects: { 'MIS-42': 'missions', 'MIS-43': 'missions' } },
    })

    assert.equal(response.status, 200)
    assert.deepEqual(response.body.archived.map((entry) => entry.key), ['MIS-42'])
    assert.deepEqual(response.body.refused, [
      { key: 'MIS-43', error: 'missions/archives/MIS-43 already exists: journal.md differs' },
    ])
    assert.equal(await readFile(join(dir, 'missions', 'archives', 'MIS-43', 'journal.md'), 'utf8'), 'old\n')
    assert.equal(await readFile(join(dir, 'missions', 'archives', 'MIS-42', 'journal.md'), 'utf8'), '# Journal — MIS-42\n')
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('POST /archive-batch refuses an invalid request before any move', async (t) => {
  const { dir, handler } = await mountArchive(t, { issues: [CLOSED_42] })
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const wrongMethod = await call(handler, { path: '/missions/api/archive-batch' })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.allow, 'POST')

    const broken = await call(handler, { method: 'POST', path: '/missions/api/archive-batch', raw: '{"keys":' })
    assert.equal(broken.status, 400)

    for (const body of [{}, { keys: 'MIS-42' }, { keys: [] }, { keys: ['  '] }]) {
      const invalid = await call(handler, { method: 'POST', path: '/missions/api/archive-batch', body })
      assert.equal(invalid.status, 400)
    }

    assert.deepEqual(await readdir(join(dir, 'missions')), ['MIS-42', 'projects.yml'])
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('POST /archive-batch: a tracker failure answers 502 and moves nothing', async (t) => {
  const { dir, handler } = await mountArchive(t, { issues: [CLOSED_42, CLOSED_43], closedStatus: 401 })
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/archive-batch',
      body: { keys: ['MIS-42', 'MIS-43'], projects: { 'MIS-42': 'missions', 'MIS-43': 'missions' } },
    })

    assert.equal(response.status, 502)
    assert.match(response.body.error, /done missions: GitHub token missing or invalid/)
    assert.deepEqual((await readdir(join(dir, 'missions'))).sort(), ['MIS-42', 'MIS-43', 'projects.yml'])
    await assert.rejects(readdir(join(dir, 'missions', 'archives')), { code: 'ENOENT' })
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('POST repositories/adopt does not delete ignored files without a second yes', async (t) => {
  const root = await workspace(t, ['alpha', { name: 'gamma', kind: 'worktree' }])
  const { run, calls } = fakeGitRun({
    'gamma worktree list --porcelain': `worktree ${join(root, 'alpha')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n',
    'alpha status --porcelain=v2 --branch': '# branch.head main\n',
    'gamma status --porcelain --ignored=matching': '!! node_modules/\n!! .env\n',
    'gamma switch --detach': '',
    'alpha switch gh-20-hover': '',
    [`alpha worktree remove ${join(root, 'gamma')}`]: '',
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const refused = await call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: { name: 'gamma' } })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.ignored, true, 'the body says why the question is asked')
  assert.equal(refused.body.side, 'worktree')
  assert.deepEqual(refused.body.files, ['node_modules', '.env'])
  assert.match(refused.body.error, /holds 2 ignored entries \(node_modules, \.env\)/)
  assert.equal(calls.some((line) => line.includes(' switch ')), false, 'the first refusal writes nothing')

  const accepted = await call(handler, {
    method: 'POST',
    path: '/missions/api/repositories/adopt',
    body: { name: 'gamma', acceptIgnored: true },
  })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.removed, true)
  assert.equal(accepted.body.branch, 'gh-20-hover')
})

test('two POST repositories/adopt do not overlap', async (t) => {
  const root = await workspace(t, ['alpha', { name: 'gamma', kind: 'worktree' }])
  const base = fakeGitRun({
    'gamma worktree list --porcelain': `worktree ${join(root, 'alpha')}\nHEAD 1a2b3c4d\nbranch refs/heads/main\n`,
    'gamma status --porcelain=v2 --branch': '# branch.head gh-20-hover\n',
    'alpha status --porcelain=v2 --branch': '# branch.head main\n',
    'gamma switch --detach': '',
    'alpha switch gh-20-hover': '',
    [`alpha worktree remove ${join(root, 'gamma')}`]: '',
  })
  // Real git takes milliseconds: without a lock, both gestures would read the
  // same state then both write. Overlaps are counted.
  let active = 0
  let peak = 0
  const run = async (file, args) => {
    active += 1
    peak = Math.max(peak, active)
    try {
      await new Promise((resolve) => setTimeout(resolve, 10))
      return await base.run(file, args)
    } finally {
      active -= 1
    }
  }
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  const [first, second] = await Promise.all([
    call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: { name: 'gamma' } }),
    call(handler, { method: 'POST', path: '/missions/api/repositories/adopt', body: { name: 'gamma' } }),
  ])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(peak, 1, 'the second gesture waits for the first to finish')
})

/* Tolgee: the mission diff becomes an XLIFF file in its folder. */

function tolgeeProjects(repo, translations = true) {
  const block = translations
    ? `    translations:
      locales: [fr, en]
      languageFile: locales/{locale}.json
      reference: fr
`
    : ''
  return `canonical:
  states: [to-refine, ready, in-progress, in-review, ready-for-prod]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
        ready-for-prod: ready-for-prod
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ${repo}
${block}`
}

async function mountTolgee(t, {
  source = "const greet = t('greet')\n",
  locales = { fr: { greet: 'Hello' }, en: {} },
  translations = true,
  run = null,
  fetchImpl = undefined,
} = {}) {
  const mounted = await mount(t, {
    runGit: async (command, args) => {
      if (args.includes('show')) {
        const spec = args.at(-1)
        const file = spec.slice(spec.indexOf(':') + 1)
        return { stdout: await readFile(join(mounted.dir, 'repo', file), 'utf8'), stderr: '' }
      }
      return run ? run(command, args) : { stdout: 'src/a.js', stderr: '' }
    },
    fetchImpl,
  })
  const repo = join(mounted.dir, 'repo')
  await mkdir(join(repo, 'src'), { recursive: true })
  await mkdir(join(repo, 'locales'), { recursive: true })
  await writeFile(join(repo, 'src', 'a.js'), source)
  for (const [locale, table] of Object.entries(locales)) {
    await writeFile(join(repo, 'locales', `${locale}.json`), JSON.stringify(table))
  }
  await writeFile(join(mounted.dir, 'missions', 'projects.yml'), tolgeeProjects(repo, translations))
  await mkdir(join(mounted.dir, 'missions', 'MIS-171'), { recursive: true })
  await writeFile(
    join(mounted.dir, 'missions', 'MIS-171', MISSION_FILE),
    'key: MIS-171\nproject: missions\nbranch: feat/mis-171\nbase: main\n',
  )
  return { ...mounted, repo }
}

function postTolgee(handler, key = 'MIS-171') {
  return call(handler, { method: 'POST', path: '/missions/api/tolgee', body: { key, project: 'missions' } })
}

test('POST tolgee writes the mission XLIFF and returns the summary', async (t) => {
  const network = []
  const { dir, handler } = await mountTolgee(t, {
    // No Tolgee access, direct or indirect: the route must ask nothing of the
    // network, not even a token or an observation.
    fetchImpl: async (url) => {
      network.push(String(url))
      throw new Error('network must not be called')
    },
  })

  const response = await postTolgee(handler)

  assert.equal(response.status, 200)
  assert.equal(response.body.project, 'missions')
  assert.equal(response.body.file, 'missions/MIS-171/import-tolgee.xliff')
  assert.deepEqual(response.body.keys.map((entry) => entry.key), ['greet'])
  assert.deepEqual(response.body.keys[0].missing, ['en'])
  assert.deepEqual(response.body.untranslated, [])
  assert.deepEqual(response.body.warnings, [])

  const xliff = await readFile(join(dir, 'missions', 'MIS-171', 'import-tolgee.xliff'), 'utf8')
  assert.match(xliff, /<xliff xmlns="urn:oasis:names:tc:xliff:document:1\.2" version="1\.2">/)
  assert.match(xliff, /<file source-language="fr" target-language="fr" original="MIS-171"/)
  assert.match(xliff, /<trans-unit id="greet" resname="greet">/)
  assert.match(xliff, /<source>Hello<\/source>/)
  assert.match(xliff, /<target>Hello<\/target>/)
  assert.match(xliff, /<note>src\/a\.js:1<\/note>/)
  assert.deepEqual(network, [], 'the route makes no network call')
})

test('POST tolgee without a missing key writes no file', async (t) => {
  const { dir, handler } = await mountTolgee(t, { locales: { fr: { greet: 'Hello' }, en: { greet: 'Hi' } } })

  const response = await postTolgee(handler)

  assert.equal(response.status, 200)
  assert.equal(response.body.file, null)
  assert.deepEqual(response.body.keys, [])
  await assert.rejects(access(join(dir, 'missions', 'MIS-171', 'import-tolgee.xliff')))
})

test('POST tolgee lists a key without a fr value separately, outside the XLIFF', async (t) => {
  const { dir, handler } = await mountTolgee(t, { source: "t('newKey')\n", locales: { fr: {}, en: {} } })

  const response = await postTolgee(handler)

  assert.equal(response.status, 200)
  assert.equal(response.body.file, null)
  assert.deepEqual(response.body.keys, [])
  assert.deepEqual(response.body.untranslated, [{ key: 'newKey', occurrences: ['src/a.js:1'] }])
  await assert.rejects(access(join(dir, 'missions', 'MIS-171', 'import-tolgee.xliff')))
})

test('POST tolgee refuses an empty diff with a sentence', async (t) => {
  const { dir, handler } = await mountTolgee(t, { run: async () => ({ stdout: '' }) })

  const response = await postTolgee(handler)

  assert.equal(response.status, 409)
  assert.equal(response.body.error, 'no changed source file on feat/mis-171 against main')
  await assert.rejects(access(join(dir, 'missions', 'MIS-171', 'import-tolgee.xliff')))
})

test('POST tolgee refuses an absent branch without writing', async (t) => {
  const { dir, handler } = await mountTolgee(t, {
    run: async () => {
      throw Object.assign(new Error('git failed'), { stderr: "fatal: ambiguous argument 'main...feat/mis-171'" })
    },
  })

  const response = await postTolgee(handler)

  assert.equal(response.status, 409)
  assert.match(response.body.error, /^cannot read the diff of feat\/mis-171 against main: fatal: ambiguous argument/)
  await assert.rejects(access(join(dir, 'missions', 'MIS-171', 'import-tolgee.xliff')))
})

test('POST tolgee refuses a project that declares no translations', async (t) => {
  const { handler } = await mountTolgee(t, { translations: false })

  const response = await postTolgee(handler)

  assert.equal(response.status, 409)
  assert.equal(response.body.error, 'missions declares no translations')
})

test('the tolgee route is a POST that asks for a key', async (t) => {
  const { handler } = await mountTolgee(t)

  const read = await call(handler, { method: 'GET', path: '/missions/api/tolgee?key=MIS-171' })
  assert.equal(read.status, 405)
  assert.equal(read.headers.allow, 'POST')

  const empty = await call(handler, { method: 'POST', path: '/missions/api/tolgee', body: {} })
  assert.equal(empty.status, 400)
  assert.match(empty.body.error, /key is missing/)

  const unknown = await postTolgee(handler, 'OTHER-1')
  assert.equal(unknown.status, 404)
  assert.match(unknown.body.error, /no project declares OTHER-1/)
})

test('the mission folder follows the projects file even without configuration', () => {
  // The panel runs without `projectsFile` in its config: the missions root is
  // then the one of the default `projects.yml`. Before, it stayed `undefined`
  // and the Tolgee import answered `Invalid URL`.
  const ctx = { effect: (fn) => fn(), webServer: { register: () => {} } }

  const { projectsFile, branchesDir } = apply(ctx, {})

  assert.ok(projectsFile instanceof URL, 'the default projects file is resolved')
  assert.ok(branchesDir instanceof URL, 'the missions root is always defined')
  assert.equal(branchesDir.href, new URL('./', projectsFile).href, 'the root follows projects.yml')
  assert.match(branchesDir.href, /\/missions\/$/, 'the missions live in missions/')
})

test('GET repositories/summary is an unknown route, the repository scan remains', async (t) => {
  // Given a host mounted on a workspace root.
  const root = await workspace(t, ['alpha'])
  const { run } = fakeGitRun({
    'alpha status --porcelain=v2 --branch': ROUTE_STATUS,
    'alpha log -1 --no-decorate --format=%h%x1f%ct%x1f%s': ROUTE_COMMIT,
  })
  const { handler } = await mount(t, { workspaceRoot: root, runGit: run })

  // When the removed digest and the repository scan are requested.
  const summary = await call(handler, { path: '/missions/api/repositories/summary' })
  const scan = await call(handler, { path: '/missions/api/repositories' })

  // Then the digest answers "unknown route", and the scan stays served.
  assert.equal(summary.status, 404)
  assert.equal(summary.body.error, 'unknown route')
  assert.equal(scan.status, 200)
  assert.deepEqual(scan.body.repositories.map((row) => row.name), ['alpha'])
})

/** The repository playbook, copied into the temporary folder the route reads. */
async function playbookFixture(dir) {
  await cp(join(ROOT, 'test', 'fixtures', 'playbook'), join(dir, 'playbook'), { recursive: true })
}

test('GET playbooks lists the five pages without their text', async (t) => {
  // Given
  const { dir, handler } = await mount(t)
  await playbookFixture(dir)

  // When
  const response = await call(handler, { path: '/missions/api/playbooks' })

  // Then
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.pages.map((page) => page.page), ['framing', 'execution', 'review', 'closure', 'workspace'])
  assert.deepEqual(response.body.pages.map((page) => page.step), ['framing', 'execution', 'review', 'closure', null])
  assert.deepEqual(response.body.pages.map((page) => page.stateLine), [
    { entry: 'to-refine', exit: 'ready' },
    { entry: 'ready', exit: 'in-review' },
    { entry: 'in-review', exit: 'ready-for-prod' },
    { entry: 'ready-for-prod', exit: 'done' },
    { entry: null, exit: null },
  ])
  for (const page of response.body.pages) {
    assert.equal('text' in page, false)
    assert.equal('mtimeMs' in page, false)
    assert.equal('maxLines' in page, false, `${page.page} does not carry the whole projection`)
    assert.equal(page.exists, true)
    assert.match(page.file, /^playbook\/.+\.md$/)
    assert.equal(typeof page.lines, 'number')
    assert.equal(typeof page.title, 'string')
  }
  // The index is not a page, and the list does not serve it.
  assert.ok(response.body.pages.every((page) => !page.file.endsWith('README.md')))

  // Methods other than GET are refused.
  const post = await call(handler, { method: 'POST', path: '/missions/api/playbooks', body: {} })
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET')
})

test('GET playbooks/page returns the text and its version, 400 then 404 otherwise', async (t) => {
  // Given
  const { dir, handler } = await mount(t)
  await playbookFixture(dir)
  const expected = await readFile(join(ROOT, 'test', 'fixtures', 'playbook', 'execution.md'), 'utf8')

  // When
  const response = await call(handler, { path: '/missions/api/playbooks/page?page=execution' })

  // Then
  assert.equal(response.status, 200)
  assert.equal(response.body.text, expected)
  assert.equal(response.body.file, 'playbook/execution.md')
  assert.equal(response.body.step, 'execution')
  assert.match(response.body.title, /^Execution/)
  assert.equal(response.body.mtimeMs, (await stat(join(dir, 'playbook', 'execution.md'))).mtimeMs)
  assert.equal(response.body.maxLines, 200)
  assert.equal(response.body.sections.length, 6)
  assert.ok(response.body.sections.every((section) => section.ok))
  assert.deepEqual(response.body.stateLine, { ok: true, entry: 'ready', exit: 'in-review' })
  assert.deepEqual(response.body.document, { path: 'workflows/execution.md', ok: true })
  assert.match(response.body.html, /<h2 id="before-acting">/)
  assert.match(response.body.html, /<table>/)
  assert.doesNotMatch(response.body.html, /## Before acting/)

  const unknown = await call(handler, { path: '/missions/api/playbooks/page?page=unknown' })
  assert.equal(unknown.status, 400)
  assert.match(unknown.body.error, /unknown playbook page/)

  const index = await call(handler, { path: '/missions/api/playbooks/page?page=README' })
  assert.equal(index.status, 400)

  await rm(join(dir, 'playbook', 'review.md'))
  const missing = await call(handler, { path: '/missions/api/playbooks/page?page=review' })
  assert.equal(missing.status, 404)

  const put = await call(handler, { method: 'PUT', path: '/missions/api/playbooks/page?page=review' })
  assert.equal(put.status, 405)
  assert.equal(put.headers.allow, 'GET, POST')
})

test('POST playbooks/page writes a valid page and refuses a faulty page', async (t) => {
  // Given
  const { dir, handler } = await mount(t)
  await playbookFixture(dir)
  const read = await call(handler, { path: '/missions/api/playbooks/page?page=framing' })
  const changed = `${read.body.text}\nOne more line.\n`

  // When
  const saved = await call(handler, {
    method: 'POST',
    path: '/missions/api/playbooks/page',
    body: { page: 'framing', text: changed, mtimeMs: read.body.mtimeMs },
  })

  // Then
  assert.equal(saved.status, 200)
  assert.equal(saved.body.file, 'playbook/framing.md')
  assert.notEqual(saved.body.mtimeMs, read.body.mtimeMs)
  assert.equal(saved.body.mtimeMs, (await stat(join(dir, 'playbook', 'framing.md'))).mtimeMs)
  assert.equal(saved.body.maxLines, 200)
  assert.equal(saved.body.sections.length, 6)
  assert.deepEqual(saved.body.stateLine, { ok: true, entry: 'to-refine', exit: 'ready' })
  assert.deepEqual(saved.body.document, { path: 'workflows/framing.md', ok: true })
  assert.match(saved.body.html, /<span class="pb-doc-num">01<\/span>/)
  assert.equal(await readFile(join(dir, 'playbook', 'framing.md'), 'utf8'), changed)

  // A stale version rewrites nothing.
  const stale = await call(handler, {
    method: 'POST',
    path: '/missions/api/playbooks/page',
    body: { page: 'framing', text: `${changed}Another.\n`, mtimeMs: read.body.mtimeMs },
  })
  assert.equal(stale.status, 409)
  assert.equal(await readFile(join(dir, 'playbook', 'framing.md'), 'utf8'), changed)

  // A faulty page comes back with the CLI's errors, without touching the file.
  const broken = read.body.text.replace('## Observed traps', '## Traps')
  const refused = await call(handler, {
    method: 'POST',
    path: '/missions/api/playbooks/page',
    body: { page: 'framing', text: broken, mtimeMs: saved.body.mtimeMs },
  })
  assert.equal(refused.status, 400)
  assert.match(refused.body.error, /page invalid/)
  assert.ok(refused.body.errors.some((error) => /missing section/.test(error)))
  assert.equal(await readFile(join(dir, 'playbook', 'framing.md'), 'utf8'), changed)

  // The index stays outside the panel, and no route creates a page.
  const readme = await call(handler, {
    method: 'POST',
    path: '/missions/api/playbooks/page',
    body: { page: 'README', text: '# Index', mtimeMs: Date.now() },
  })
  assert.equal(readme.status, 400)
  const traversal = await call(handler, {
    method: 'POST',
    path: '/missions/api/playbooks/page',
    body: { page: '../../etc/passwd', text: 'x', mtimeMs: Date.now() },
  })
  assert.equal(traversal.status, 400)
})

test('POST /workflows files the local creation under workflows/local/ and the list marks it', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  const created = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows',
    body: { title: 'Local draft', description: 'two\nlines', kind: 'step', local: true },
  })

  assert.equal(created.status, 201)
  assert.equal(created.body.local, true)
  assert.equal(created.body.file, 'workflows/local/model/local-draft.yml')
  assert.equal(created.body.document, 'workflows/local/local-draft.md')
  assert.equal(created.body.entry.local, true)
  assert.match(await readFile(join(dir, 'workflows', 'local', 'model', 'local-draft.yml'), 'utf8'), /description: \|-/)
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'local-draft.md'), 'utf8'), '# Local draft\n\n## What we do\n')
  assert.equal(await readFile(join(dir, 'workflows', 'model', 'local-draft.yml'), 'utf8').catch(() => null), null)

  const list = await call(handler, { path: '/missions/api/workflows' })
  const local = list.body.workflows.find((entry) => entry.workflow === 'local-draft')
  assert.ok(local, 'the list gathers both folders')
  assert.equal(local.local, true)
  assert.equal(local.file, 'workflows/local/model/local-draft.yml')
  assert.equal(local.document, 'workflows/local/local-draft.md')
  assert.ok(list.body.workflows.slice(0, 4).every((entry) => entry.local === false), 'the steps stay versioned')

  const read = await call(handler, { path: '/missions/api/workflows/model?workflow=local-draft' })
  assert.equal(read.status, 200)
  assert.equal(read.body.local, true)
  assert.equal(read.body.file, 'workflows/local/model/local-draft.yml')
  assert.match(read.body.text, /document: workflows\/local\/local-draft\.md/)
})

test('POST /workflows refuses a 281-character description without writing anything', async (t) => {
  // Given: a temporary repository where only the five versioned models exist.
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)

  // When: the creation posts a description one character too long.
  const refused = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows',
    body: { title: 'Description too long', description: 'x'.repeat(281), kind: 'step', local: true },
  })

  // Then: the refusal names the description, and nothing is written in either folder.
  assert.equal(refused.status, 400)
  assert.equal(refused.body.error, 'workflow invalid')
  assert.equal(refused.body.errors[0].field, 'description')
  assert.equal(refused.body.errors[0].code, 'invalid-description')
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'description-too-long.yml'), 'utf8').catch(() => null), null)
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'description-too-long.md'), 'utf8').catch(() => null), null)
  assert.equal(await readFile(join(dir, 'workflows', 'model', 'description-too-long.yml'), 'utf8').catch(() => null), null)
})

test('POST /workflows/model switches a local workflow then brings it back, in one gesture', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  const list = await call(handler, { path: '/missions/api/workflows' })
  const model = bareModel(list.body.workflows[0])

  const moved = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows/model',
    body: { workflow: 'framing', model, local: true },
  })
  assert.equal(moved.status, 200)
  assert.equal(moved.body.local, true)
  assert.equal(moved.body.file, 'workflows/local/model/framing.yml')
  assert.equal(moved.body.entry.local, true)
  assert.match(await readFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'utf8'), /document: workflows\/local\/framing\.md/)
  assert.equal(await readFile(join(dir, 'workflows', 'model', 'framing.yml'), 'utf8').catch(() => null), null)

  const back = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows/model',
    body: { workflow: 'framing', model: moved.body.model, local: false },
  })
  assert.equal(back.status, 200)
  assert.equal(back.body.local, false)
  assert.equal(back.body.file, 'workflows/model/framing.yml')
  assert.equal(await readFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'utf8').catch(() => null), null)
})

test('a colliding move answers 409 without touching the source', async (t) => {
  const { dir, handler } = await mount(t)
  await copyWorkflows(dir)
  await mkdir(join(dir, 'workflows', 'local', 'model'), { recursive: true })
  await writeFile(join(dir, 'workflows', 'local', 'model', 'framing.yml'), 'workflow: framing\n', 'utf8')
  const source = await readFile(join(dir, 'workflows', 'model', 'framing.yml'), 'utf8')
  const list = await call(handler, { path: '/missions/api/workflows' })
  const model = bareModel(list.body.workflows[0])

  const refused = await call(handler, {
    method: 'POST',
    path: '/missions/api/workflows/model',
    body: { workflow: 'framing', model, local: true },
  })

  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, 'workflow conflict')
  assert.equal(refused.body.errors[0].code, 'duplicate-key')
  assert.equal(await readFile(join(dir, 'workflows', 'model', 'framing.yml'), 'utf8'), source, 'the source stays intact')
})

/**
 * The creation declaration: two GitHub boards with a different vocabulary and
 * two repositories, to prove the form separates the board from the checkout.
 */
const CREATE_PROJECTS = `canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: daedalforge
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
  - id: leg
    name: Legacy board
    reference: LEG
    tracker: github
    github:
      owner: daedalforge
      repo: legacy
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: User Story
      priorities:
        urgent: block
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: missions
    name: Workspace missions
    repo: ~/projects/missions
  - id: legacy
    name: Legacy
    repo: ~/projects/legacy
`

async function mountCreate(t, fetchImpl, config = {}) {
  const mounted = await mount(t, { fetchImpl, ...config })
  await mkdir(join(mounted.dir, 'missions'), { recursive: true })
  await writeFile(join(mounted.dir, 'missions', 'projects.yml'), CREATE_PROJECTS)
  return mounted
}

test('GET /create returns the boards and the repositories, separated', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  const { handler } = await mountCreate(t, async () => trackerResponse({}))

  const response = await call(handler, { path: '/missions/api/create' })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    status: 'to-refine',
    defaultPriority: 'normal',
    trackers: [
      { id: 'mis', name: 'Missions board', tracker: 'github', types: ['bug', 'story'], priorities: ['urgent', 'high', 'normal', 'low'] },
      { id: 'leg', name: 'Legacy board', tracker: 'github', types: ['bug', 'story'], priorities: ['urgent', 'high', 'normal', 'low'] },
    ],
    repositories: [
      { id: 'missions', name: 'Workspace missions', repo: '~/projects/missions' },
      { id: 'legacy', name: 'Legacy', repo: '~/projects/legacy' },
    ],
  })

  const refused = await call(handler, { method: 'PUT', path: '/missions/api/create' })
  assert.equal(refused.status, 405)
  assert.equal(refused.headers.allow, 'GET')
})

test('GET /create/epics requires a known board and returns its milestones', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  const calls = []
  const fetchImpl = async (url) => {
    const target = String(url)
    calls.push(target)
    if (target.includes('/milestones')) {
      return trackerResponse([{ number: 1, title: 'Foundations' }])
    }
    return trackerResponse({ message: 'unexpected' }, { status: 500 })
  }
  const { handler } = await mountCreate(t, fetchImpl)

  const missing = await call(handler, { path: '/missions/api/create/epics' })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /tracker is missing/)

  const unknown = await call(handler, { path: '/missions/api/create/epics?tracker=unknown' })
  assert.equal(unknown.status, 404)
  assert.match(unknown.body.error, /unknown tracker: unknown/)
  assert.deepEqual(calls, [])

  const response = await call(handler, { path: '/missions/api/create/epics?tracker=mis' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    tracker: 'mis',
    epics: [{ id: '1', label: 'MIS-1 · Foundations' }],
  })
  assert.deepEqual(calls, ['https://api.github.com/repos/daedalforge/missions/milestones?state=all&per_page=100'])
})

test('GET /create/epics names a tracker refusal as 502', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  const { handler } = await mountCreate(t, async () => trackerResponse({ message: 'Bad credentials' }, { status: 401 }))

  const response = await call(handler, { path: '/missions/api/create/epics?tracker=mis' })

  assert.equal(response.status, 502)
  assert.match(response.body.error, /GitHub token missing or invalid/)
})

test('POST /create refuses each invalid field before any tracker call', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  let touched = 0
  const { handler } = await mountCreate(t, async (url) => {
    touched += 1
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'me' })
    return trackerResponse({ number: 1 }, { status: 201 })
  })

  const invalid = [
    [{ project: 'missions', title: 'T', type: 'story', priority: 'normal' }, 400, /tracker is missing/],
    [{ tracker: 'mis', title: 'T', type: 'story', priority: 'normal' }, 400, /project is missing/],
    [{ tracker: 'mis', project: 'missions', type: 'story', priority: 'normal' }, 400, /title is missing/],
    [{ tracker: 'mis', project: 'missions', title: '   ', type: 'story', priority: 'normal' }, 400, /title is missing/],
    [{ tracker: 'mis', project: 'missions', title: 'x'.repeat(256), type: 'story', priority: 'normal' }, 400, /title is longer than 255/],
    [{ tracker: 'mis', project: 'missions', title: 'T', description: 'x'.repeat(4001), type: 'story', priority: 'normal' }, 400, /description is longer than 4000/],
    [{ tracker: 'mis', project: 'missions', title: 'T', type: 'epic', priority: 'normal' }, 400, /unknown type: epic/],
    [{ tracker: 'mis', project: 'missions', title: 'T', type: 'story', priority: 'critical' }, 400, /unknown priority: critical/],
    [{ tracker: 'mis', project: 'missions', title: 'T', type: 'story', priority: 'normal', epic: 'MIS-7' }, 400, /epic must be a GitHub milestone number/],
    [{ tracker: 'unknown', project: 'missions', title: 'T', type: 'story', priority: 'normal' }, 404, /unknown tracker: unknown/],
    [{ tracker: 'mis', project: 'unknown', title: 'T', type: 'story', priority: 'normal' }, 404, /unknown project: unknown/],
  ]
  for (const [body, status, error] of invalid) {
    const response = await call(handler, { method: 'POST', path: '/missions/api/create', body })
    assert.equal(response.status, status, JSON.stringify(body))
    assert.match(response.body.error, error)
  }
  assert.equal(touched, 0)
})

test('POST /create writes the mission, its folder, and opens the refreshed list', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  clearCache()
  let reads = 0
  let createdFlag = false
  const posted = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.endsWith('/user')) return trackerResponse({ login: 'slucienvauthier-so' })
    if (init.method === 'POST') {
      posted.push({ url: target, body: JSON.parse(init.body) })
      createdFlag = true
      return trackerResponse({
        number: 42,
        title: 'Create a mission',
        labels: [{ name: 'to-refine' }, { name: 'priority:high' }],
        milestone: { number: 3, title: 'Foundations' },
        type: { name: 'Feature' },
        html_url: 'https://github.com/daedalforge/missions/issues/42',
        updated_at: '2026-11-14T10:00:00Z',
      }, { status: 201 })
    }
    if (target.includes('/repos/daedalforge/legacy/')) return trackerResponse([])
    reads += 1
    const created = [{
      number: 42,
      title: 'Create a mission',
      labels: [{ name: 'to-refine' }, { name: 'priority:high' }],
      milestone: null,
      type: { name: 'Feature' },
      html_url: 'https://github.com/daedalforge/missions/issues/42',
      updated_at: '2026-11-10T10:00:00Z',
    }]
    return trackerResponse(createdFlag ? created : [])
  }
  const { dir, handler } = await mountCreate(t, fetchImpl)

  const warm = await call(handler, { path: '/missions/api/list' })
  assert.deepEqual(warm.body.missions, [])

  const created = await call(handler, {
    method: 'POST',
    path: '/missions/api/create',
    body: {
      tracker: 'mis',
      project: 'missions',
      title: 'Create a mission',
      description: 'The drawer form.',
      type: 'story',
      priority: 'high',
      epic: '3',
    },
  })

  assert.equal(created.status, 201)
  assert.deepEqual(created.body, {
    key: 'MIS-42',
    reference: 'MIS',
    tracker: 'github',
    number: 42,
    url: 'https://github.com/daedalforge/missions/issues/42',
    // The 201 proves the row: the panel receives it already normalized, as a
    // list would read it, so it can display it without a second tracker read.
    mission: {
      project: 'missions',
      projectName: 'Workspace missions',
      trackerId: 'mis',
      trackerName: 'Missions board',
      key: 'MIS-42',
      number: 42,
      title: 'Create a mission',
      state: 'to-refine',
      stateConflict: [],
      blockedByLabel: false,
      blockers: [],
      blocked: false,
      type: 'story',
      priority: 'high',
      points: null,
      repo: '~/projects/missions',
      tracker: 'github',
      translations: null,
      epic: 'MIS-3 · Foundations',
      url: 'https://github.com/daedalforge/missions/issues/42',
      updatedAt: '2026-11-14T10:00:00Z',
    },
    project: 'missions',
  })
  assert.deepEqual(posted[0].body, {
    title: 'Create a mission',
    body: 'The drawer form.',
    labels: ['to-refine', 'priority:high'],
    assignees: ['slucienvauthier-so'],
    type: 'Feature',
    milestone: 3,
  })

  // The mission folder is written right after the issue: the key and the
  // chosen repository, nothing from the board.
  const declaration = parse(await readFile(join(dir, 'missions', 'MIS-42', MISSION_FILE), 'utf8'))
  assert.deepEqual(declaration, { key: 'MIS-42', project: 'missions' })

  const reloaded = await call(handler, { path: '/missions/api/list' })
  assert.equal(reads, 2, 'the creation drops the cached open list')
  assert.deepEqual(reloaded.body.missions.map((mission) => mission.key), ['MIS-42'])
  assert.equal(reloaded.body.missions[0].state, 'to-refine', 'the re-read mission was born to-refine')
})

test('POST /create writes the folder a Jira board does not return', async (t) => {
  const before = { token: process.env.JIRA_API_TOKEN, email: process.env.JIRA_EMAIL }
  process.env.JIRA_API_TOKEN = 'test-jira-token'
  process.env.JIRA_EMAIL = 'me@example.test'
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    calls.push({ url: target, method: init.method ?? 'GET', body: init.body ?? null })
    if (target.endsWith('/rest/api/3/myself')) return trackerResponse({ accountId: 'acc-1' })
    return trackerResponse({ id: '10007', key: 'EX-7' }, { status: 201 })
  }
  const { dir, handler } = await mountCreate(t, fetchImpl)
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_POINTS_PROJECTS)

  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/create',
      body: {
        tracker: 'ex',
        project: 'alpha',
        title: 'Create on a Jira board',
        description: 'The form.',
        type: 'story',
        priority: 'normal',
      },
    })

    assert.equal(response.status, 201)
    assert.equal(response.body.warning, undefined, 'no warning: the folder is written')
    assert.deepEqual(response.body, {
      key: 'EX-7',
      tracker: 'jira',
      reference: 'EX',
      number: null,
      url: 'https://example.atlassian.net/browse/EX-7',
      mission: {
        key: 'EX-7',
        project: 'alpha',
        projectName: 'Alpha',
        repo: '~/projects/alpha',
        translations: null,
        trackerId: 'ex',
        trackerName: 'Example board',
      },
      project: 'alpha',
    })
    assert.deepEqual(
      parse(await readFile(join(dir, 'missions', 'EX-7', MISSION_FILE), 'utf8')),
      { key: 'EX-7', project: 'alpha' },
    )
    assert.ok(calls.some((entry) => entry.url.endsWith('/rest/api/3/issue')), 'the issue is born on the Jira board')
  } finally {
    if (before.token === undefined) delete process.env.JIRA_API_TOKEN
    else process.env.JIRA_API_TOKEN = before.token
    if (before.email === undefined) delete process.env.JIRA_EMAIL
    else process.env.JIRA_EMAIL = before.email
  }
})

test('POST /create writes the issue on the chosen board, not in the repository', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  clearCache()
  const posted = []
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'slucienvauthier-so' })
    if (init.method === 'POST') {
      posted.push({ url: String(url), body: JSON.parse(init.body) })
      return trackerResponse({
        number: 42,
        title: 'A mission from the missions repository',
        labels: [{ name: 'to-refine' }, { name: 'block' }],
        milestone: null,
        type: { name: 'User Story' },
        html_url: 'https://github.com/daedalforge/legacy/issues/42',
        updated_at: '2026-11-14T10:00:00Z',
      }, { status: 201 })
    }
    return trackerResponse([])
  }
  const { dir, handler } = await mountCreate(t, fetchImpl)

  const created = await call(handler, {
    method: 'POST',
    path: '/missions/api/create',
    body: { tracker: 'leg', project: 'missions', title: 'A mission from the missions repository', type: 'story', priority: 'urgent' },
  })

  assert.equal(created.status, 201)
  assert.equal(created.body.key, 'LEG-42')
  assert.equal(created.body.mission.project, 'missions')
  assert.equal(created.body.mission.trackerId, 'leg')
  // The vocabulary is the board's, not the repository's.
  assert.deepEqual(posted[0].body.labels, ['to-refine', 'block'])
  assert.equal(posted[0].body.type, 'User Story')
  assert.equal(posted[0].url, 'https://api.github.com/repos/daedalforge/legacy/issues')
  assert.deepEqual(
    parse(await readFile(join(dir, 'missions', 'LEG-42', MISSION_FILE), 'utf8')),
    { key: 'LEG-42', project: 'missions' },
  )
})

test('POST /create writes no folder when the board refuses', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'me' })
    if (init.method === 'POST') return trackerResponse({ message: 'Validation Failed' }, { status: 422 })
    return trackerResponse([])
  }
  const { dir, handler } = await mountCreate(t, fetchImpl)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/create',
    body: { tracker: 'mis', project: 'missions', title: 'T', type: 'story', priority: 'normal' },
  })

  assert.equal(response.status, 502)
  const entries = await readdir(join(dir, 'missions'), { withFileTypes: true })
  assert.deepEqual(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name), [])
})

test('POST /create answers 201 and warns when the folder cannot be written', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  clearCache()
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'slucienvauthier-so' })
    if (init.method === 'POST') return trackerResponse(CREATED_ISSUE_42, { status: 201 })
    return trackerResponse([])
  }
  const { dir, handler } = await mountCreate(t, fetchImpl)
  // The missions folder accepts no further write: the declaration fails after
  // the issue. The response says so without replaying the form.
  const root = join(dir, 'missions')
  await chmod(root, 0o555)

  try {
    const response = await call(handler, {
      method: 'POST',
      path: '/missions/api/create',
      body: { tracker: 'mis', project: 'missions', title: 'Create a mission', type: 'story', priority: 'high' },
    })

    assert.equal(response.status, 201)
    assert.equal(response.body.project, 'missions')
    assert.match(response.body.warning, /the issue was created, but its mission folder could not be written/)
    assert.deepEqual((await readdir(root)).sort(), ['projects.yml'])
  } finally {
    await chmod(root, 0o755)
  }
})

test('POST /create names a tracker refusal as 502', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'me' })
    if (init.method === 'POST') return trackerResponse({ message: 'Validation Failed' }, { status: 422 })
    return trackerResponse([])
  }
  const { handler } = await mountCreate(t, fetchImpl)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/create',
    body: { tracker: 'mis', project: 'missions', title: 'T', type: 'story', priority: 'normal' },
  })

  assert.equal(response.status, 502)
  assert.match(response.body.error, /GitHub/)
})

/** The 201 GitHub returns for a created mission, reduced to what the row reads. */
const CREATED_ISSUE_42 = {
  number: 42,
  title: 'Create a mission',
  labels: [{ name: 'to-refine' }, { name: 'priority:high' }],
  milestone: null,
  type: { name: 'Feature' },
  html_url: 'https://github.com/daedalforge/missions/issues/42',
  updated_at: '2026-11-14T10:00:00Z',
}

test('the refreshed list carries the created mission even when the tracker does not list it yet', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  clearCache()
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'slucienvauthier-so' })
    if (init.method === 'POST') return trackerResponse(CREATED_ISSUE_42, { status: 201 })
    // The tracker still serves the page from before the creation: the proof is the 201.
    return trackerResponse([])
  }
  const { handler } = await mountCreate(t, fetchImpl)

  const created = await call(handler, {
    method: 'POST',
    path: '/missions/api/create',
    body: { tracker: 'mis', project: 'missions', title: 'Create a mission', type: 'story', priority: 'high', epic: '3' },
  })
  assert.equal(created.status, 201)

  const reloaded = await call(handler, { path: '/missions/api/list?refresh=1' })

  assert.equal(reloaded.status, 200)
  assert.deepEqual(reloaded.body.missions.map((mission) => mission.key), ['MIS-42'])
  assert.equal(reloaded.body.missions[0].state, 'to-refine')
  assert.equal(reloaded.body.missions[0].priority, 'high')
})

test('the created row does not double and disappears as soon as the tracker carries the key', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  clearCache()
  let listed = false
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'slucienvauthier-so' })
    if (init.method === 'POST') return trackerResponse(CREATED_ISSUE_42, { status: 201 })
    if (String(url).includes('/repos/daedalforge/legacy/')) return trackerResponse([])
    return trackerResponse(listed ? [CREATED_ISSUE_42] : [])
  }
  const { handler } = await mountCreate(t, fetchImpl)

  await call(handler, {
    method: 'POST',
    path: '/missions/api/create',
    body: { tracker: 'mis', project: 'missions', title: 'Create a mission', type: 'story', priority: 'high' },
  })
  const before = await call(handler, { path: '/missions/api/list?refresh=1' })
  assert.deepEqual(before.body.missions.map((mission) => mission.key), ['MIS-42'])

  // Then the tracker page finally carries the key: a single row.
  listed = true
  const after = await call(handler, { path: '/missions/api/list?refresh=1' })
  assert.deepEqual(after.body.missions.map((mission) => mission.key), ['MIS-42'])

  // Then the created row is removed, not glued back: a page that stops
  // carrying it is not masked by the creation proof.
  listed = false
  const gone = await call(handler, { path: '/missions/api/list?refresh=1' })
  assert.deepEqual(gone.body.missions, [])
})

test('the created row does not survive the short window', async (t) => {
  process.env.GH_TOKEN = 'test-token'
  forgetToken()
  clearCache()
  let clock = 1_000
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'slucienvauthier-so' })
    if (init.method === 'POST') return trackerResponse(CREATED_ISSUE_42, { status: 201 })
    return trackerResponse([])
  }
  const { handler } = await mountCreate(t, fetchImpl, { now: () => clock })

  await call(handler, {
    method: 'POST',
    path: '/missions/api/create',
    body: { tracker: 'mis', project: 'missions', title: 'Create a mission', type: 'story', priority: 'high' },
  })
  const present = await call(handler, { path: '/missions/api/list?refresh=1' })
  assert.deepEqual(present.body.missions.map((mission) => mission.key), ['MIS-42'])

  // When the window has passed, Then the tracker alone decides.
  clock += 5 * 60_000
  const expired = await call(handler, { path: '/missions/api/list?refresh=1' })
  assert.deepEqual(expired.body.missions, [])
})

test('a shared board is read once, each row carries its repository or nothing', async (t) => {
  // Given two projects on the same board and a mission no folder declares
  const calls = []
  const fetchImpl = async (url) => {
    const href = String(url)
    calls.push(href)
    const json = (body) => trackerResponse(body)
    if (href.endsWith('/user')) return json({ login: 'me' })
    return json([
      { number: 1, state: 'open', title: 'Clienthub', labels: [{ name: 'ready' }] },
      { number: 2, state: 'open', title: 'Backend', labels: [{ name: 'ready' }] },
      { number: 3, state: 'open', title: 'Without a folder', labels: [{ name: 'ready' }] },
    ])
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: soc
    name: Connect board
    reference: SOC
    tracker: github
    github:
      owner: daedalforge
      repo: connect
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: clienthub
    name: Clienthub
    repo: ~/projects/clienthub
  - id: backend
    name: Backend
    repo: ~/projects/backend
`)
  await mkdir(join(dir, 'missions', 'SOC-1'), { recursive: true })
  await writeFile(join(dir, 'missions', 'SOC-1', MISSION_FILE), 'key: SOC-1\nproject: clienthub\nbranch: feat/soc-1\nbase: main\n')
  await mkdir(join(dir, 'missions', 'SOC-2'), { recursive: true })
  await writeFile(join(dir, 'missions', 'SOC-2', MISSION_FILE), 'key: SOC-2\nproject: backend\nbranch: feat/soc-2\nbase: main\n')

  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    // When the list is read
    const list = await call(handler, { path: '/missions/api/list' })
    assert.equal(list.status, 200)
    // Then the board was read once, not once per repository
    assert.equal(calls.filter((href) => href.includes('/issues?')).length, 1)
    // Then each row carries the project of its folder, the undeclared one stays without a project
    assert.deepEqual(
      list.body.missions.map((mission) => [mission.key, mission.project, mission.projectName, mission.repo]),
      [
        ['SOC-1', 'clienthub', 'Clienthub', '~/projects/clienthub'],
        ['SOC-2', 'backend', 'Backend', '~/projects/backend'],
        ['SOC-3', null, null, null],
      ],
    )
    // Then the drawer receives the board's repositories, to offer the Project field
    assert.deepEqual(list.body.missions[2].projectChoices.map((choice) => choice.id), ['clienthub', 'backend'])
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('the same key worked in two projects gives two missions, each with its repository', async (t) => {
  clearCache()
  t.after(() => clearCache())
  // Given two projects on the same board and the same key declared in both
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/user')) return trackerResponse({ login: 'me' })
    return trackerResponse([{ number: 9, state: 'open', title: 'Shared', labels: [{ name: 'ready' }] }])
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: soc
    name: Connect board
    reference: SOC
    tracker: github
    github:
      owner: daedalforge
      repo: connect
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
projects:
  - id: clienthub
    name: Clienthub
    repo: ~/projects/clienthub
  - id: backend
    name: Backend
    repo: ~/projects/backend
`)
  await mkdir(join(dir, 'missions', 'clienthub-SOC-9'), { recursive: true })
  await writeFile(join(dir, 'missions', 'clienthub-SOC-9', MISSION_FILE), 'key: SOC-9\nproject: clienthub\nbranch: feat/soc-9-clienthub\nbase: main\n')
  await mkdir(join(dir, 'missions', 'backend-SOC-9'), { recursive: true })
  await writeFile(join(dir, 'missions', 'backend-SOC-9', MISSION_FILE), 'key: SOC-9\nproject: backend\nbranch: feat/soc-9-backend\nbase: main\n')

  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    // When the list is read
    const list = await call(handler, { path: '/missions/api/list' })
    assert.equal(list.status, 200)
    // Then the same key gives two rows, one per project, with the right folder
    assert.deepEqual(
      list.body.missions
        .map((mission) => [mission.key, mission.project, mission.repo, mission.folder])
        .sort((left, right) => String(left[1]).localeCompare(String(right[1]))),
      [
        ['SOC-9', 'backend', '~/projects/backend', 'backend-SOC-9'],
        ['SOC-9', 'clienthub', '~/projects/clienthub', 'clienthub-SOC-9'],
      ],
    )
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('board routes read the key alone, folder routes read the repository', async (t) => {
  // Given two repositories and a mission whose folder names neither of them
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ href, method: init.method ?? 'GET', body: init.body ?? null })
    if (href.endsWith('/user')) return trackerResponse({ login: 'me' })
    if (href.includes('/issues/3') && (init.method ?? 'GET') === 'GET') return trackerResponse({ labels: [] })
    return trackerResponse({})
  }
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), `
canonical:
  states: [to-refine, ready, in-progress, in-review]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: soc
    name: Connect board
    reference: SOC
    tracker: github
    github:
      owner: daedalforge
      repo: connect
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
      points: 'sp:'
projects:
  - id: clienthub
    name: Clienthub
    repo: ~/projects/clienthub
  - id: backend
    name: Backend
    repo: ~/projects/backend
`)
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'test-token'
  try {
    // When points is called without a repository, Then the key is enough and the board receives it
    const points = await call(handler, {
      method: 'POST',
      path: '/missions/api/points',
      body: { key: 'SOC-3', points: 3 },
    })
    assert.equal(points.status, 200)
    assert.deepEqual(points.body, { key: 'SOC-3', points: 3, project: null, value: 'sp:3' })
    assert.ok(calls.some((entry) => entry.method === 'POST' && entry.href.includes('/issues/3/labels')))

    // When priority and blocked follow, Then they need the repository no more
    const priority = await call(handler, {
      method: 'POST',
      path: '/missions/api/priority',
      body: { key: 'SOC-3', priority: 'high' },
    })
    assert.equal(priority.status, 200)
    assert.equal(priority.body.project, null)
    const blocked = await call(handler, {
      method: 'POST',
      path: '/missions/api/blocked',
      body: { key: 'SOC-3', blocked: false },
    })
    assert.equal(blocked.status, 200)
    assert.equal(blocked.body.project, null)

    // When a repository is sent all the same, Then it is not re-read
    const withProject = await call(handler, {
      method: 'POST',
      path: '/missions/api/points',
      body: { key: 'SOC-3', project: 'clienthub', points: 3 },
    })
    assert.equal(withProject.status, 200)
    assert.equal(withProject.body.project, null)

    // When a folder route leaves without a repository, Then it refuses by naming it
    for (const path of ['/missions/api/local-close', '/missions/api/archive', '/missions/api/tolgee']) {
      const refused = await call(handler, { method: 'POST', path, body: { key: 'SOC-3' } })
      assert.equal(refused.status, 400, `${path} without a project`)
      assert.equal(refused.body.error, 'project is required', `${path} without a project`)
    }
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

const JIRA_TICKET_PROJECTS = `
canonical:
  states: [to-refine, ready, in-progress, in-review, ready-for-prod, done]
  types: [bug, story]
  priorities: [urgent, high, normal, low]
trackers:
  - id: mis
    name: Missions board
    reference: MIS
    tracker: github
    github:
      owner: example
      repo: missions
    map:
      states:
        to-refine: to-refine
        ready: ready
        in-progress: in-progress
        in-review: in-review
        ready-for-prod: ready-for-prod
        done: done
      types:
        bug: Bug
        story: Feature
      priorities:
        urgent: priority:urgent
        high: priority:high
        normal: priority:normal
        low: priority:low
  - id: alp
    name: Alpha board
    reference: EX
    tracker: jira
    jira:
      site: https://example.atlassian.net
      cloud_id: cloud-1
      email: me@example.test
      story_points_field: customfield_10016
    map:
      states:
        to-refine: To Refine
        ready: Ready to Dev
        in-progress: In Progress
        in-review: Code review
        ready-for-prod: Ready for prod
        done: Done
      types:
        bug: Bug
        story: Story
      priorities:
        urgent: Highest
        high: High
        normal: Medium
        low: Low
projects:
  - id: missions
    name: Missions
    repo: ~/projects/missions
`

/** Fake Jira: one issue, its description kept across the PUT, and its comments. */
function jiraTicketFetch({ description = 'The need is unclear.', updated = 't1', comments = [] } = {}) {
  const state = { description, descriptionDoc: null, updated, puts: [], posts: [] }
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    const json = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => (body === undefined ? '' : JSON.stringify(body)),
    })
    if (init.method === 'PUT') {
      state.puts.push(JSON.parse(init.body))
      state.descriptionDoc = state.puts.at(-1).fields.description
      state.updated = 't2'
      return json(undefined, 204)
    }
    if (init.method === 'POST') {
      state.posts.push(JSON.parse(init.body))
      return json({ id: '1001' }, 201)
    }
    if (href.includes('/comment')) {
      return json({
        total: comments.length,
        comments: comments.map((comment, index) => ({
          id: `c${index}`,
          author: { displayName: comment.author ?? 'Ada' },
          created: '2026-12-01T10:00:00Z',
          body: {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: comment.body ?? 'Note' }] }],
          },
        })),
      })
    }
    return json({
      key: 'EX-1',
      fields: {
        summary: 'A mission',
        status: { name: 'Ready to Dev' },
        issuetype: { name: 'Story' },
        priority: { name: 'High' },
        labels: [],
        assignee: { displayName: 'Ada' },
        updated: state.updated,
        customfield_10016: 2,
        description: state.descriptionDoc ?? {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: state.description }] }],
        },
      },
    })
  }
  return { fetchImpl, state }
}

function jiraEnv(t) {
  const token = process.env.JIRA_API_TOKEN
  const email = process.env.JIRA_EMAIL
  process.env.JIRA_API_TOKEN = 'test-token'
  process.env.JIRA_EMAIL = 'me@example.test'
  forgetToken()
  t.after(() => {
    if (token === undefined) delete process.env.JIRA_API_TOKEN
    else process.env.JIRA_API_TOKEN = token
    if (email === undefined) delete process.env.JIRA_EMAIL
    else process.env.JIRA_EMAIL = email
    forgetToken()
  })
}

test('GET /ticket reads a Jira ticket through the host, comments included', async (t) => {
  jiraEnv(t)
  const { fetchImpl } = jiraTicketFetch({ comments: [{ author: 'Ada', body: 'A comment' }] })
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_TICKET_PROJECTS)

  const response = await call(handler, { path: '/missions/api/ticket?key=EX-1' })

  assert.equal(response.status, 200)
  assert.equal(response.body.key, 'EX-1')
  assert.equal(response.body.state, 'ready')
  assert.equal(response.body.rawState, 'Ready to Dev')
  assert.equal(response.body.points, 2)
  assert.equal(response.body.assignee, 'Ada')
  assert.match(response.body.description, /The need is unclear\./)
  assert.equal(response.body.comments[0].body, 'A comment')
  assert.equal(response.body.comments[0].author, 'Ada')
})

test('GET /ticket refuses a GitHub key, an unknown key and another method', async (t) => {
  jiraEnv(t)
  const { fetchImpl } = jiraTicketFetch()
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_TICKET_PROJECTS)

  const github = await call(handler, { path: '/missions/api/ticket?key=MIS-1' })
  assert.equal(github.status, 400)
  assert.match(github.body.error, /GitHub ticket is read with the CLI/)

  const unknown = await call(handler, { path: '/missions/api/ticket?key=ZZ-1' })
  assert.equal(unknown.status, 404)

  const missing = await call(handler, { path: '/missions/api/ticket' })
  assert.equal(missing.status, 400)

  const method = await call(handler, { method: 'POST', path: '/missions/api/ticket?key=EX-1', body: {} })
  assert.equal(method.status, 405)
})

test('POST /ticket/body applies a targeted correction, with the read updated', async (t) => {
  jiraEnv(t)
  const { fetchImpl, state } = jiraTicketFetch()
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_TICKET_PROJECTS)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/ticket/body',
    body: { key: 'EX-1', expectedUpdated: 't1', find: 'is unclear.', replace: 'is clear.' },
  })

  assert.equal(response.status, 200)
  assert.equal(state.puts.length, 1)
  assert.match(response.body.description, /The need is clear\./)
  assert.equal(response.body.updated, 't2')
})

test('POST /ticket/body refuses a changed ticket, an ambiguous passage and an incomplete body', async (t) => {
  jiraEnv(t)
  const { fetchImpl, state } = jiraTicketFetch({ description: 'the need and the need' })
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_TICKET_PROJECTS)

  const stale = await call(handler, {
    method: 'POST',
    path: '/missions/api/ticket/body',
    body: { key: 'EX-1', expectedUpdated: 't0', find: 'the need', replace: 'x' },
  })
  assert.equal(stale.status, 409)
  assert.match(stale.body.error, /changed since the read/)

  const ambiguous = await call(handler, {
    method: 'POST',
    path: '/missions/api/ticket/body',
    body: { key: 'EX-1', expectedUpdated: 't1', find: 'the need', replace: 'x' },
  })
  assert.equal(ambiguous.status, 422)
  assert.match(ambiguous.body.error, /ambiguous \(2 occurrences\)/)

  const missing = await call(handler, {
    method: 'POST',
    path: '/missions/api/ticket/body',
    body: { key: 'EX-1', find: 'the need', replace: 'x' },
  })
  assert.equal(missing.status, 400)
  assert.match(missing.body.error, /expectedUpdated is missing/)

  assert.equal(state.puts.length, 0, 'no refused write')
})

test('POST /ticket/comment posts the dated comment and returns its permalink', async (t) => {
  jiraEnv(t)
  const { fetchImpl, state } = jiraTicketFetch()
  const { dir, handler } = await mount(t, { fetchImpl })
  await writeFile(join(dir, 'missions', 'projects.yml'), JIRA_TICKET_PROJECTS)

  const response = await call(handler, {
    method: 'POST',
    path: '/missions/api/ticket/comment',
    body: { key: 'EX-1', text: 'Validation of 2026-12-01\nTwo findings fixed' },
  })

  assert.equal(response.status, 200)
  assert.equal(state.posts.length, 1)
  assert.equal(state.posts[0].body.content.length, 2, 'one line per paragraph')
  assert.match(response.body.url, /browse\/EX-1\?focusedCommentId=1001/)
})
