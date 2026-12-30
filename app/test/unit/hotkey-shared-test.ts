import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import * as Os from 'os'
import * as Path from 'path'
import {
  readSharedLayer,
  sharedKeybindingsPath,
  writeSharedBinding,
} from '../../src/lib/hotkeys/shared-keybindings'
import { HotkeyStore } from '../../src/lib/hotkeys/hotkey-store'

describe('the shared keybindings file (~/.madness/keybindings.json)', () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(Path.join(Os.tmpdir(), 'madness-keys-'))
    file = Path.join(dir, 'keybindings.json')
    localStorage.removeItem('hotkey-overrides')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
    localStorage.removeItem('hotkey-overrides')
  })

  it('lives under MADNESS_HOME, else ~/.madness', () => {
    assert.equal(
      sharedKeybindingsPath({ MADNESS_HOME: '/tmp/mh' }, '/Users/me'),
      Path.join('/tmp/mh', 'keybindings.json')
    )
    assert.equal(
      sharedKeybindingsPath({}, '/Users/me'),
      Path.join('/Users/me', '.madness', 'keybindings.json')
    )
  })

  it("reads shared actions under Desktop's ids and leaves other apps' alone", async () => {
    await writeFile(
      file,
      JSON.stringify({
        'open-settings': 'CmdOrCtrl+;',
        'next-tab': 'Ctrl+Tab',
        search: null,
        back: 7,
      })
    )
    const { overrides, problems } = await readSharedLayer(file)
    assert.deepEqual(overrides, {
      'show-preferences': 'CmdOrCtrl+;',
      'find-text': null,
    })
    assert.equal(problems.length, 1, 'the number is reported')
    assert.match(problems[0], /back/)
  })

  it('treats a missing file as empty and says why a broken one is unused', async () => {
    assert.deepEqual(await readSharedLayer(file), {
      overrides: {},
      problems: [],
    })
    await writeFile(file, '[1, 2]')
    const { overrides, problems } = await readSharedLayer(file)
    assert.deepEqual(overrides, {})
    assert.match(problems[0], /not a JSON object/)
  })

  it("writes one action and keeps every other app's entries", async () => {
    await writeFile(file, JSON.stringify({ 'next-tab': 'Ctrl+Tab' }))
    await writeSharedBinding('show-preferences', 'CmdOrCtrl+;', file)
    await writeSharedBinding('find-text', null, file)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
      'next-tab': 'Ctrl+Tab',
      'open-settings': 'CmdOrCtrl+;',
      search: null,
    })
    await writeSharedBinding('find-text', undefined, file)
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8'))), [
      'next-tab',
      'open-settings',
    ])
  })

  it("won't overwrite a file it couldn't read", async () => {
    await writeFile(file, 'not json')
    await assert.rejects(
      writeSharedBinding('show-preferences', 'CmdOrCtrl+;', file)
    )
    assert.equal(await readFile(file, 'utf8'), 'not json')
  })

  it("is a layer between Desktop's defaults and its own settings", async () => {
    await writeFile(file, JSON.stringify({ 'open-settings': 'CmdOrCtrl+;' }))
    const store = new HotkeyStore(file)
    await store.ready
    assert.equal(store.getEffectiveBinding('show-preferences'), 'CmdOrCtrl+;')
    assert.equal(store.getSource('show-preferences'), 'shared')
    assert.equal(store.getSource('find-text'), 'default')

    // Desktop's own setting wins; resetting it hands back to the shared one.
    store.setBinding('show-preferences', 'CmdOrCtrl+Shift+,')
    assert.equal(
      store.getEffectiveBinding('show-preferences'),
      'CmdOrCtrl+Shift+,'
    )
    assert.equal(store.getSource('show-preferences'), 'app')
    store.resetBinding('show-preferences')
    assert.equal(store.getEffectiveBinding('show-preferences'), 'CmdOrCtrl+;')
  })

  it('shares a binding with every app, and unshares it', async () => {
    const store = new HotkeyStore(file)
    await store.ready
    assert.ok(store.isShareable('find-text'))
    assert.ok(
      !store.isShareable('push'),
      "Desktop's own actions stay Desktop's"
    )

    store.setBinding('find-text', 'CmdOrCtrl+Shift+F')
    await store.shareBinding('find-text')
    assert.equal(
      JSON.parse(await readFile(file, 'utf8')).search,
      'CmdOrCtrl+Shift+F'
    )
    assert.equal(
      store.getSource('find-text'),
      'shared',
      'Desktop follows the shared one now'
    )
    assert.ok(!store.hasOverride('find-text'))

    await store.unshareBinding('find-text')
    assert.equal(store.getSource('find-text'), 'default')
    assert.equal(store.getEffectiveBinding('find-text'), 'CmdOrCtrl+F')
  })

  it('picks up a change another app made', async () => {
    const store = new HotkeyStore(file)
    await store.ready
    let told = 0
    store.onDidChange(() => told++)
    await writeFile(file, JSON.stringify({ back: 'Alt+Left' }))
    assert.ok(await store.reloadShared())
    assert.equal(store.getEffectiveBinding('navigate-repo-back'), 'Alt+Left')
    assert.equal(told, 1)
    assert.ok(!(await store.reloadShared()), 'nothing new the second time')
  })
})
