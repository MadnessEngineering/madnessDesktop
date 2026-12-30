import { getObject, setObject } from '../local-storage'
import {
  ActionID,
  HotkeyConflict,
  HotkeyOverridesMap,
  Keybinding,
} from './hotkey-types'
import {
  DefaultActionDefinitions,
  ActionDefinitionMap,
} from './default-bindings'
import { normalizeAccelerator, areAcceleratorsEqual } from './accelerator-utils'
import {
  readSharedLayer,
  sharedIdFor,
  sharedKeybindingsPath,
  writeSharedBinding,
} from './shared-keybindings'

const StorageKey = 'hotkey-overrides'

let globalHotkeyStore: HotkeyStore | null = null

/** Set the app-wide HotkeyStore singleton (called once from App). */
export function setGlobalHotkeyStore(store: HotkeyStore): void {
  globalHotkeyStore = store
}

/** Get the app-wide HotkeyStore singleton. */
export function getGlobalHotkeyStore(): HotkeyStore {
  if (!globalHotkeyStore) {
    throw new Error(
      'getGlobalHotkeyStore called before setGlobalHotkeyStore — ' +
        'ensure App initializes the store first'
    )
  }
  return globalHotkeyStore
}

/** Where an action's binding comes from. */
export type BindingSource = 'app' | 'shared' | 'default'

/**
 * Manages hotkey bindings: Desktop's defaults, then the shared layer every
 * Madness app reads (~/.madness/keybindings.json, its shared actions), then
 * Desktop's own overrides (localStorage), which win. Detects conflicts.
 */
export class HotkeyStore {
  private overrides: HotkeyOverridesMap = {}
  private shared: HotkeyOverridesMap = {}
  private sharedProblems: ReadonlyArray<string> = []
  private effectiveBindings: Map<string, Keybinding | null> = new Map()
  private listeners: Array<() => void> = []

  /** Settles once the shared layer has been read the first time. */
  public readonly ready: Promise<void>

  /** `sharedPath`: the shared file (null: no shared layer; tests). */
  public constructor(
    private readonly sharedPath: string | null = sharedKeybindingsPath()
  ) {
    this.load()
    this.recompute()
    // The shared layer arrives a moment later (file reads are async here);
    // listeners hear about it like any change.
    this.ready = this.reloadShared().then(
      () => undefined,
      () => undefined
    )
    // Another app (or a hand edit) may change the shared file: look again
    // when Desktop comes back to the front.
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('focus', () => {
        this.reloadShared()
      })
    }
  }

  /**
   * Load overrides from localStorage.
   */
  private load(): void {
    const stored = getObject<HotkeyOverridesMap>(StorageKey)
    this.overrides = stored ?? {}
  }

  /**
   * Read the shared file again; recompute and tell listeners if it changed
   * anything. Answers whether it did.
   */
  public async reloadShared(): Promise<boolean> {
    const layer = await readSharedLayer(this.sharedPath)
    const changed =
      JSON.stringify(layer.overrides) !== JSON.stringify(this.shared) ||
      JSON.stringify(layer.problems) !== JSON.stringify(this.sharedProblems)
    this.shared = layer.overrides
    this.sharedProblems = layer.problems
    if (changed) {
      this.recompute()
      this.notifyListeners()
    }
    return changed
  }

  /** What was wrong with the shared file, if anything. */
  public getSharedProblems(): ReadonlyArray<string> {
    return this.sharedProblems
  }

  /** The shared file's path (null: none). */
  public getSharedPath(): string | null {
    return this.sharedPath
  }

  /**
   * Persist overrides to localStorage.
   */
  private save(): void {
    setObject(StorageKey, this.overrides)
    this.recompute()
    this.notifyListeners()
  }

  /**
   * Recompute effective bindings from defaults + overrides.
   */
  private recompute(): void {
    this.effectiveBindings = new Map()
    for (const def of DefaultActionDefinitions) {
      if (def.id in this.overrides) {
        this.effectiveBindings.set(def.id, this.overrides[def.id])
      } else if (def.id in this.shared) {
        this.effectiveBindings.set(def.id, this.shared[def.id])
      } else {
        this.effectiveBindings.set(def.id, def.defaultBinding)
      }
    }
  }

  /** Where an action's binding comes from: Desktop, every app, or default. */
  public getSource(id: ActionID): BindingSource {
    if (id in this.overrides) {
      return 'app'
    }
    return id in this.shared ? 'shared' : 'default'
  }

  /** Is this one of the shared actions every Madness app has? */
  public isShareable(id: ActionID): boolean {
    return sharedIdFor(id) !== undefined
  }

  /**
   * Use this action's current binding in every Madness app: write it to the
   * shared file and drop Desktop's own override (so Desktop follows the
   * shared one too).
   */
  public async shareBinding(id: ActionID): Promise<void> {
    await writeSharedBinding(id, this.getEffectiveBinding(id), this.sharedPath)
    delete this.overrides[id]
    setObject(StorageKey, this.overrides)
    await this.reloadShared()
    this.recompute()
    this.notifyListeners()
  }

  /**
   * Take this action out of the shared file: every app that doesn't set it
   * itself goes back to its own default.
   */
  public async unshareBinding(id: ActionID): Promise<void> {
    await writeSharedBinding(id, undefined, this.sharedPath)
    await this.reloadShared()
    this.recompute()
    this.notifyListeners()
  }

  /**
   * Get the effective binding for a single action.
   */
  public getEffectiveBinding(id: ActionID): Keybinding | null {
    return this.effectiveBindings.get(id) ?? null
  }

  /**
   * Get all effective bindings.
   */
  public getEffectiveBindings(): ReadonlyMap<string, Keybinding | null> {
    return this.effectiveBindings
  }

  /**
   * Get only menu-action bindings (for sending to main process).
   * Returns a plain object mapping action ID → accelerator string.
   */
  public getMenuAccelerators(): Record<string, string | null> {
    const result: Record<string, string | null> = {}
    for (const def of DefaultActionDefinitions) {
      if (def.isMenuAction) {
        result[def.id] = this.effectiveBindings.get(def.id) ?? null
      }
    }
    return result
  }

  /**
   * Get only non-menu bindings (for the renderer keyboard listener).
   */
  public getNonMenuBindings(): Map<string, Keybinding | null> {
    const result = new Map<string, Keybinding | null>()
    for (const def of DefaultActionDefinitions) {
      if (!def.isMenuAction) {
        const binding = this.effectiveBindings.get(def.id) ?? null
        if (binding) {
          result.set(def.id, binding)
        }
      }
    }
    return result
  }

  /**
   * Set (or clear) the binding for an action.
   * Returns any conflicts introduced by the change.
   */
  public setBinding(
    id: ActionID,
    binding: Keybinding | null
  ): HotkeyConflict[] {
    this.overrides[id] = binding
    this.save()
    return binding ? this.getConflictsForBinding(binding) : []
  }

  /**
   * Forget Desktop's own binding for an action: back to the shared one, or
   * the default.
   */
  public resetBinding(id: ActionID): void {
    delete this.overrides[id]
    this.save()
  }

  /**
   * Reset all overrides (restore all defaults).
   */
  public resetAll(): void {
    this.overrides = {}
    this.save()
  }

  /**
   * Check if a specific action has a user override.
   */
  public hasOverride(id: ActionID): boolean {
    return id in this.overrides
  }

  /**
   * Get the default binding for an action (ignoring overrides).
   */
  public getDefaultBinding(id: ActionID): Keybinding | null {
    return ActionDefinitionMap.get(id)?.defaultBinding ?? null
  }

  /**
   * Find all conflicts in the current effective bindings.
   */
  public getConflicts(): ReadonlyArray<HotkeyConflict> {
    const bindingToActions = new Map<string, string[]>()

    this.effectiveBindings.forEach((binding, actionId) => {
      if (!binding) return
      const normalized = normalizeAccelerator(binding)
      const existing = bindingToActions.get(normalized) ?? []
      existing.push(actionId)
      bindingToActions.set(normalized, existing)
    })

    const conflicts: HotkeyConflict[] = []
    bindingToActions.forEach((actions, binding) => {
      if (actions.length > 1) {
        conflicts.push({ binding, actions })
      }
    })
    return conflicts
  }

  /**
   * Find conflicts for a specific binding.
   */
  public getConflictsForBinding(binding: Keybinding): HotkeyConflict[] {
    const normalized = normalizeAccelerator(binding)
    const conflicting: string[] = []

    this.effectiveBindings.forEach((existingBinding, actionId) => {
      if (!existingBinding) return
      if (areAcceleratorsEqual(existingBinding, binding)) {
        conflicting.push(actionId)
      }
    })

    if (conflicting.length > 1) {
      return [{ binding: normalized, actions: conflicting }]
    }
    return []
  }

  /**
   * Register a change listener. Returns a dispose function.
   */
  public onDidChange(listener: () => void): () => void {
    this.listeners.push(listener)
    return () => {
      const idx = this.listeners.indexOf(listener)
      if (idx >= 0) this.listeners.splice(idx, 1)
    }
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}
