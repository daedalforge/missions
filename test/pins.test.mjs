import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { attachPins, loadPins, PINS_FILE, savePin } from '../lib/pins.js'

/**
 * The pin shelf: one `pins.yml`, a `pinned:` list of keys.
 *
 * These tests write real files in a temporary folder: the file
 * format, the header and the reported errors are part of the contract.
 */
async function fixtures(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'missions-pins-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, content)
  }
  return dir
}

const PINS = 'pinned:\n  - MIS-14\n  - MIS-7\n'

test('the list of pinned keys reads in file order', async (t) => {
  const dir = await fixtures(t, { [PINS_FILE]: PINS })

  const { pinned, errors } = await loadPins(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual([...pinned], ['MIS-14', 'MIS-7'])
})

test('a folder without a file is not an error, just an empty list', async (t) => {
  const dir = await fixtures(t)
  const { pinned, errors } = await loadPins(join(dir, 'absent'))
  assert.equal(pinned.size, 0)
  assert.deepEqual(errors, [])
})

test('a folder passed as a URL is accepted', async (t) => {
  const dir = await fixtures(t, { [PINS_FILE]: PINS })
  const { pinned, errors } = await loadPins(pathToFileURL(`${dir}/`))
  assert.deepEqual(errors, [])
  assert.equal(pinned.has('MIS-7'), true)
})

test('empty or non-text entries are reported, the good ones stay', async (t) => {
  const dir = await fixtures(t, {
    [PINS_FILE]: 'pinned:\n  - MIS-14\n  - ""\n  - 42\n  - "  MIS-7  "\n',
  })

  const { pinned, errors } = await loadPins(dir)
  assert.deepEqual([...pinned], ['MIS-14', 'MIS-7'])
  assert.equal(errors.length, 2)
  assert.ok(errors.every((error) => error.project === 'pins'))
  assert.match(errors[0].message, /pinned entries must be non-empty strings/)
})

test('a broken file is reported and read as empty', async (t) => {
  const dir = await fixtures(t, {
    [PINS_FILE]: 'pinned: [MIS-14\n',
  })

  const { pinned, errors } = await loadPins(dir)
  assert.equal(pinned.size, 0)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].project, 'pins')
  assert.match(errors[0].message, /pins\.yml:/)
})

test('a file that is not a table, or a badly typed list, is reported', async (t) => {
  const dir = await fixtures(t, {
    [`liste/${PINS_FILE}`]: '- MIS-14\n',
    [`type/${PINS_FILE}`]: 'pinned: MIS-14\n',
  })

  const table = await loadPins(join(dir, 'liste'))
  assert.equal(table.pinned.size, 0)
  assert.match(table.errors[0].message, /must be a mapping/)

  const type = await loadPins(join(dir, 'type'))
  assert.equal(type.pinned.size, 0)
  assert.match(type.errors[0].message, /pinned must be a list/)
})

test('pinning creates the file with its header and its list', async (t) => {
  const dir = await fixtures(t)

  const result = await savePin(dir, { key: 'MIS-14', pinned: true })
  assert.deepEqual(result, { key: 'MIS-14', pinned: true })

  const text = await readFile(join(dir, PINS_FILE), 'utf8')
  assert.match(text, /^# Machine pins — never versioned\.\n/)
  assert.match(text, /\npinned:\n  - MIS-14\n$/)

  const { pinned } = await loadPins(dir)
  assert.deepEqual([...pinned], ['MIS-14'])
})

test('pinning then unpinning keeps the order and the other keys', async (t) => {
  const dir = await fixtures(t, {
    [PINS_FILE]: '# Machine pins — never versioned.\n# my note\npinned:\n  - MIS-14\n  - MIS-7\n',
  })

  await savePin(dir, { key: 'MIS-14', pinned: false })
  await savePin(dir, { key: 'MIS-20', pinned: true })

  const text = await readFile(join(dir, PINS_FILE), 'utf8')
  assert.match(text, /# my note/)
  const { pinned } = await loadPins(dir)
  assert.deepEqual([...pinned], ['MIS-7', 'MIS-20'])
})

test('an empty key or a non-boolean flag is refused, nothing is written', async (t) => {
  const dir = await fixtures(t)

  await assert.rejects(savePin(dir, { key: '  ', pinned: true }), (error) => error.status === 400 && /key is missing/.test(error.message))
  await assert.rejects(savePin(dir, { key: 'MIS-14', pinned: 'yes' }), (error) => error.status === 400 && /pinned must be a boolean/.test(error.message))
  await assert.rejects(savePin(dir, { key: 'MIS-14' }), (error) => error.status === 400)

  const { pinned } = await loadPins(dir)
  assert.equal(pinned.size, 0)
  await assert.rejects(readFile(join(dir, PINS_FILE), 'utf8'), { code: 'ENOENT' })
})

test('a broken file is refused instead of being overwritten', async (t) => {
  const dir = await fixtures(t, { [PINS_FILE]: 'pinned: [MIS-14\n' })

  await assert.rejects(savePin(dir, { key: 'MIS-14', pinned: true }), (error) => error.status === 400)
  const text = await readFile(join(dir, PINS_FILE), 'utf8')
  assert.equal(text, 'pinned: [MIS-14\n')
})

test('two simultaneous pins are not lost', async (t) => {
  const dir = await fixtures(t)

  await Promise.all([
    savePin(dir, { key: 'MIS-14', pinned: true }),
    savePin(dir, { key: 'MIS-7', pinned: true }),
    savePin(dir, { key: 'MIS-14', pinned: false }),
    savePin(dir, { key: 'MIS-20', pinned: true }),
  ])

  const { pinned, errors } = await loadPins(dir)
  assert.deepEqual(errors, [])
  assert.deepEqual([...pinned], ['MIS-7', 'MIS-20'])
})

test('each mission carries its flag, pinned or not', () => {
  const missions = [{ key: 'MIS-14' }, { key: 'MIS-7' }, { key: 'MIS-20' }]
  const attached = attachPins(missions, new Set(['MIS-7']))
  assert.deepEqual(attached.map((mission) => [mission.key, mission.pinned]), [
    ['MIS-14', false],
    ['MIS-7', true],
    ['MIS-20', false],
  ])
  // The entry is not mutated: another tab may reread the same object.
  assert.equal(missions[0].pinned, undefined)
})
