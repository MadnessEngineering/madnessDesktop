import { describe, it, TestContext } from 'node:test'
import assert from 'node:assert'
import { spawn } from 'child_process'
import { mkdir, utimes, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import * as Path from 'path'
import { GitError as DugiteError } from 'dugite'

import {
  ILockProbe,
  MaxLockLogEntries,
  StaleLockAgeMs,
  appendLockLog,
  canAutoClear,
  classifyLock,
  findLockHolders,
  loadLockLog,
  lockLogEntry,
  parseLockFilePath,
  parseLsofCwds,
  parsePs,
  probeLockFile,
  removeLockFile,
} from '../../../src/lib/git/lock-file'
import { git, GitError } from '../../../src/lib/git/core'
import { coerceToString } from '../../../src/lib/git/coerce-to-string'
import { setupEmptyRepository } from '../../helpers/repositories'
import { createTempDirectory } from '../../helpers/temp'

/** A localStorage stand-in. */
function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  }
}

/**
 * A git process that sits in `cwd` until the test ends: `hash-object --stdin`
 * waits on a stdin we never close.
 */
async function parkGit(t: TestContext, cwd: string) {
  const child = spawn('git', ['hash-object', '--stdin'], { cwd })
  t.after(() => void child.kill())
  // Give it a moment to exist, so lsof can see it
  await new Promise(resolve => setTimeout(resolve, 300))
  return child.pid!
}

async function initRepository(path: string) {
  await mkdir(path, { recursive: true })
  await git(['init', '-q', '.'], path, 'init')
}

describe('git lock files', () => {
  describe('parseLockFilePath', () => {
    it('finds the lock in the bundled git wording', () => {
      const stderr = `fatal: Unable to create '/repo/.git/index.lock': File exists.

Another git process seems to be running in this repository, e.g.
an editor opened by 'git commit'. Please make sure all processes
are terminated then try again.`
      assert.equal(parseLockFilePath(stderr, '/repo'), '/repo/.git/index.lock')
    })

    it('finds the lock in git 2.5x wording', () => {
      const stderr = `fatal: Unable to create '/Users/d/lab/madness_interactive/.git/index.lock': File exists.

Another git process seems to be running in this repository, or the lock file may be stale`
      assert.equal(
        parseLockFilePath(stderr, '/Users/d/lab/madness_interactive'),
        '/Users/d/lab/madness_interactive/.git/index.lock'
      )
    })

    it('finds a ref lock', () => {
      const stderr = `error: cannot lock ref 'refs/heads/main': Unable to create '/repo/.git/refs/heads/main.lock': File exists.`
      assert.equal(
        parseLockFilePath(stderr, '/repo'),
        '/repo/.git/refs/heads/main.lock'
      )
    })

    it('resolves a relative lock path against the repository', () => {
      const stderr = `fatal: Unable to create '.git/index.lock': File exists.`
      assert.equal(parseLockFilePath(stderr, '/repo'), '/repo/.git/index.lock')
    })

    it('ignores errors that are not about a lock', () => {
      assert.equal(parseLockFilePath('fatal: not a git repository', '/r'), null)
      // Config locks keep upstream's own dialog
      assert.equal(
        parseLockFilePath(
          'error: could not lock config file .git/config: File exists',
          '/r'
        ),
        null
      )
    })
  })

  describe('classifyLock', () => {
    const holder = {
      pid: 1,
      command: 'git rebase --continue',
      elapsed: '01:00',
    }

    it('calls a missing lock gone', () => {
      assert.equal(classifyLock(null, []), 'gone')
    })

    it('calls a lock with a git process held, however old', () => {
      assert.equal(classifyLock(StaleLockAgeMs * 10, [holder]), 'held')
    })

    it('calls an unowned lock stale once it is old enough, recent before', () => {
      assert.equal(classifyLock(StaleLockAgeMs, []), 'stale')
      assert.equal(classifyLock(StaleLockAgeMs - 1, []), 'recent')
    })

    it('goes by age alone when it could not look for processes', () => {
      assert.equal(classifyLock(StaleLockAgeMs, null), 'stale')
    })
  })

  describe('canAutoClear', () => {
    const probe = (p: Partial<ILockProbe>): ILockProbe => ({
      lockPath: '/r/.git/index.lock',
      verdict: 'stale',
      ageMs: StaleLockAgeMs,
      holders: [],
      ...p,
    })

    it('clears a stale lock when it looked for processes', () => {
      assert.equal(canAutoClear(probe({})), true)
    })

    it('never clears on age alone, or a recent or held lock', () => {
      assert.equal(canAutoClear(probe({ holders: null })), false)
      assert.equal(canAutoClear(probe({ verdict: 'recent' })), false)
      assert.equal(canAutoClear(probe({ verdict: 'held' })), false)
    })
  })

  describe('parsing lsof and ps', () => {
    it('reads pid, command and cwd from lsof -Fpcn', () => {
      const output = [
        'p53865',
        'cgit',
        'fcwd',
        'n/Users/d/lab/Inventorium',
        'p53874',
        'cgit-remote-http',
        'fcwd',
        'n/Users/d/lab/Inventorium',
        '',
      ].join('\n')
      assert.deepEqual(parseLsofCwds(output), [
        { pid: 53865, name: 'git', cwd: '/Users/d/lab/Inventorium' },
        {
          pid: 53874,
          name: 'git-remote-http',
          cwd: '/Users/d/lab/Inventorium',
        },
      ])
    })

    it('reads elapsed time and the command line from ps', () => {
      const ps = parsePs(
        '53865 00:10 /usr/bin/git push\n  4121 1-02:13:00 git rebase --continue\n'
      )
      assert.deepEqual(ps.get(53865), {
        elapsed: '00:10',
        command: '/usr/bin/git push',
      })
      assert.deepEqual(ps.get(4121), {
        elapsed: '1-02:13:00',
        command: 'git rebase --continue',
      })
    })
  })

  describe('against a real repository', () => {
    it('gets a commit past a stale index.lock', async t => {
      const repository = await setupEmptyRepository(t)
      await writeFile(Path.join(repository.path, 'README.md'), 'hello\n')
      const lockPath = Path.join(repository.path, '.git', 'index.lock')
      await writeFile(lockPath, '')

      const error = await git(['add', 'README.md'], repository.path, 'add')
        .then(() => null)
        .catch(e => e)
      assert.ok(error instanceof GitError, 'git add should fail on the lock')
      assert.equal(
        error.result.gitError,
        DugiteError.LockFileAlreadyExists,
        'dugite should recognize the bundled git wording'
      )

      const parsed = parseLockFilePath(
        coerceToString(error.result.stderr),
        repository.path
      )
      assert.ok(parsed !== null)
      assert.equal(Path.basename(parsed), 'index.lock')

      const fresh = await probeLockFile(parsed, repository.path)
      assert.equal(fresh.verdict, 'recent')

      const twoMinutesAgo = new Date(Date.now() - 120_000)
      await utimes(lockPath, twoMinutesAgo, twoMinutesAgo)
      const stale = await probeLockFile(parsed, repository.path)
      assert.equal(stale.verdict, 'stale')
      assert.ok(stale.ageMs !== null && stale.ageMs >= 119_000)
      if (process.platform !== 'win32') {
        assert.equal(canAutoClear(stale), true)
      }

      await removeLockFile(parsed)
      assert.equal(existsSync(lockPath), false)
      assert.equal(
        (await probeLockFile(parsed, repository.path)).verdict,
        'gone'
      )

      await git(['add', 'README.md'], repository.path, 'add')
      // Deleting a lock that's already gone is fine
      await removeLockFile(parsed)
    })

    it('refuses to delete something that is not a lock file', async () => {
      await assert.rejects(
        removeLockFile('/repo/.git/index'),
        /not a lock file/
      )
    })
  })

  describe('findLockHolders', { skip: process.platform === 'win32' }, () => {
    it('sees a git process working in the repository', async t => {
      const root = await createTempDirectory(t)
      await initRepository(root)
      const pid = await parkGit(t, root)

      const lockPath = Path.join(root, '.git', 'index.lock')
      await writeFile(lockPath, '')
      const probe = await probeLockFile(lockPath, root)

      assert.equal(probe.verdict, 'held')
      const holder = probe.holders?.find(h => h.pid === pid)
      assert.ok(holder, `pid ${pid} should hold ${lockPath}`)
      assert.match(holder.command, /hash-object/)
    })

    it("doesn't blame a superproject's lock on a process in a nested repository", async t => {
      const root = await createTempDirectory(t)
      await initRepository(root)
      const nested = Path.join(root, 'projects', 'nested')
      await initRepository(nested)
      const pid = await parkGit(t, nested)

      const superLock = Path.join(root, '.git', 'index.lock')
      const superHolders = await findLockHolders(superLock, root)
      assert.ok(superHolders !== null)
      assert.equal(
        superHolders.some(h => h.pid === pid),
        false,
        'a process in a nested repository is not the superproject lock holder'
      )

      // A submodule's own lock lives in the superproject's .git/modules
      const submoduleLock = Path.join(
        root,
        '.git',
        'modules',
        'nested',
        'index.lock'
      )
      const submoduleHolders = await findLockHolders(submoduleLock, root)
      assert.ok(submoduleHolders?.some(h => h.pid === pid))
    })
  })

  describe('lock log', () => {
    const probe: ILockProbe = {
      lockPath: '/repo/.git/index.lock',
      verdict: 'held',
      ageMs: 5000,
      holders: [{ pid: 7, command: 'git commit', elapsed: '00:05' }],
    }

    it('records the operation, the verdict and who held the lock', () => {
      const storage = memoryStorage()
      appendLockLog(
        lockLogEntry('repo', probe, 'git add -- a', 'asked'),
        storage
      )

      const [entry] = loadLockLog(storage)
      assert.equal(entry.repository, 'repo')
      assert.equal(entry.verdict, 'held')
      assert.equal(entry.operation, 'git add -- a')
      assert.deepEqual(entry.holders, ['7 git commit'])
      assert.equal(entry.action, 'asked')
    })

    it(`keeps the last ${MaxLockLogEntries} entries`, () => {
      const storage = memoryStorage()
      for (let i = 0; i < MaxLockLogEntries + 5; i++) {
        appendLockLog(lockLogEntry(`r${i}`, probe, 'git add', 'asked'), storage)
      }
      const entries = loadLockLog(storage)
      assert.equal(entries.length, MaxLockLogEntries)
      assert.equal(entries[0].repository, 'r5')
    })

    it('reads a damaged log as empty', () => {
      const storage = memoryStorage()
      storage.setItem('git-lock-log', '{not json')
      assert.deepEqual(loadLockLog(storage), [])
    })
  })
})
