import * as Path from 'path'
import { access, realpath, stat, unlink } from 'fs/promises'
import { execFile } from '../exec-file'
import { getBoolean, setBoolean } from '../local-storage'

/**
 * Getting past a Git lock file left in the way ("Unable to create
 * '…/index.lock': File exists"). Git takes `<file>.lock` before it writes the
 * index, a ref, HEAD or the config, and removes it when it's done; a git
 * process that crashes or is killed leaves it behind, and every later write in
 * that repository fails until someone deletes it.
 *
 * Before offering to delete one we look for a git process that could still own
 * it, since deleting a live lock lets two writers race on the index (`git
 * reset` fixes that, the working tree is untouched) or loses a ref update.
 */

/** A lock this old, with no git process to own it, is stale. */
export const StaleLockAgeMs = 30_000

/** A git process that could be the one holding the lock. */
export interface ILockHolder {
  readonly pid: number
  /** Its full command line, e.g. `git rebase --continue`. */
  readonly command: string
  /** How long it has been running, as `ps` prints it ([[dd-]hh:]mm:ss). */
  readonly elapsed: string
}

export type LockVerdict =
  /** The lock is gone: whatever held it finished, so a retry will work. */
  | 'gone'
  /** A git process working in this repository may still own the lock. */
  | 'held'
  /** No git process owns it, and it's older than StaleLockAgeMs. */
  | 'stale'
  /** No git process owns it, but it was made moments ago. */
  | 'recent'

export interface ILockProbe {
  readonly lockPath: string
  readonly verdict: LockVerdict
  /** How long ago the lock was last written; null once it's gone. */
  readonly ageMs: number | null
  /** Git processes that could own the lock; null when we couldn't look. */
  readonly holders: ReadonlyArray<ILockHolder> | null
}

const lockPathRe = /Unable to create '(.+?\.lock)': File exists/

/**
 * The lock file named in a git error, as an absolute path, or null when the
 * error isn't about one. Matches both git's older wording ("Another git
 * process seems to be running in this repository, e.g.") and 2.5x's ("…, or
 * the lock file may be stale"), and ref locks ("cannot lock ref …").
 */
export function parseLockFilePath(
  output: string,
  repositoryPath: string
): string | null {
  const match = lockPathRe.exec(output)
  return match === null ? null : Path.resolve(repositoryPath, match[1])
}

export function classifyLock(
  ageMs: number | null,
  holders: ReadonlyArray<ILockHolder> | null
): LockVerdict {
  if (ageMs === null) {
    return 'gone'
  }
  if (holders !== null && holders.length > 0) {
    return 'held'
  }
  return ageMs >= StaleLockAgeMs ? 'stale' : 'recent'
}

/**
 * Whether it's safe to delete the lock without asking: stale, and we actually
 * looked for git processes (on Windows we can't, and age alone isn't enough to
 * act on unasked).
 */
export function canAutoClear(probe: ILockProbe): boolean {
  return probe.verdict === 'stale' && probe.holders !== null
}

/** `lsof -Fpcn` output → each process's pid, command name and cwd. */
export function parseLsofCwds(
  output: string
): ReadonlyArray<{ pid: number; name: string; cwd: string }> {
  const processes = new Array<{ pid: number; name: string; cwd: string }>()
  let current: { pid: number; name: string; cwd: string } | null = null

  for (const line of output.split('\n')) {
    const value = line.substring(1)
    switch (line[0]) {
      case 'p':
        current = { pid: parseInt(value, 10), name: '', cwd: '' }
        processes.push(current)
        break
      case 'c':
        if (current !== null) {
          current.name = value
        }
        break
      case 'n':
        if (current !== null) {
          current.cwd = value
        }
        break
    }
  }

  return processes.filter(p => !isNaN(p.pid) && p.cwd.length > 0)
}

/** `ps -o pid=,etime=,args=` output → elapsed time and command by pid. */
export function parsePs(
  output: string
): Map<number, { elapsed: string; command: string }> {
  const processes = new Map<number, { elapsed: string; command: string }>()
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    if (match !== null) {
      processes.set(parseInt(match[1], 10), {
        elapsed: match[2],
        command: match[3],
      })
    }
  }
  return processes
}

/**
 * git itself and its helpers (git-remote-https, git-lfs). Not everything named
 * git*: gitstatusd, the prompt daemon, sits in whatever directory its shell
 * started in and never writes a lock.
 */
function isGitProcessName(name: string) {
  return name === 'git' || name.startsWith('git-')
}

function isInside(path: string, root: string) {
  const relative = Path.relative(root, path)
  return (
    relative === '' ||
    (!relative.startsWith('..') && !Path.isAbsolute(relative))
  )
}

async function exists(path: string) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** The closest directory at or above `path` with a `.git` in it. */
async function nearestRepositoryRoot(path: string): Promise<string | null> {
  let dir = path
  for (;;) {
    if (
      Path.basename(dir) !== '.git' &&
      (await exists(Path.join(dir, '.git')))
    ) {
      return dir
    }
    const parent = Path.dirname(dir)
    if (parent === dir) {
      return null
    }
    dir = parent
  }
}

async function realpathOrSelf(path: string) {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

/** The worktree a lock under `<root>/.git/` belongs to: `<root>`. */
function lockOwnerRoot(lockPath: string): string | null {
  const parts = lockPath.split(Path.sep)
  const gitIndex = parts.lastIndexOf('.git')
  return gitIndex > 0 ? parts.slice(0, gitIndex).join(Path.sep) : null
}

/** Run a probe command; null when it couldn't run at all. */
async function run(file: string, args: ReadonlyArray<string>) {
  try {
    const { stdout } = await execFile(file, [...args], { timeout: 5000 })
    return stdout
  } catch (e) {
    // lsof and ps exit 1 when nothing matched: that's an answer, not a failure
    if (e.code === 1 && typeof e.stdout === 'string') {
      return e.stdout as string
    }
    log.warn(`git lock probe: ${file} failed`, e)
    return null
  }
}

/**
 * Git processes that could own `lockPath`: ones whose repository is this one.
 * Not merely ones under it: in a superproject, a push running in a submodule
 * has nothing to do with the superproject's index.lock. A submodule's own
 * lock (under `.git/modules/`) is the exception, so processes anywhere inside
 * count for that. Null where we can't look (Windows, or lsof failed).
 */
export async function findLockHolders(
  lockPath: string,
  repositoryPath: string
): Promise<ReadonlyArray<ILockHolder> | null> {
  if (__WIN32__) {
    return null
  }

  const lsof = await run('lsof', [
    '-a',
    '-w',
    '-c',
    'git',
    '-d',
    'cwd',
    '-Fpcn',
  ])
  if (lsof === null) {
    return null
  }

  const gitProcesses = parseLsofCwds(lsof).filter(p => isGitProcessName(p.name))
  if (gitProcesses.length === 0) {
    return []
  }

  const owner = lockOwnerRoot(lockPath)
  const roots = new Set<string>()
  for (const root of owner === null
    ? [repositoryPath]
    : [repositoryPath, owner]) {
    roots.add(root)
    roots.add(await realpathOrSelf(root))
  }
  const isSubmoduleLock = lockPath
    .split(Path.sep)
    .some((part, i, parts) => part === 'modules' && parts[i - 1] === '.git')

  const ps = await run('ps', [
    '-o',
    'pid=,etime=,args=',
    '-p',
    gitProcesses.map(p => p.pid).join(','),
  ])
  const details = parsePs(ps ?? '')

  const holders = new Array<ILockHolder>()
  for (const p of gitProcesses) {
    const detail = details.get(p.pid)
    // Gone between lsof and ps: it finished, so it holds nothing.
    if (ps !== null && detail === undefined) {
      continue
    }

    const repository = await nearestRepositoryRoot(p.cwd)
    const related =
      (repository !== null && roots.has(repository)) ||
      (isSubmoduleLock && [...roots].some(root => isInside(p.cwd, root)))

    if (related) {
      holders.push({
        pid: p.pid,
        command: detail?.command ?? p.name,
        elapsed: detail?.elapsed ?? '',
      })
    }
  }

  return holders
}

/** Look at a lock: is it still there, how old, and who could own it. */
export async function probeLockFile(
  lockPath: string,
  repositoryPath: string
): Promise<ILockProbe> {
  let ageMs: number | null
  try {
    ageMs = Math.max(0, Date.now() - (await stat(lockPath)).mtimeMs)
  } catch (e) {
    // Can't read it for another reason: treat it as brand new, so it's never
    // cleared unasked.
    ageMs = e.code === 'ENOENT' ? null : 0
  }

  const holders =
    ageMs === null ? [] : await findLockHolders(lockPath, repositoryPath)

  return { lockPath, verdict: classifyLock(ageMs, holders), ageMs, holders }
}

/** Delete a lock; one that's already gone is fine. */
export async function removeLockFile(lockPath: string): Promise<void> {
  if (!lockPath.endsWith('.lock')) {
    throw new Error(`Refusing to delete ${lockPath}: not a lock file`)
  }
  try {
    await unlink(lockPath)
  } catch (e) {
    if (e.code !== 'ENOENT') {
      throw e
    }
  }
}

/** `git commit -F -`, from a failed command's args, for people to read. */
export function describeGitCommand(args: ReadonlyArray<string>): string {
  const command = ['git', ...args].join(' ')
  return command.length > 120 ? `${command.substring(0, 117)}...` : command
}

// ─── Auto-clear setting ───────────────────────────────────────────────────────

const autoClearStaleLocksKey = 'auto-clear-stale-git-locks'

export function getAutoClearStaleLocks(): boolean {
  return getBoolean(autoClearStaleLocksKey, false)
}

export function setAutoClearStaleLocks(enabled: boolean) {
  setBoolean(autoClearStaleLocksKey, enabled)
}

// ─── Lock log ─────────────────────────────────────────────────────────────────

/**
 * What we did about a lock: retried by itself (it was gone), asked, cleared it
 * unasked, deleted it on the user's word, or only noted it (a background task
 * hit it; those stay silent).
 */
export type LockLogAction =
  | 'retried'
  | 'asked'
  | 'auto-cleared'
  | 'deleted'
  | 'background'

/**
 * One lock run-in, kept so a lock that keeps coming back can be traced to
 * whatever leaves it.
 */
export interface ILockLogEntry {
  readonly timestamp: number
  readonly repository: string
  readonly lockPath: string
  readonly verdict: LockVerdict
  readonly ageMs: number | null
  /** The git command that ran into the lock. */
  readonly operation: string
  /** Command lines of the git processes that could own it. */
  readonly holders: ReadonlyArray<string>
  readonly action: LockLogAction
}

const lockLogKey = 'git-lock-log'
export const MaxLockLogEntries = 50

type ReadableStorage = Pick<Storage, 'getItem'>
type WritableStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function loadLockLog(
  storage: ReadableStorage = localStorage
): ReadonlyArray<ILockLogEntry> {
  try {
    const raw = storage.getItem(lockLogKey)
    const parsed = raw === null ? [] : JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function appendLockLog(
  entry: ILockLogEntry,
  storage: WritableStorage = localStorage
) {
  const entries = [...loadLockLog(storage), entry].slice(-MaxLockLogEntries)
  storage.setItem(lockLogKey, JSON.stringify(entries))
  log.info(
    `git lock: ${entry.action} ${entry.lockPath} (${entry.verdict}, ` +
      `${
        entry.ageMs === null ? 'gone' : `${Math.round(entry.ageMs / 1000)}s old`
      }) ` +
      `during ${entry.operation}` +
      (entry.holders.length > 0 ? `; held by ${entry.holders.join(' | ')}` : '')
  )
}

export function clearLockLog(storage: WritableStorage = localStorage) {
  storage.removeItem(lockLogKey)
}

export function lockLogEntry(
  repository: string,
  probe: ILockProbe,
  operation: string,
  action: LockLogAction
): ILockLogEntry {
  return {
    timestamp: Date.now(),
    repository,
    lockPath: probe.lockPath,
    verdict: probe.verdict,
    ageMs: probe.ageMs,
    operation,
    holders: (probe.holders ?? []).map(h => `${h.pid} ${h.command}`),
    action,
  }
}
