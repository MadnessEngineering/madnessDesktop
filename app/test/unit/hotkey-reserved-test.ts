import { describe, it } from 'node:test'
import assert from 'node:assert'
import {
  isReservedBinding,
  normalizeAccelerator,
  reservedBindingsFor,
} from '../../src/lib/hotkeys/accelerator-utils'
import { DefaultActionDefinitions } from '../../src/lib/hotkeys/default-bindings'
import MadnessSharedActions from '../../src/lib/hotkeys/madness-shared-actions.json'

describe('reserved bindings (madness-sdk shared spec)', () => {
  it('reads the vendored spec', () => {
    assert.equal(MadnessSharedActions.version, 1)
    assert.ok(MadnessSharedActions.reserved.length >= 4)
  })

  it('reserves the keys every platform shares', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const reserved = reservedBindingsFor(platform)
      assert.ok(reserved.has(normalizeAccelerator('CmdOrCtrl+Q')), platform)
      assert.ok(reserved.has(normalizeAccelerator('CmdOrCtrl+Tab')), platform)
    }
  })

  it('scopes platform keys to their platform', () => {
    const mac = reservedBindingsFor('darwin')
    const windows = reservedBindingsFor('win32')
    assert.ok(mac.has(normalizeAccelerator('CmdOrCtrl+H')))
    assert.ok(mac.has(normalizeAccelerator('CmdOrCtrl+M')))
    assert.ok(!windows.has(normalizeAccelerator('CmdOrCtrl+H')))
    assert.ok(windows.has(normalizeAccelerator('Alt+F4')))
    assert.ok(!mac.has(normalizeAccelerator('Alt+F4')))
  })

  it('matches whatever order the modifiers come in', () => {
    // Stored unnormalized before, CmdOrCtrl+Shift+Tab was never caught.
    assert.ok(isReservedBinding('CmdOrCtrl+Shift+Tab'))
    assert.ok(isReservedBinding('Shift+CmdOrCtrl+Tab'))
    assert.ok(!isReservedBinding('CmdOrCtrl+Shift+N'))
  })

  it('never reserves a key Desktop binds by default', () => {
    for (const action of DefaultActionDefinitions) {
      const binding = __DARWIN__
        ? action.darwinDefaultBinding ?? action.defaultBinding
        : action.defaultBinding
      if (binding) {
        assert.ok(!isReservedBinding(binding), `${action.id}: ${binding}`)
      }
    }
  })
})
