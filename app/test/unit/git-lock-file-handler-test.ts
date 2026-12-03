import { afterEach, describe, it, TestContext } from 'node:test'
import assert from 'node:assert'
import { existsSync } from 'fs'
import { unlink, utimes, writeFile } from 'fs/promises'
import * as Path from 'path'

import { gitLockFileHandler } from '../../src/ui/dispatcher/error-handlers'
import type { Dispatcher } from '../../src/ui/dispatcher'
import { ErrorWithMetadata } from '../../src/lib/error-with-metadata'
import { git } from '../../src/lib/git/core'
import {
  loadLockLog,
  setAutoClearStaleLocks,
} from '../../src/lib/git/lock-file'
import { Repository } from '../../src/models/repository'
import { RetryAction, RetryActionType } from '../../src/models/retry-actions'
import { Popup, PopupType } from '../../src/models/popup'
import { Banner, BannerType } from '../../src/models/banner'
import { setupEmptyRepository } from '../helpers/repositories'

class TestDispatcher {
  public popups = new Array<Popup>()
  public retried = new Array<RetryAction>()
  public banners = new Array<Banner>()

  public showPopup(popup: Popup) {
    this.popups.push(popup)
  }

  public async performRetry(retryAction: RetryAction) {
    this.retried.push(retryAction)
  }

  public setBanner(banner: Banner) {
    this.banners.push(banner)
  }
}

/**
 * A repository with a lock in the way, and the real error the bundled git
 * gives for `git add` there, wrapped the way performFailableOperation wraps it.
 */
async function lockedRepository(
  t: TestContext,
  options: { ageMs?: number; backgroundTask?: boolean } = {}
) {
  const repository = await setupEmptyRepository(t)
  await writeFile(Path.join(repository.path, 'README.md'), 'hello\n')
  const lockPath = Path.join(repository.path, '.git', 'index.lock')
  await writeFile(lockPath, '')
  if (options.ageMs !== undefined) {
    const then = new Date(Date.now() - options.ageMs)
    await utimes(lockPath, then, then)
  }

  const gitError = await git(['add', 'README.md'], repository.path, 'add')
    .then(() => assert.fail('git add should fail on the lock'))
    .catch(e => e)

  const retryAction: RetryAction = {
    type: RetryActionType.Commit,
    repository,
    context: { summary: 'pinter update', description: null },
  }
  const error = new ErrorWithMetadata(gitError, {
    repository,
    retryAction,
    backgroundTask: options.backgroundTask,
  })
  return { repository, lockPath, retryAction, error }
}

function handle(error: Error, dispatcher: TestDispatcher) {
  return gitLockFileHandler(error, dispatcher as unknown as Dispatcher)
}

afterEach(() => {
  localStorage.removeItem('git-lock-log')
  localStorage.removeItem('auto-clear-stale-git-locks')
})

describe('gitLockFileHandler', () => {
  it('retries by itself when the lock is already gone, once', async t => {
    const { lockPath, retryAction, error } = await lockedRepository(t)
    await unlink(lockPath)
    const dispatcher = new TestDispatcher()

    assert.equal(await handle(error, dispatcher), null)
    assert.deepEqual(dispatcher.retried, [retryAction])
    assert.equal(dispatcher.popups.length, 0)

    // Back again straight away: ask rather than loop
    assert.equal(await handle(error, dispatcher), null)
    assert.equal(dispatcher.retried.length, 1)
    assert.equal(dispatcher.popups.length, 1)
    assert.deepEqual(
      loadLockLog().map(e => e.action),
      ['retried', 'asked']
    )
  })

  it('asks about a stale lock when auto-clear is off', async t => {
    const { lockPath, retryAction, error } = await lockedRepository(t, {
      ageMs: 120_000,
    })
    const dispatcher = new TestDispatcher()

    assert.equal(await handle(error, dispatcher), null)
    const [popup] = dispatcher.popups
    assert.equal(popup.type, PopupType.GitLockFile)
    if (popup.type === PopupType.GitLockFile) {
      assert.equal(popup.probe.verdict, 'stale')
      assert.equal(popup.retryAction, retryAction)
      assert.equal(popup.operation, 'git add README.md')
    }
    assert.ok(existsSync(lockPath), 'asking deletes nothing')
    assert.equal(dispatcher.retried.length, 0)
  })

  it('clears a stale lock and retries when auto-clear is on', async t => {
    setAutoClearStaleLocks(true)
    const { lockPath, retryAction, error } = await lockedRepository(t, {
      ageMs: 120_000,
    })
    const dispatcher = new TestDispatcher()

    assert.equal(await handle(error, dispatcher), null)
    assert.equal(existsSync(lockPath), false)
    assert.deepEqual(dispatcher.retried, [retryAction])
    assert.equal(dispatcher.popups.length, 0)
    const [banner] = dispatcher.banners
    assert.equal(banner.type, BannerType.StaleLockCleared)
    assert.deepEqual(
      loadLockLog().map(e => e.action),
      ['auto-cleared']
    )
  })

  it('never auto-clears a lock made moments ago', async t => {
    setAutoClearStaleLocks(true)
    const { lockPath, error } = await lockedRepository(t)
    const dispatcher = new TestDispatcher()

    assert.equal(await handle(error, dispatcher), null)
    assert.ok(existsSync(lockPath))
    const [popup] = dispatcher.popups
    assert.ok(
      popup.type === PopupType.GitLockFile && popup.probe.verdict === 'recent'
    )
  })

  it('only notes a background task, and leaves it to fail silently', async t => {
    const { error } = await lockedRepository(t, { backgroundTask: true })
    const dispatcher = new TestDispatcher()

    assert.equal(await handle(error, dispatcher), error)
    assert.equal(dispatcher.popups.length, 0)
    assert.deepEqual(
      loadLockLog().map(e => e.action),
      ['background']
    )
  })

  it('passes on errors that are not about a lock', async t => {
    const repository = new Repository('/nowhere', 1, null, false)
    const gitError = await git(['rev-parse', 'nope'], process.cwd(), 'nope')
      .then(() => assert.fail('rev-parse should fail'))
      .catch(e => e)
    const error = new ErrorWithMetadata(gitError, { repository })

    assert.equal(await handle(error, new TestDispatcher()), error)
  })
})
