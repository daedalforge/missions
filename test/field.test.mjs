import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const TOOL = fileURLToPath(new URL('../tools/field.mjs', import.meta.url))
const FIXTURE = fileURLToPath(new URL('./fixtures/projects-fields.yml', import.meta.url))

async function run(...args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [TOOL, ...args], { cwd: ROOT })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

test('field.mjs refuses an incomplete usage and explains the command', async () => {
  const result = await run()
  assert.equal(result.code, 2)
  assert.match(result.stderr, /Usage : node tools\/field\.mjs/)
})

test('field.mjs names an unknown key and value before any network call', async () => {
  const unknownKey = await run('state', 'ZZZ-1', 'ready', '--projects', FIXTURE)
  assert.equal(unknownKey.code, 1)
  assert.match(unknownKey.stderr, /no board declares ZZZ-1/)

  const unknownState = await run('state', 'CFG-1', 'shipped', '--projects', FIXTURE)
  assert.equal(unknownState.code, 1)
  assert.match(unknownState.stderr, /is not a workspace state/)

  const unknownPriority = await run('priority', 'CFG-1', 'blocker', '--projects', FIXTURE)
  assert.equal(unknownPriority.code, 1)
  assert.match(unknownPriority.stderr, /is not a workspace priority/)

  const wrongPoints = await run('points', 'CFG-1', '4', '--projects', FIXTURE)
  assert.equal(wrongPoints.code, 1)
  assert.match(wrongPoints.stderr, /is not a size of the scale/)
})

test('field.mjs refuses a board without native status or organization field', async () => {
  const state = await run('state', 'LAB-1', 'ready', '--projects', FIXTURE)
  assert.equal(state.code, 1)
  assert.match(state.stderr, /declares no native statuses \(statuses\)/)

  const priority = await run('priority', 'LAB-1', 'high', '--projects', FIXTURE)
  assert.equal(priority.code, 1)
  assert.match(priority.stderr, /declares no fields\.priority/)
})

test('field.mjs shows the help without reading anything', async () => {
  const result = await run('--help')
  assert.equal(result.code, 0)
  assert.match(result.stdout, /blocked/)
})
