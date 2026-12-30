import { mkdir, readFile, writeFile } from 'fs/promises'
import * as Path from 'path'
import { homedir } from 'os'
import { ActionID, HotkeyOverridesMap, Keybinding } from './hotkey-types'

/**
 * Desktop's actions that are madness-sdk shared actions (spec id → Desktop's
 * own id). A binding set for one of these in ~/.madness/keybindings.json
 * applies here as in every Madness app, unless Desktop's own setting (its
 * localStorage overrides) says otherwise.
 *
 * Not mapped: `refresh` (Desktop keeps Fetch elsewhere on purpose,
 * Omnispindle todo 7adb65b7), the tab and zoom actions (Desktop has neither).
 */
export const SharedActionIds: Readonly<Record<string, ActionID>> = {
  'open-settings': 'show-preferences',
  search: 'find-text',
  back: 'navigate-repo-back',
  forward: 'navigate-repo-forward',
  'toggle-favorite': 'toggle-favorite-repository',
  'open-external': 'open-external-editor',
  'close-overlay': 'close-popup',
}

const DesktopToShared: ReadonlyMap<ActionID, string> = new Map(
  Object.entries(SharedActionIds).map(([shared, desktop]) => [desktop, shared])
)

/** The shared id a Desktop action goes by, if it's a shared action. */
export function sharedIdFor(id: ActionID): string | undefined {
  return DesktopToShared.get(id)
}

/**
 * Where every Madness app's shared shortcut changes live:
 * `$MADNESS_HOME/keybindings.json`, else `~/.madness/keybindings.json`
 * (madness-sdk spec/README.md, "Layers").
 */
export function sharedKeybindingsPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string | null {
  if (env.MADNESS_HOME) {
    return Path.join(env.MADNESS_HOME, 'keybindings.json')
  }
  return home ? Path.join(home, '.madness', 'keybindings.json') : null
}

/** The shared layer as Desktop reads it: its own ids, and what was wrong. */
export interface ISharedLayer {
  readonly overrides: HotkeyOverridesMap
  readonly problems: ReadonlyArray<string>
}

async function readRaw(path: string): Promise<{
  raw: Record<string, unknown>
  missing: boolean
  problem?: string
}> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { raw: {}, missing: true }
    }
    return {
      raw: {},
      missing: false,
      problem: `${path}: ${(e as Error).message}`,
    }
  }
  if (text.trim() === '') {
    return { raw: {}, missing: false }
  }
  try {
    const parsed = JSON.parse(text)
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return {
        raw: {},
        missing: false,
        problem: `${path}: not a JSON object of bindings`,
      }
    }
    return { raw: parsed as Record<string, unknown>, missing: false }
  } catch (e) {
    return {
      raw: {},
      missing: false,
      problem: `${path}: not JSON (${(e as Error).message})`,
    }
  }
}

/**
 * Read the shared file: its shared actions under Desktop's ids. Ids Desktop
 * doesn't have (other apps' actions) are left alone; a missing file is
 * empty; one that won't parse is empty and says why.
 */
export async function readSharedLayer(
  path: string | null = sharedKeybindingsPath()
): Promise<ISharedLayer> {
  if (!path) {
    return { overrides: {}, problems: [] }
  }
  const { raw, problem } = await readRaw(path)
  const overrides: HotkeyOverridesMap = {}
  const problems: string[] = problem ? [problem] : []
  for (const [sharedId, value] of Object.entries(raw)) {
    const desktopId = SharedActionIds[sharedId]
    if (!desktopId) {
      continue
    }
    if (value === null || (typeof value === 'string' && value !== '')) {
      overrides[desktopId] = value as Keybinding | null
    } else {
      problems.push(`${path}: ${sharedId}: expected a binding string or null`)
    }
  }
  return { overrides, problems }
}

/**
 * Set a Desktop action's binding in the shared file (null unbinds it in
 * every app), or take it out (undefined: every app back to its own default).
 * Every other entry, other apps' included, stays as it was.
 */
export async function writeSharedBinding(
  id: ActionID,
  binding: Keybinding | null | undefined,
  path: string | null = sharedKeybindingsPath()
): Promise<void> {
  const sharedId = sharedIdFor(id)
  if (!sharedId) {
    throw new Error(`${id} isn't a shared action`)
  }
  if (!path) {
    throw new Error('no home directory for ~/.madness/keybindings.json')
  }
  const { raw, missing, problem } = await readRaw(path)
  if (problem && !missing) {
    // Don't overwrite a file we couldn't read: that would lose it.
    throw new Error(problem)
  }
  if (binding === undefined) {
    delete raw[sharedId]
  } else {
    raw[sharedId] = binding
  }
  const sorted = Object.fromEntries(
    Object.keys(raw)
      .sort()
      .map(k => [k, raw[k]])
  )
  await mkdir(Path.dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(sorted, null, 2) + '\n')
}
