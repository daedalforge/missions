import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { HttpError, requestJson } from '../http.js'
import { BLOCKED_LABEL, invertMap, normalizeIssue } from '../mission.js'

const execFileAsync = promisify(execFile)
const BASE_FIELDS = ['summary', 'status', 'issuetype', 'parent', 'updated', 'priority', 'labels', 'issuelinks']
const MAX_PAGES = 5
const PAGE_SIZE = 100

/**
 * Scoped API tokens (`ATATT…`) authenticate only through the Atlassian
 * gateway, never against `https://<site>.atlassian.net/rest/api/3/…` (401).
 */
const GATEWAY = 'https://api.atlassian.com/ex/jira'

export const id = 'jira'

let tokenCache = null
const cloudIds = new Map()

/**
 * Jira token, never written to disk.
 *
 * Order: `JIRA_API_TOKEN`, then the machine keychain (`atlassian-token`).
 */
export async function token() {
  if (tokenCache) return tokenCache
  const fromEnv = process.env.JIRA_API_TOKEN
  if (fromEnv && fromEnv.trim()) {
    tokenCache = fromEnv.trim()
    return tokenCache
  }
  const service = process.env.ATLASSIAN_KEYCHAIN_SERVICE || 'atlassian-token'
  try {
    const { stdout } = await execFileAsync('security', ['find-generic-password', '-s', service, '-w'], {
      timeout: 10000,
    })
    const value = String(stdout ?? '').trim()
    if (!value) throw new Error('empty')
    tokenCache = value
    return tokenCache
  } catch {
    throw new Error(`Jira token not found: keychain "${service}" or JIRA_API_TOKEN`)
  }
}

export function forgetToken() {
  tokenCache = null
  cloudIds.clear()
}

/** Account address: the project's `jira.email`, else the environment. */
export function accountEmail(project) {
  return project?.jira?.email || process.env.JIRA_EMAIL || process.env.ATLASSIAN_EMAIL || null
}

/** Site URL without trailing slash; it stays the human-facing browse base. */
function siteOf(project) {
  const site = project?.jira?.site
  if (!site) throw new Error(`project ${project?.id}: jira.site is required`)
  return String(site).replace(/\/+$/, '')
}

/**
 * API base for the project: the gateway, keyed by the tenant cloudId.
 *
 * `jira.cloud_id` skips the lookup; otherwise `GET /_edge/tenant_info` gives it,
 * once per site.
 */
async function apiBase(project, { signal, fetchImpl }) {
  const declared = project?.jira?.cloud_id
  if (declared) return `${GATEWAY}/${declared}`

  const site = siteOf(project)
  const known = cloudIds.get(site)
  if (known) return `${GATEWAY}/${known}`

  const { body } = await requestJson(`${site}/_edge/tenant_info`, { signal, fetchImpl, label: 'Jira' })
  const cloudId = body?.cloudId
  if (!cloudId) {
    throw new Error(`project ${project.id}: Jira cloudId not resolved; set jira.cloud_id in projects.yml`)
  }
  cloudIds.set(site, String(cloudId))
  return `${GATEWAY}/${cloudId}`
}

/**
 * Prove the identity before reading, and return it.
 *
 * This site answers anonymous JQL searches with `200 {"issues": []}`, so a dead
 * token would show an empty list. `/myself` is the one call that needs an
 * identity, and its 401 already reads `Jira token missing or invalid`; a 403
 * keeps its own message, which is about permissions, not a dead token. The body
 * also carries the `accountId` a created issue is assigned to.
 */
async function identity(base, options) {
  const { body } = await requestJson(`${base}/rest/api/3/myself`, { ...options, label: 'Jira' })
  return body ?? null
}

async function ensureIdentity(base, options) {
  await identity(base, options)
}

/**
 * An epic is a container, not a mission.
 *
 * Jira types it above the standard issues (`hierarchyLevel` 1; higher levels
 * exist on Premium), which is the type's nature, not its name: no `Epic`
 * string enters the code, and the project's `map.types` keeps deciding what a
 * mission type is. Epics are still read — the JQL does not filter them — then
 * dropped here; each mission's `epic` label keeps feeding the Epic filter.
 */
function isEpic(fields) {
  return Number(fields?.issuetype?.hierarchyLevel) >= 1
}

/** List the unresolved missions of a Jira project. */
export async function list(project, { signal, fetchImpl = fetch } = {}) {
  const prefix = project.reference
  const site = siteOf(project)
  if (!prefix) throw new Error(`project ${project.id}: reference is required`)

  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)

  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }

  const base = await apiBase(project, { signal, fetchImpl })
  await ensureIdentity(base, { headers, signal, fetchImpl })

  const pointsField = project.jira?.story_points_field || 'customfield_10016'
  const fields = [...BASE_FIELDS, pointsField].join(',')
  const jql = `project = "${prefix}" AND resolution = Unresolved AND assignee = currentUser() ORDER BY updated DESC`
  const issues = await search(base, jql, { fields, headers, signal, fetchImpl })

  const inverse = invertMap(project.map)
  return toMissions(project, issues, { site, pointsField, inverse })
}

/**
 * List the declared missions of a Jira project, closed ones included.
 *
 * The keys are the whole question: one JQL per batch, whatever the resolution.
 * The caller keeps what the project maps on `done`, so an issue still open
 * under a declared key (a folder kept for a reopened mission) comes back
 * untouched by this filter. The batch size keeps the query short on every
 * site; the declared folders are local and counted in tens.
 */
export async function listDone(project, keys, { signal, fetchImpl = fetch } = {}) {
  const prefix = project.reference
  const site = siteOf(project)
  if (!prefix) throw new Error(`project ${project.id}: reference is required`)

  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)

  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }

  const base = await apiBase(project, { signal, fetchImpl })
  await ensureIdentity(base, { headers, signal, fetchImpl })

  const pointsField = project.jira?.story_points_field || 'customfield_10016'
  const fields = [...BASE_FIELDS, pointsField].join(',')
  const issues = []
  for (let index = 0; index < keys.length; index += 40) {
    const batch = keys.slice(index, index + 40)
    const jql = `key in (${batch.map((key) => `"${key}"`).join(', ')})`
    issues.push(...(await search(base, jql, { fields, headers, signal, fetchImpl })))
  }

  const inverse = invertMap(project.map)
  return toMissions(project, issues, { site, pointsField, inverse }).filter((mission) => mission.state === 'done')
}

/**
 * The incoming `Blocks` links of one issue, reduced to the panel's raw shape.
 *
 * Jira states the direction on the link itself: on the blocked issue, the
 * blocker is the `inwardIssue` ("is blocked by"), while the `outwardIssue` is
 * an issue this one frees. The summary and the status come from the linked
 * issue's fields; mapping the status onto a canonical state is
 * `lib/mission.js`'s job, not the adapter's.
 */
function blockedByLinks(links, site) {
  const blockedBy = []
  for (const link of Array.isArray(links) ? links : []) {
    if (link?.type?.name !== 'Blocks') {
      continue
    }
    const blocker = link.inwardIssue
    if (!blocker?.key) {
      continue
    }
    blockedBy.push({
      key: blocker.key,
      title: blocker.fields?.summary ?? '',
      rawState: blocker.fields?.status?.name ?? null,
      url: `${site}/browse/${blocker.key}`,
    })
  }
  return blockedBy
}

/** Normalize the issues of one read; an epic container is dropped like anywhere else. */
function toMissions(project, issues, { site, pointsField, inverse }) {
  return issues.filter((issue) => !isEpic(issue.fields)).map((issue) => {
    const issueFields = issue.fields ?? {}
    return normalizeIssue({
      project,
      key: issue.key,
      number: null,
      title: issueFields.summary ?? '',
      rawState: issueFields.status?.name ?? null,
      rawType: issueFields.issuetype?.name ?? null,
      rawPriority: issueFields.priority?.name ?? null,
      rawPoints: issueFields[pointsField] ?? null,
      rawLabels: issueFields.labels ?? [],
      rawBlockers: blockedByLinks(issueFields.issuelinks, site),
      epic: issueFields.parent?.key
        ? `${issueFields.parent.key}${issueFields.parent.fields?.summary ? ` · ${issueFields.parent.fields.summary}` : ''}`
        : null,
      url: `${site}/browse/${issue.key}`,
      updatedAt: issueFields.updated ?? null,
      inverse,
    })
  })
}

/**
 * Create one issue as a mission.
 *
 * The status is never written: Jira gives the project's initial status, which
 * `projects.yml` projects on `to-refine` (C3). The identity call also yields the
 * `accountId` the issue is assigned to, because a Jira issue with no assignee
 * would not appear in the panel's open list.
 */
export async function create(project, payload, { signal, fetchImpl = fetch } = {}) {
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  const prefix = project.reference
  if (!prefix) throw new Error(`project ${project.id}: reference is required`)

  const mappedType = project.map?.types?.[payload.type]
  // A reading map may accept several native names for one type; a creation
  // writes one, and the first is the canonical name of the type.
  const nativeType = Array.isArray(mappedType) ? mappedType[0] : mappedType
  if (!nativeType) throw new Error(`project ${project.id}: no native type for ${payload.type}`)
  const priority = project.map?.priorities?.[payload.priority]
  if (!priority) throw new Error(`project ${project.id}: no priority for ${payload.priority}`)

  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const site = siteOf(project)
  const base = await apiBase(project, { signal, fetchImpl })
  const me = await identity(base, { headers, signal, fetchImpl })
  const accountId = me?.accountId
  if (!accountId) throw new Error('Jira: the authenticated account has no accountId')

  const fields = {
    project: { key: prefix },
    summary: payload.title,
    issuetype: { name: nativeType },
    priority: { name: priority },
    assignee: { accountId },
  }
  if (payload.description) fields.description = adf(payload.description)
  if (payload.epic) fields.parent = { key: String(payload.epic) }

  const { body } = await requestJson(`${base}/rest/api/3/issue`, {
    headers,
    signal,
    fetchImpl,
    label: 'Jira',
    method: 'POST',
    body: { fields },
  })
  if (!body?.key) throw new Error('Jira: unexpected response (created issue expected)')
  return { key: body.key, tracker: 'jira', reference: prefix, number: null, url: `${site}/browse/${body.key}` }
}

/** The epics a new mission can be attached to, as `{ id, label }`. */
export async function epics(project, { signal, fetchImpl = fetch } = {}) {
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  const prefix = project.reference
  if (!prefix) throw new Error(`project ${project.id}: reference is required`)

  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const base = await apiBase(project, { signal, fetchImpl })
  await ensureIdentity(base, { headers, signal, fetchImpl })

  const jql = `project = "${prefix}" AND issuetype = Epic ORDER BY created ASC`
  const issues = await search(base, jql, { fields: 'summary', headers, signal, fetchImpl })
  return issues
    .map((issue) => ({ id: issue.key, label: `${issue.key} · ${issue.fields?.summary ?? ''}`.trim() }))
    .filter((epic) => epic.id)
}

/**
 * Read the newest comment of one issue.
 *
 * `orderBy=-created` with `maxResults=1` asks the server for the current one
 * directly; a site that ignores the order still returns its first comment, so
 * the caller treats a mis-sorted answer as a reason read as-is. The body is ADF
 * on v3: it is flattened to text (paragraphs, breaks, mentions, cards), and an
 * empty body yields `null` like an issue without comments.
 */
export async function latestComment(project, key, { signal, fetchImpl = fetch } = {}) {
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  const site = siteOf(project)

  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }

  const base = await apiBase(project, { signal, fetchImpl })
  const url = new URL(`${base}/rest/api/3/issue/${encodeURIComponent(key)}/comment`)
  url.searchParams.set('maxResults', '1')
  url.searchParams.set('orderBy', '-created')

  const { body } = await requestJson(url.toString(), { headers, signal, fetchImpl, label: 'Jira' })
  const comment = Array.isArray(body?.comments) ? body.comments[0] : null
  if (!comment) return null
  const text = adfText(comment.body).trim()
  if (!text) return null
  const browse = `${site}/browse/${key}`
  return {
    author: comment.author?.displayName ?? null,
    body: text,
    createdAt: comment.created ?? null,
    url: comment.id === undefined || comment.id === null ? browse : `${browse}?focusedCommentId=${comment.id}`,
  }
}

/**
 * Flatten an ADF comment body to text.
 *
 * Only what a reason needs is kept: paragraphs and headings become lines, a
 * hard break breaks, a mention shows its readable text, an inline card its URL.
 * Unknown nodes keep their content, so a nested paragraph is never lost.
 */
function adfText(node) {
  if (!node) return ''
  if (Array.isArray(node)) return node.map(adfText).join('')
  switch (node.type) {
    case 'text':
      return node.text ?? ''
    case 'hardBreak':
      return '\n'
    case 'mention':
      return node.attrs?.text ?? (node.attrs?.displayName ? `@${node.attrs.displayName}` : '')
    case 'inlineCard':
      return node.attrs?.url ?? ''
    case 'paragraph':
    case 'heading':
    case 'codeBlock':
      return `${adfText(node.content ?? [])}\n`
    case 'bulletList':
    case 'orderedList':
      return (node.content ?? []).map((item) => `${adfText(item).trim()}\n`).join('')
    default:
      return adfText(node.content ?? [])
  }
}

/**
 * Set or clear the blocked label on one issue, and post the reason.
 *
 * Labels live in `fields.labels`; `update.labels` adds or removes one without
 * echoing the others back. A comment body must be ADF on v3 — a plain string is
 * refused, so the reason becomes one paragraph per line.
 */
export async function setBlocked(project, key, { blocked, message = '', signal, fetchImpl = fetch } = {}) {
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)

  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const site = siteOf(project)
  const base = await apiBase(project, { signal, fetchImpl })
  const issue = `${base}/rest/api/3/issue/${encodeURIComponent(key)}`
  const options = { headers, signal, fetchImpl, label: 'Jira' }

  await requestJson(issue, {
    ...options,
    method: 'PUT',
    body: { update: { labels: [blocked ? { add: BLOCKED_LABEL } : { remove: BLOCKED_LABEL }] } },
  })
  if (!blocked) return { key, blocked: false, comment: null }

  const reason = String(message ?? '').trim()
  if (!reason) return { key, blocked: true, comment: null }
  const { body } = await requestJson(`${issue}/comment`, { ...options, method: 'POST', body: { body: adf(reason) } })
  const browse = `${site}/browse/${key}`
  const commentId = body?.id ?? null
  // Same navigation permalink as a read, never the REST URL: the card opens the
  // ticket, not a JSON endpoint.
  return { key, blocked: true, comment: commentId === null ? browse : `${browse}?focusedCommentId=${commentId}` }
}

/**
 * Move one issue to another priority.
 *
 * Jira holds the priority in `fields.priority`; the project map declares the
 * tracker's own name for each canonical word. One PUT replaces it — there is no
 * label to remove first, and no comment to post.
 */
export async function setPriority(project, key, { value, signal, fetchImpl = fetch } = {}) {
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  const target = String(value ?? '').trim()
  if (!target) throw new Error(`project ${project.id}: priority value is missing`)

  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const base = await apiBase(project, { signal, fetchImpl })
  await requestJson(`${base}/rest/api/3/issue/${encodeURIComponent(key)}`, {
    headers,
    signal,
    fetchImpl,
    label: 'Jira',
    method: 'PUT',
    body: { fields: { priority: { name: target } } },
  })
  return { key, value: target }
}

/** The field a size is written to: the project's own, or the site's usual one. */
export function pointsOf(project) {
  return project.jira?.story_points_field || 'customfield_10016'
}

/**
 * Set the story points of one issue, in the project's own field.
 *
 * The field is the project's declaration (`story_points_field`), defaulting to
 * the site's usual one; one PUT replaces its value, so there is no label to
 * remove first and no comment to post. The field name comes back with the
 * answer: the caller may show what was written, and no screen guesses it.
 */
export async function setPoints(project, key, { points, signal, fetchImpl = fetch } = {}) {
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  if (!Number.isFinite(points) || points <= 0) throw new Error('Jira: points value is missing')

  const pointsField = pointsOf(project)
  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const base = await apiBase(project, { signal, fetchImpl })
  await requestJson(`${base}/rest/api/3/issue/${encodeURIComponent(key)}`, {
    headers,
    signal,
    fetchImpl,
    label: 'Jira',
    method: 'PUT',
    body: { fields: { [pointsField]: points } },
  })
  return { key, field: pointsField }
}

/**
 * Read one ticket for the validation session.
 *
 * The session judges fields, description and comments; the token and the ADF
 * never leave the host. The description is flattened to text, and the comments
 * keep their author, date and permalink: the brief requires a proof, and a
 * quote must be checkable.
 */
export async function readTicket(project, key, { signal, fetchImpl = fetch } = {}) {
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const base = await apiBase(project, { signal, fetchImpl })
  const site = siteOf(project)
  const pointsField = pointsOf(project)
  const fields = [...BASE_FIELDS, pointsField, 'description', 'assignee', 'created', 'reporter'].join(',')
  const issue = `${base}/rest/api/3/issue/${encodeURIComponent(key)}`
  const options = { headers, signal, fetchImpl, label: 'Jira' }
  const [{ body }, comments] = await Promise.all([
    requestJson(`${issue}?fields=${fields}`, options),
    readComments(issue, key, site, options),
  ])
  const issueFields = body?.fields ?? {}
  const inverse = invertMap(project.map)
  const mapped = (map, raw) => (raw === null || raw === undefined ? null : (map.get(String(raw)) ?? null))
  const rawPoints = issueFields[pointsField]
  const points = rawPoints === null || rawPoints === undefined || rawPoints === '' ? null : Number(rawPoints)
  return {
    key: body?.key ?? key,
    tracker: 'jira',
    reference: project.reference ?? null,
    title: issueFields.summary ?? '',
    state: mapped(inverse.states, issueFields.status?.name),
    rawState: issueFields.status?.name ?? null,
    type: mapped(inverse.types, issueFields.issuetype?.name),
    rawType: issueFields.issuetype?.name ?? null,
    priority: mapped(inverse.priorities, issueFields.priority?.name),
    rawPriority: issueFields.priority?.name ?? null,
    points: Number.isFinite(points) ? points : null,
    labels: Array.isArray(issueFields.labels) ? issueFields.labels : [],
    assignee: issueFields.assignee?.displayName ?? null,
    reporter: issueFields.reporter?.displayName ?? null,
    created: issueFields.created ?? null,
    epic: issueFields.parent?.key
      ? `${issueFields.parent.key}${issueFields.parent.fields?.summary ? ` · ${issueFields.parent.fields.summary}` : ''}`
      : null,
    url: `${site}/browse/${body?.key ?? key}`,
    updated: issueFields.updated ?? null,
    description: adfText(issueFields.description).trim(),
    comments,
  }
}

/** Every comment of one issue, paginated; the body is ADF and flattened to text. */
async function readComments(issue, key, site, options) {
  const comments = []
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(`${issue}/comment`)
    url.searchParams.set('startAt', String(comments.length))
    url.searchParams.set('maxResults', String(PAGE_SIZE))
    url.searchParams.set('orderBy', 'created')
    const { body } = await requestJson(url.toString(), options)
    const batch = Array.isArray(body?.comments) ? body.comments : []
    for (const comment of batch) {
      comments.push({
        author: comment.author?.displayName ?? null,
        createdAt: comment.created ?? null,
        body: adfText(comment.body).trim(),
        url: comment.id === undefined || comment.id === null
          ? `${site}/browse/${key}`
          : `${site}/browse/${key}?focusedCommentId=${comment.id}`,
      })
    }
    const total = Number(body?.total ?? 0)
    if (batch.length < PAGE_SIZE || comments.length >= total) break
  }
  return comments
}

/**
 * Apply one validated correction to the description, in place.
 *
 * A full rewrite would reformat the rest of the ticket: the route replaces the
 * exact passage the requester validated, inside one ADF text node, so every
 * other node keeps its words and its formatting. The `updated` stamp the
 * session read is required: a ticket edited meanwhile answers 409 instead of
 * being overwritten. A passage found zero or several times answers 422, never a
 * guess.
 */
export async function replaceInDescription(project, key, { find, replace, expectedUpdated, signal, fetchImpl = fetch } = {}) {
  const needle = String(find ?? '')
  if (!needle) throw Object.assign(new Error('find is missing'), { status: 400 })
  const replacement = String(replace ?? '')
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const base = await apiBase(project, { signal, fetchImpl })
  const issue = `${base}/rest/api/3/issue/${encodeURIComponent(key)}`
  const options = { headers, signal, fetchImpl, label: 'Jira' }
  const { body } = await requestJson(`${issue}?fields=description,updated`, options)
  const issueFields = body?.fields ?? {}
  if (expectedUpdated !== undefined && expectedUpdated !== null && String(issueFields.updated ?? '') !== String(expectedUpdated)) {
    throw Object.assign(new Error('the ticket changed since the read; read it again before writing'), { status: 409 })
  }
  const description = issueFields.description
  if (!description || typeof description !== 'object' || !Array.isArray(description.content)) {
    throw Object.assign(new Error('the ticket has no ADF description to edit'), { status: 422 })
  }
  const found = countText(description, needle)
  if (found === 0) {
    throw Object.assign(new Error(`passage not found in the description: ${preview(needle)}`), { status: 422 })
  }
  if (found > 1) {
    throw Object.assign(
      new Error(`passage is ambiguous (${found} occurrences); quote a shorter exact passage`),
      { status: 422 },
    )
  }
  replaceTextOnce(description, null, needle, replacement)
  await requestJson(issue, { ...options, method: 'PUT', body: { fields: { description } } })
  const { body: after } = await requestJson(`${issue}?fields=updated,description`, options)
  return {
    key,
    updated: after?.fields?.updated ?? null,
    description: adfText(after?.fields?.description).trim(),
  }
}

/** Post the dated validation record as a comment; the body is ADF. */
export async function addComment(project, key, { text, signal, fetchImpl = fetch } = {}) {
  const body = String(text ?? '')
  if (!body.trim()) throw Object.assign(new Error('comment is empty'), { status: 400 })
  const user = accountEmail(project)
  if (!user) throw new Error(`project ${project.id}: jira.email is required (or JIRA_EMAIL)`)
  const password = await token()
  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
  }
  const base = await apiBase(project, { signal, fetchImpl })
  const site = siteOf(project)
  const { body: created } = await requestJson(`${base}/rest/api/3/issue/${encodeURIComponent(key)}/comment`, {
    headers,
    signal,
    fetchImpl,
    label: 'Jira',
    method: 'POST',
    body: { body: adf(body) },
  })
  const id = created?.id
  return {
    key,
    url: id === undefined || id === null
      ? `${site}/browse/${key}`
      : `${site}/browse/${key}?focusedCommentId=${id}`,
  }
}

/** How many times a literal passage appears in the text nodes of an ADF tree. */
function countText(node, needle) {
  if (!node || typeof node !== 'object') return 0
  if (node.type === 'text' && typeof node.text === 'string') {
    return node.text.split(needle).length - 1
  }
  let total = 0
  for (const child of node.content ?? []) total += countText(child, needle)
  return total
}

/** Replace one literal passage in the first text node that carries it. */
function replaceTextOnce(node, parent, needle, replacement) {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'text' && typeof node.text === 'string' && node.text.includes(needle)) {
    const next = node.text.replace(needle, replacement)
    // A line break inside a paragraph is a hardBreak, never a raw "\n"; a code
    // block keeps its text as is.
    if (parent && Array.isArray(parent.content) && parent.type !== 'codeBlock' && next.includes('\n')) {
      const index = parent.content.indexOf(node)
      if (index >= 0) {
        parent.content.splice(index, 1, ...inlineNodes(next))
        return true
      }
    }
    node.text = next
    return true
  }
  for (const child of node.content ?? []) {
    if (replaceTextOnce(child, node, needle, replacement)) return true
  }
  return false
}

/** Inline ADF nodes for a text that may carry line breaks. */
function inlineNodes(text) {
  const nodes = []
  String(text).split('\n').forEach((line, index) => {
    if (index > 0) nodes.push({ type: 'hardBreak' })
    if (line) nodes.push({ type: 'text', text: line })
  })
  return nodes
}

/** A short, readable excerpt for an error message. */
function preview(text) {
  const value = String(text)
  return value.length > 80 ? `${value.slice(0, 77)}…` : value
}

/** A comment body as ADF: one paragraph per non-empty line. */
function adf(text) {
  const content = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => ({ type: 'paragraph', content: [{ type: 'text', text: line }] }))
  return {
    type: 'doc',
    version: 1,
    content: content.length > 0 ? content : [{ type: 'paragraph', content: [] }],
  }
}

async function search(base, jql, { fields, headers, signal, fetchImpl }) {
  try {
    return await searchJql(base, jql, { fields, headers, signal, fetchImpl })
  } catch (error) {
    // Some Cloud sites still refuse `/search/jql`: fall back to the historical
    // endpoint, paginated with `startAt`.
    if (error instanceof HttpError && (error.status === 404 || error.status === 410)) {
      return searchLegacy(base, jql, { fields, headers, signal, fetchImpl })
    }
    throw error
  }
}

async function searchJql(base, jql, { fields, headers, signal, fetchImpl }) {
  const collected = []
  let nextPageToken = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(`${base}/rest/api/3/search/jql`)
    url.searchParams.set('jql', jql)
    url.searchParams.set('fields', fields)
    url.searchParams.set('maxResults', String(PAGE_SIZE))
    if (nextPageToken) url.searchParams.set('nextPageToken', nextPageToken)

    const { body } = await requestJson(url.toString(), { headers, signal, fetchImpl, label: 'Jira' })
    collected.push(...(body?.issues ?? []))
    nextPageToken = body?.nextPageToken ?? null
    if (!nextPageToken) break
  }
  return collected
}

async function searchLegacy(base, jql, { fields, headers, signal, fetchImpl }) {
  const collected = []
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(`${base}/rest/api/3/search`)
    url.searchParams.set('jql', jql)
    url.searchParams.set('fields', fields)
    url.searchParams.set('startAt', String(page * PAGE_SIZE))
    url.searchParams.set('maxResults', String(PAGE_SIZE))

    const { body } = await requestJson(url.toString(), { headers, signal, fetchImpl, label: 'Jira' })
    const issues = body?.issues ?? []
    collected.push(...issues)
    const total = Number(body?.total ?? 0)
    if (issues.length < PAGE_SIZE || collected.length >= total) break
  }
  return collected
}
