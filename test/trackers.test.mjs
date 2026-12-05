import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'

import { clearCache, forget, listAll, pointsOf, setPoints, setPriority } from '../lib/trackers/index.js'
import { forgetToken as forgetJiraToken } from '../lib/trackers/jira.js'

const MAP = {
  states: {
    'to-refine': 'to-refine',
    ready: 'ready',
    'in-progress': 'in-progress',
    'in-review': 'in-review',
    'ready-for-prod': 'ready-for-prod',
    done: null,
  },
  types: { bug: 'Bug', story: 'Feature' },
}

const PROJECT_OK = {
  id: 'missions',
  reference: 'MIS',
  tracker: 'github',
  github: { owner: 'daedalforge', repo: 'missions' },
  map: MAP,
}

const PROJECT_BROKEN = {
  id: 'broken',
  tracker: 'github',
  github: {},
  map: MAP,
}

const PROJECT_JIRA = {
  id: 'alpha',
  reference: 'EX',
  tracker: 'jira',
  jira: { site: 'https://example.atlassian.net', cloud_id: 'cloud-1', email: 'me@example.test' },
  map: {
    states: { 'to-refine': 'To Do', ready: 'Ready', 'in-progress': 'In Progress', 'in-review': 'In Review', done: 'Done' },
    types: { bug: 'Bug', story: 'Story' },
  },
}

function response(body) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  }
}

/** Answers the current account, then delegates to the given issues. */
function routeIssues(issues) {
  return async (url) =>
    String(url).endsWith('/user') ? response({ login: 'slucienvauthier-so' }) : response(issues)
}

beforeEach(() => {
  process.env.GH_TOKEN = 'test-token'
  process.env.JIRA_API_TOKEN = 'test-jira-token'
  process.env.JIRA_EMAIL = 'me@example.test'
  clearCache()
  forgetJiraToken()
})

test('a failing project does not prevent the others from being read', async () => {
  const fetchImpl = routeIssues([{ number: 2, title: 'Mission 2', labels: [{ name: 'ready' }], type: { name: 'Feature' } }])

  const { missions, errors } = await listAll([PROJECT_BROKEN, PROJECT_OK], { fetchImpl })

  assert.equal(missions.length, 1)
  assert.equal(missions[0].key, 'MIS-2')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].project, 'broken')
  assert.match(errors[0].message, /owner and repo/)
})

test('the read is cached unless a fresh read is asked', async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return response([{ number: 2, title: 'Mission 2', labels: [{ name: 'ready' }] }])
  }

  await listAll([PROJECT_OK], { fetchImpl })
  await listAll([PROJECT_OK], { fetchImpl })
  assert.equal(calls, 1)

  await listAll([PROJECT_OK], { fetchImpl, refresh: true })
  assert.equal(calls, 2)
})

test('missions are sorted by state then key', async () => {
  const fetchImpl = routeIssues([
    { number: 5, title: 'b', labels: [{ name: 'ready' }], type: { name: 'Feature' } },
    { number: 1, title: 'a', labels: [{ name: 'in-review' }], type: { name: 'Bug' } },
    { number: 3, title: 'c', labels: [{ name: 'ready' }], type: { name: 'Feature' } },
  ])

  const { missions } = await listAll([PROJECT_OK], { fetchImpl })

  assert.deepEqual(missions.map((m) => m.number), [1, 3, 5])
})

test('a done mission without a declared folder is not listed', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/myself')) return response({ accountId: 'me' })
    return response({
      issues: [
        { key: 'EX-1', fields: { summary: 'Done', status: { name: 'Done' }, issuetype: { name: 'Story' } } },
        { key: 'EX-2', fields: { summary: 'In progress', status: { name: 'In Progress' }, issuetype: { name: 'Story' } } },
      ],
    })
  }

  const { missions } = await listAll([PROJECT_JIRA], { fetchImpl })

  assert.deepEqual(missions.map((m) => m.key), ['EX-2'])
})

test('the open scope and the done scope each have their own cache', async () => {
  let openReads = 0
  let closedReads = 0
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    if (href.includes('state=closed')) {
      closedReads += 1
      return response([{ number: 9, state: 'closed', title: 'Close', labels: [] }])
    }
    openReads += 1
    return response([{ number: 2, state: 'open', title: 'Open', labels: [{ name: 'ready' }] }])
  }

  const openList = await listAll([PROJECT_OK], { fetchImpl })
  assert.deepEqual(openList.missions.map((m) => m.key), ['MIS-2'])

  // Entering Done neither re-reads the open scope nor serves it.
  const done = await listAll([PROJECT_OK], { fetchImpl, declaredKeys: new Set(['MIS-9']), scope: 'done' })
  assert.deepEqual(done.missions.map((m) => m.key), ['MIS-9'])
  assert.deepEqual([openReads, closedReads], [1, 1])

  // Replaying each scope reads its own cache: no third call.
  await listAll([PROJECT_OK], { fetchImpl })
  await listAll([PROJECT_OK], { fetchImpl, declaredKeys: new Set(['MIS-9']), scope: 'done' })
  assert.deepEqual([openReads, closedReads], [1, 1])
})

test('an unknown scope is rejected, not guessed', async () => {
  await assert.rejects(
    () => listAll([PROJECT_OK], { fetchImpl: routeIssues([]), scope: 'closed' }),
    /unknown scope: closed/,
  )
})

test('a declared done mission is read on the done scope, the others stay closed', async () => {
  const requested = []
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    requested.push(href)
    if (href.includes('state=closed')) {
      return response([
        // A closed issue keeps its labels: closure is what makes it
        // done, and its two known states are no longer a conflict.
        { number: 9, state: 'closed', title: 'Declared close', labels: [{ name: 'in-review' }, { name: 'ready-for-prod' }] },
        { number: 8, state: 'closed', title: 'Undeclared close', labels: [] },
      ])
    }
    return response([{ number: 2, state: 'open', title: 'Open', labels: [{ name: 'ready' }] }])
  }

  // The open scope never reads done, even with declared keys.
  const openList = await listAll([PROJECT_OK], { fetchImpl, declaredKeys: new Set(['MIS-9']) })
  assert.deepEqual(openList.errors, [])
  assert.deepEqual(openList.missions.map((m) => m.key), ['MIS-2'])
  assert.equal(requested.filter((href) => href.includes('state=closed')).length, 0)

  // The done scope returns the declared close, and only it.
  const done = await listAll([PROJECT_OK], { fetchImpl, declaredKeys: new Set(['MIS-9']), scope: 'done' })
  assert.deepEqual(done.errors, [])
  assert.deepEqual(done.missions.map((m) => m.key), ['MIS-9'])
  const closed = done.missions.find((m) => m.key === 'MIS-9')
  assert.equal(closed.state, 'done')
  assert.deepEqual(closed.stateConflict, [])
  assert.equal(requested.filter((href) => href.includes('state=closed')).length, 1)
})

test('without a declared folder, closed missions are never read', async () => {
  const requested = []
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    requested.push(href)
    return response([{ number: 2, state: 'open', title: 'Open', labels: [{ name: 'ready' }] }])
  }

  const openList = await listAll([PROJECT_OK], { fetchImpl })
  assert.deepEqual(openList.missions.map((m) => m.key), ['MIS-2'])

  const done = await listAll([PROJECT_OK], { fetchImpl, scope: 'done' })
  assert.deepEqual(done.missions, [])
  assert.deepEqual(done.errors, [])
  assert.equal(requested.filter((href) => href.includes('state=closed')).length, 0)
})

test('a failure reading done stays within its scope, the open list survives', async () => {
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    if (href.includes('state=closed')) {
      return { ok: false, status: 500, headers: { get: () => null }, text: async () => 'boom' }
    }
    return response([{ number: 2, state: 'open', title: 'Open', labels: [{ name: 'ready' }] }])
  }

  const openList = await listAll([PROJECT_OK], { fetchImpl })
  assert.deepEqual(openList.missions.map((m) => m.key), ['MIS-2'])
  assert.deepEqual(openList.errors, [])

  const done = await listAll([PROJECT_OK], { fetchImpl, declaredKeys: new Set(['MIS-9']), scope: 'done' })
  assert.deepEqual(done.missions, [])
  assert.equal(done.errors.length, 1)
  assert.match(done.errors[0].message, /done missions/)

  // The failure does not poison the open cache: it is re-read intact.
  const again = await listAll([PROJECT_OK], { fetchImpl })
  assert.deepEqual(again.missions.map((m) => m.key), ['MIS-2'])
})

test('a declared Jira done mission is re-read by its key, on the done scope', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/myself')) return response({ accountId: 'me' })
    return response({
      issues: [
        { key: 'EX-1', fields: { summary: 'Done', status: { name: 'Done' }, issuetype: { name: 'Story' } } },
        { key: 'EX-3', fields: { summary: 'In progress', status: { name: 'In Progress' }, issuetype: { name: 'Story' } } },
      ],
    })
  }

  const openList = await listAll([PROJECT_JIRA], { fetchImpl })
  assert.deepEqual(openList.missions.map((m) => m.key), ['EX-3'])

  const done = await listAll([PROJECT_JIRA], { fetchImpl, declaredKeys: new Set(['EX-1', 'EX-77']), scope: 'done' })
  assert.deepEqual(done.errors, [])
  assert.deepEqual(done.missions.map((m) => m.key), ['EX-1'])
  assert.equal(done.missions.find((m) => m.key === 'EX-1').state, 'done')
})

test('two state labels leave the state unknown and raise a project error', async () => {
  const fetchImpl = routeIssues([
    {
      number: 7,
      title: 'Ambiguous',
      labels: [{ name: 'in-review' }, { name: 'ready-for-prod' }],
      type: { name: 'Feature' },
    },
  ])

  const { missions, errors } = await listAll([PROJECT_OK], { fetchImpl })

  assert.equal(missions[0].state, null)
  assert.deepEqual(missions[0].stateConflict, ['in-review', 'ready-for-prod'])
  assert.equal(errors.length, 1)
  assert.equal(errors[0].project, 'missions')
  assert.match(errors[0].message, /MIS-7/)
  assert.match(errors[0].message, /in-review/)
  assert.match(errors[0].message, /ready-for-prod/)
})

test('GitHub and Jira share the same list', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    if (String(url).endsWith('/myself')) return response({ accountId: 'me' })
    if (String(url).includes('api.github.com')) {
      return response([{ number: 2, title: 'GitHub mission', labels: [{ name: 'ready' }], type: { name: 'Feature' } }])
    }
    return response({
      issues: [
        {
          key: 'EX-1207',
          fields: { summary: 'Jira mission', status: { name: 'In Progress' }, issuetype: { name: 'Story' } },
        },
      ],
    })
  }

  const { missions, errors } = await listAll([PROJECT_OK, PROJECT_JIRA], { fetchImpl })

  assert.equal(errors.length, 0)
  assert.deepEqual(missions.map((m) => m.key).sort(), ['EX-1207', 'MIS-2'])
  assert.deepEqual(missions.map((m) => m.project).sort(), ['alpha', 'missions'])
})

test('a priority write drops the cached read for its project', async () => {
  const PRIORITIES = { urgent: 'priority:urgent', high: 'priority:high', normal: 'priority:normal', low: 'priority:low' }
  const project = { ...PROJECT_OK, map: { ...MAP, priorities: PRIORITIES } }
  let label = 'priority:high'
  let reads = 0
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    if (href.includes('/labels')) return response({})
    reads += 1
    return response([{ number: 2, title: 'Mission 2', labels: [{ name: 'ready' }, { name: label }], type: { name: 'Feature' } }])
  }

  const first = await listAll([project], { fetchImpl })
  assert.equal(first.missions[0].priority, 'high')
  assert.equal(reads, 1)

  // The write itself does not read; the next list must, and see the new label.
  await setPriority(project, 'MIS-2', { value: 'priority:urgent', fetchImpl })
  assert.equal(reads, 1)
  label = 'priority:urgent'

  const second = await listAll([project], { fetchImpl })
  assert.equal(reads, 2)
  assert.equal(second.missions[0].priority, 'urgent')
})

test('a tracker without a priority writer refuses instead of pretending', async () => {
  await assert.rejects(
    () => setPriority({ id: 'x', tracker: 'notion', map: MAP }, 'MIS-2', { value: 'high' }),
    /unknown tracker: notion/,
  )
})

test('a points write clears the cached read of the project', async () => {
  const project = { ...PROJECT_OK, map: { ...MAP, points: 'sp:' } }
  let label = 'sp:3'
  let reads = 0
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    if (href.includes('/labels')) return response({})
    // The write reads the issue before removing: that is not a list read.
    if (href.endsWith('/issues/2')) return response({ labels: [{ name: 'ready' }, { name: label }] })
    if (href.includes('/issues?')) reads += 1
    return response([{ number: 2, title: 'Mission 2', labels: [{ name: 'ready' }, { name: label }], type: { name: 'Feature' } }])
  }

  const first = await listAll([project], { fetchImpl })
  assert.equal(first.missions[0].points, 3)
  assert.equal(reads, 1)

  // The write does not read; the next list must re-read and see the new size.
  await setPoints(project, 'MIS-2', { points: 8, fetchImpl })
  assert.equal(reads, 1)
  label = 'sp:8'

  const second = await listAll([project], { fetchImpl })
  assert.equal(reads, 2)
  assert.equal(second.missions[0].points, 8)
})

test('a points write also clears the done missions scope', async () => {
  const project = { ...PROJECT_OK, map: { ...MAP, points: 'sp:' } }
  const declaredKeys = new Set(['MIS-2'])
  let reads = 0
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.includes('/labels')) return response({})
    if (href.endsWith('/issues/2')) return response({ labels: [{ name: 'done' }] })
    if (href.includes('/issues?')) reads += 1
    return response([{ number: 2, title: 'Mission 2', state: 'closed', labels: [{ name: 'done' }] }])
  }

  await listAll([project], { fetchImpl, declaredKeys, scope: 'done' })
  await listAll([project], { fetchImpl, declaredKeys, scope: 'done' })
  assert.equal(reads, 1)

  await setPoints(project, 'MIS-2', { points: 8, fetchImpl })
  await listAll([project], { fetchImpl, declaredKeys, scope: 'done' })
  assert.equal(reads, 2)
})

test('a tracker without a points writer refuses instead of pretending', async () => {
  await assert.rejects(
    () => setPoints({ id: 'x', tracker: 'notion', map: MAP }, 'MIS-2', { points: 3 }),
    /unknown tracker: notion/,
  )
})

test('pointsOf gives the native form of the project, or nothing', () => {
  assert.equal(pointsOf({ ...PROJECT_OK, map: { ...MAP, points: 'sp:' } }), 'sp:')
  assert.equal(pointsOf(PROJECT_OK), null)
  assert.equal(pointsOf(PROJECT_JIRA), 'customfield_10016')
})

/** The current account, then the issues: comments are routed by the caller. */
function routeWithComments(issues, comment) {
  return async (url) => {
    const target = String(url)
    if (target.endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    if (target.includes('/comments')) return comment(target)
    return response(issues)
  }
}

const BLOCKED_ISSUE = { number: 7, title: 'blocked', labels: [{ name: 'ready' }, { name: 'blocked' }], type: { name: 'Feature' } }
const FREE_ISSUE = { number: 8, title: 'free', labels: [{ name: 'ready' }], type: { name: 'Feature' } }

test('a blocked mission carries the reason from its latest comment', async () => {
  const calls = []
  const fetchImpl = routeWithComments([BLOCKED_ISSUE, FREE_ISSUE], (url) => {
    calls.push(url)
    return response([{
      user: { login: 'slucienvauthier-so' },
      body: 'Waiting for the data ticket.',
      created_at: '2026-11-11T09:00:00Z',
      html_url: 'https://github.com/daedalforge/missions/issues/7#issuecomment-1',
    }])
  })

  const { missions, errors } = await listAll([PROJECT_OK], { fetchImpl })

  assert.deepEqual(errors, [])
  assert.deepEqual(missions.find((mission) => mission.key === 'MIS-7').blockedReason, {
    state: 'found',
    author: 'slucienvauthier-so',
    body: 'Waiting for the data ticket.',
    createdAt: '2026-11-11T09:00:00Z',
    url: 'https://github.com/daedalforge/missions/issues/7#issuecomment-1',
  })
  assert.equal(missions.find((mission) => mission.key === 'MIS-8').blockedReason, undefined)
  assert.equal(calls.length, 1)
})

test('a refused comment makes only that reason unavailable', async () => {
  const fetchImpl = routeWithComments([BLOCKED_ISSUE], () => ({
    ok: false,
    status: 403,
    headers: { get: () => null },
    text: async () => JSON.stringify({ message: 'Forbidden' }),
  }))

  const { missions, errors } = await listAll([PROJECT_OK], { fetchImpl })

  assert.deepEqual(errors, [])
  assert.deepEqual(missions[0].blockedReason, {
    state: 'unavailable',
    author: null,
    body: '',
    createdAt: null,
    url: null,
  })
})

test('a blocked mission without a comment says the reason is not written', async () => {
  const fetchImpl = routeWithComments([BLOCKED_ISSUE], () => response([]))

  const { missions } = await listAll([PROJECT_OK], { fetchImpl })

  assert.deepEqual(missions[0].blockedReason, {
    state: 'empty',
    author: null,
    body: '',
    createdAt: null,
    url: null,
  })
})

test('the cached list keeps the reason: a single comment read', async () => {
  let comments = 0
  const fetchImpl = routeWithComments([BLOCKED_ISSUE], () => {
    comments += 1
    return response([{ user: { login: 'slucienvauthier-so' }, body: 'Waiting.', created_at: '2026-11-11T09:00:00Z' }])
  })

  await listAll([PROJECT_OK], { fetchImpl })
  await listAll([PROJECT_OK], { fetchImpl })

  assert.equal(comments, 1)
})

test('a mission held by a dependency alone reads no comment', async () => {
  // Given a mission blocked by the label and a mission held by an incoming
  // Blocks link, without a label.
  const commentReads = []
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith('/myself')) return response({ accountId: 'me' })
    if (href.includes('/comment')) {
      commentReads.push(href)
      return response({ comments: [] })
    }
    return response({
      issues: [
        { key: 'EX-1', fields: { summary: 'Label', status: { name: 'In Progress' }, issuetype: { name: 'Story' }, labels: ['blocked'], updated: '2026-11-10T10:00:00.000+0000' } },
        {
          key: 'EX-2',
          fields: {
            summary: 'Dependency',
            status: { name: 'In Progress' },
            issuetype: { name: 'Story' },
            labels: [],
            issuelinks: [{
              type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
              inwardIssue: { key: 'EX-3', fields: { summary: 'Blocker', status: { name: 'To Do' } } },
            }],
            updated: '2026-11-10T10:00:00.000+0000',
          },
        },
      ],
    })
  }

  // When the list is read.
  const { missions } = await listAll([PROJECT_JIRA], { fetchImpl })

  // Then only the label's mission reads a comment, and the dependency is enough
  // to hold the other.
  assert.equal(commentReads.length, 1)
  assert.match(commentReads[0], /EX-1/)
  assert.equal(missions.find((mission) => mission.key === 'EX-1').blockedByLabel, true)
  const dependency = missions.find((mission) => mission.key === 'EX-2')
  assert.equal(dependency.blocked, true)
  assert.equal(dependency.blockedByLabel, false)
  assert.deepEqual(dependency.blockers.map((blocker) => blocker.key), ['EX-3'])
})

test('the done history does not ask for a reason', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    if (String(url).endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    return response([{ number: 7, title: 'done', state: 'closed', labels: [{ name: 'blocked' }], type: { name: 'Feature' } }])
  }

  const { missions } = await listAll([PROJECT_OK], { fetchImpl, scope: 'done', declaredKeys: new Set(['MIS-7']) })

  assert.equal(missions.length, 1)
  assert.equal(missions[0].blockedReason, undefined)
  assert.equal(calls.filter((url) => url.includes('/comments')).length, 0)
})

test('an open read in flight during forget does not rewrite the memo', async () => {
  // Given a list read started, and the tracker forgotten before its answer
  let calls = 0
  let release
  let entered
  const gate = new Promise((resolve) => { entered = resolve })
  const hold = new Promise((resolve) => { release = resolve })
  let first = true
  const issues = [{ number: 2, title: 'Mission 2', labels: [{ name: 'ready' }] }]
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/user')) return response({ login: 'slucienvauthier-so' })
    calls += 1
    if (first) {
      first = false
      entered()
      await hold
    }
    return response(issues)
  }
  const pending = listAll([PROJECT_OK], { fetchImpl })
  await gate

  // When creation invalidates the open list, then the in-flight read returns
  forget(PROJECT_OK, 'open')
  release()
  const stale = await pending
  assert.deepEqual(stale.missions.map((mission) => mission.key), ['MIS-2'])

  // Then the next read without refresh calls the tracker again, and its memo
  // is no longer the page from before the creation.
  issues.push({ number: 3, title: 'Mission 3', labels: [{ name: 'ready' }] })
  const next = await listAll([PROJECT_OK], { fetchImpl })
  assert.equal(calls, 2)
  assert.deepEqual(next.missions.map((mission) => mission.key), ['MIS-2', 'MIS-3'])

  await listAll([PROJECT_OK], { fetchImpl })
  assert.equal(calls, 2, 'the fresh read is the one that stays cached')
})
