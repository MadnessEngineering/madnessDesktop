import * as React from 'react'
import { DialogContent } from '../dialog'
import {
  HotkeyStore,
  DefaultActionDefinitions,
  acceleratorToDisplayString,
  ActionDefinitionMap,
} from '../../lib/hotkeys'
import {
  ActionCategory,
  ActionDefinition,
  Keybinding,
} from '../../lib/hotkeys/hotkey-types'
import { KeybindingEditor } from './keybinding-editor'

interface IKeybindingsProps {
  readonly hotkeyStore: HotkeyStore
}

interface IKeybindingsState {
  readonly filter: string
  readonly editingActionId: string | null
  readonly conflictLabel: string | null
  readonly expandedCategories: Set<ActionCategory>
}

const CategoryLabels: Record<ActionCategory, string> = {
  file: 'File',
  edit: 'Edit',
  view: 'View',
  repository: 'Repository',
  branch: 'Branch',
  commit: 'Commit',
  navigation: 'Navigation',
  misc: 'Misc',
}

const CategoryOrder: ReadonlyArray<ActionCategory> = [
  'file',
  'edit',
  'view',
  'repository',
  'branch',
  'commit',
  'navigation',
  'misc',
]

export class Keybindings extends React.Component<
  IKeybindingsProps,
  IKeybindingsState
> {
  private disposeListener: (() => void) | null = null

  public constructor(props: IKeybindingsProps) {
    super(props)
    this.state = {
      filter: '',
      editingActionId: null,
      conflictLabel: null,
      expandedCategories: new Set(CategoryOrder),
    }
  }

  public componentDidMount() {
    this.disposeListener = this.props.hotkeyStore.onDidChange(() => {
      this.forceUpdate()
    })
  }

  public componentWillUnmount() {
    if (this.disposeListener) {
      this.disposeListener()
    }
    if (this.conflictTimer) {
      clearTimeout(this.conflictTimer)
    }
  }

  public render() {
    return (
      <DialogContent>
        <div className="keybindings-preferences">
          <h2>Keyboard Shortcuts</h2>

          <div className="keybindings-toolbar">
            <input
              type="text"
              className="keybindings-filter"
              placeholder="Search actions…"
              value={this.state.filter}
              onChange={this.onFilterChanged}
            />
            <button
              type="button"
              className="button-component"
              onClick={this.onExport}
              title="Export keybindings to JSON"
            >
              Export
            </button>
            <button
              type="button"
              className="button-component"
              onClick={this.onImport}
              title="Import keybindings from JSON"
            >
              Import
            </button>
            <button
              type="button"
              className="button-component reset-all-button"
              onClick={this.onResetAll}
            >
              Reset All
            </button>
          </div>

          {this.state.conflictLabel && (
            <div className="keybinding-conflict-banner">
              ⚠ {this.state.conflictLabel}
            </div>
          )}

          {this.renderSharedNote()}

          <div className="keybindings-list">
            {CategoryOrder.map(cat => this.renderCategory(cat))}
          </div>
        </div>
      </DialogContent>
    )
  }

  private renderCategory(category: ActionCategory) {
    const actions = this.getFilteredActions(category)
    if (actions.length === 0) {
      return null
    }

    const isExpanded = this.state.expandedCategories.has(category)

    return (
      <div key={category} className="keybinding-category">
        <div
          className="keybinding-category-header"
          onClick={() => this.toggleCategory(category)}
        >
          <span className="category-chevron">{isExpanded ? '▾' : '▸'}</span>
          <span className="category-label">{CategoryLabels[category]}</span>
          <span className="category-count">{actions.length}</span>
        </div>

        {isExpanded && (
          <div className="keybinding-category-items">
            {actions.map(def => this.renderAction(def))}
          </div>
        )}
      </div>
    )
  }

  /**
   * The shared layer: what it is, where it lives, and anything wrong with it.
   */
  private renderSharedNote() {
    const { hotkeyStore } = this.props
    const path = hotkeyStore.getSharedPath()
    if (!path) {
      return null
    }
    return (
      <div className="keybindings-shared-note">
        Shortcuts marked{' '}
        <span className="keybinding-shared-badge">all apps</span> come from{' '}
        {path}, which every Madness app reads (Tinker, Shellomancy). Share sends
        one there; a binding set here wins over it.
        {hotkeyStore.getSharedProblems().map(problem => (
          <div key={problem} className="keybindings-shared-problem">
            ⚠ {problem}
          </div>
        ))}
      </div>
    )
  }

  private renderAction(def: ActionDefinition) {
    const { hotkeyStore } = this.props
    const binding = hotkeyStore.getEffectiveBinding(def.id)
    const hasOverride = hotkeyStore.hasOverride(def.id)
    const source = hotkeyStore.getSource(def.id)
    const shareable = hotkeyStore.isShareable(def.id)
    const isEditing = this.state.editingActionId === def.id

    if (isEditing) {
      return (
        <div key={def.id} className="keybinding-row editing">
          <div className="keybinding-action-label">{def.label}</div>
          <KeybindingEditor
            currentBinding={binding}
            onBindingCaptured={b => this.onBindingCaptured(def.id, b)}
            onCancel={this.onCancelEdit}
          />
        </div>
      )
    }

    const displayBinding = binding
      ? acceleratorToDisplayString(binding, __DARWIN__)
      : 'None'
    const valueClass = hasOverride
      ? 'keybinding-value modified'
      : binding
      ? 'keybinding-value'
      : 'keybinding-value unbound'

    return (
      <div key={def.id} className="keybinding-row">
        <div className="keybinding-action-label">{def.label}</div>
        {source === 'shared' && (
          <div className="keybinding-shared-badge">all apps</div>
        )}
        <div className="keybinding-context-badge">{def.context}</div>
        <div className={valueClass} onClick={() => this.startEditing(def.id)}>
          {displayBinding}
        </div>
        {shareable && (
          <button
            type="button"
            className="keybinding-share-button"
            data-action-id={def.id}
            data-shared={source === 'shared' ? 'yes' : 'no'}
            onClick={this.onShareClick}
          >
            {source === 'shared' ? 'Unshare' : 'Share'}
          </button>
        )}
        {hasOverride && (
          <button
            type="button"
            className="keybinding-reset-button"
            onClick={() => this.onResetBinding(def.id)}
            title={
              shareable
                ? 'Forget Desktop’s own shortcut: back to the shared one, or the default'
                : 'Reset to default'
            }
          >
            ↺
          </button>
        )}
      </div>
    )
  }

  /**
   * Share: this shortcut in every Madness app (the shared file), and Desktop
   * follows it. Unshare: out of the shared file, every app back to its own.
   */
  private onShareClick = async (event: React.MouseEvent<HTMLButtonElement>) => {
    const { actionId, shared } = event.currentTarget.dataset
    if (!actionId) {
      return
    }
    try {
      if (shared === 'yes') {
        await this.props.hotkeyStore.unshareBinding(actionId)
      } else {
        await this.props.hotkeyStore.shareBinding(actionId)
      }
    } catch (e) {
      this.setState({
        conflictLabel: `Couldn’t change the shared shortcut: ${
          (e as Error).message
        }`,
      })
      this.clearConflictAfterDelay()
    }
  }

  private getFilteredActions(category: ActionCategory): ActionDefinition[] {
    const filter = this.state.filter.toLowerCase()
    return DefaultActionDefinitions.filter(def => {
      if (def.category !== category) {
        return false
      }
      if (!filter) {
        return true
      }
      const binding = this.props.hotkeyStore.getEffectiveBinding(def.id)
      return (
        def.label.toLowerCase().includes(filter) ||
        def.id.toLowerCase().includes(filter) ||
        (binding && binding.toLowerCase().includes(filter))
      )
    })
  }

  private toggleCategory(category: ActionCategory) {
    const expanded = new Set(this.state.expandedCategories)
    if (expanded.has(category)) {
      expanded.delete(category)
    } else {
      expanded.add(category)
    }
    this.setState({ expandedCategories: expanded })
  }

  private startEditing(actionId: string) {
    this.setState({ editingActionId: actionId, conflictLabel: null })
  }

  private onCancelEdit = () => {
    this.setState({ editingActionId: null, conflictLabel: null })
  }

  private onBindingCaptured(actionId: string, binding: Keybinding | null) {
    const conflicts = this.props.hotkeyStore.setBinding(actionId, binding)
    if (conflicts.length > 0) {
      const otherActions = conflicts[0].actions.filter(id => id !== actionId)
      const otherDef =
        otherActions.length > 0
          ? ActionDefinitionMap.get(otherActions[0])
          : null
      if (otherDef) {
        this.setState({
          conflictLabel: `"${
            ActionDefinitionMap.get(actionId)?.label ?? actionId
          }" conflicts with "${otherDef.label}"`,
          editingActionId: null,
        })
        this.clearConflictAfterDelay()
        return
      }
    }
    this.setState({ editingActionId: null, conflictLabel: null })
  }

  private conflictTimer: ReturnType<typeof setTimeout> | null = null

  private clearConflictAfterDelay() {
    if (this.conflictTimer) {
      clearTimeout(this.conflictTimer)
    }
    this.conflictTimer = setTimeout(() => {
      this.setState({ conflictLabel: null })
      this.conflictTimer = null
    }, 5000)
  }

  private onResetBinding(actionId: string) {
    this.props.hotkeyStore.resetBinding(actionId)
  }

  private onResetAll = () => {
    if (
      !window.confirm(
        'Reset all keybindings to defaults? This cannot be undone.'
      )
    ) {
      return
    }
    this.props.hotkeyStore.resetAll()
  }

  private onFilterChanged = (event: React.ChangeEvent<HTMLInputElement>) => {
    this.setState({ filter: event.target.value })
  }

  private onExport = () => {
    const data = JSON.stringify(
      this.props.hotkeyStore.getMenuAccelerators(),
      null,
      2
    )
    const blob = new Blob([data], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'madness-keybindings.json'
    a.click()
    URL.revokeObjectURL(url)
  }

  private onImport = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return
      const reader = new FileReader()
      reader.onload = () => {
        try {
          const data = JSON.parse(reader.result as string)
          if (typeof data === 'object' && data !== null) {
            for (const [id, binding] of Object.entries(data)) {
              if (binding === null || typeof binding === 'string') {
                this.props.hotkeyStore.setBinding(id, binding as string | null)
              }
            }
          }
        } catch (e) {
          // Invalid JSON — silently ignore
        }
      }
      reader.readAsText(file)
    }
    input.click()
  }
}
