import assert from 'node:assert'
import { afterEach, describe, it } from 'node:test'
import * as React from 'react'
import { existsSync } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import * as Path from 'path'

import { Repository } from '../../../src/models/repository'
import { RetryAction, RetryActionType } from '../../../src/models/retry-actions'
import { ILockProbe, loadLockLog } from '../../../src/lib/git/lock-file'
import { GitLockFileDialog } from '../../../src/ui/git-lock-file/git-lock-file-dialog'
import type { Dispatcher } from '../../../src/ui/dispatcher'
import { fireEvent, render, screen, waitFor } from '../../helpers/ui/render'
import { createTempDirectory } from '../../helpers/temp'

let restoreIpcSend: (() => void) | null = null

class TestDispatcher {
  public retried = new Array<RetryAction>()

  public async performRetry(retryAction: RetryAction) {
    this.retried.push(retryAction)
  }
}

async function stubIpcSend() {
  const electron = await import('electron')
  const previousSend = electron.ipcRenderer.send
  electron.ipcRenderer.send = () => {}
  restoreIpcSend = () => {
    electron.ipcRenderer.send = previousSend
    restoreIpcSend = null
  }
}

// The <dialog> isn't opened as a modal under jsdom, so its contents count as
// hidden to role queries; `hidden: true` looks anyway.
afterEach(() => {
  restoreIpcSend?.()
  localStorage.removeItem('git-lock-log')
})

describe('GitLockFileDialog', () => {
  it('deletes a stale lock and retries the commit in one click', async t => {
    await stubIpcSend()
    const root = await createTempDirectory(t)
    await mkdir(Path.join(root, '.git'))
    const lockPath = Path.join(root, '.git', 'index.lock')
    await writeFile(lockPath, '')

    const repository = new Repository(root, 1, null, false)
    const retryAction: RetryAction = {
      type: RetryActionType.Commit,
      repository,
      context: { summary: 'pinter update', description: null },
    }
    const probe: ILockProbe = {
      lockPath,
      verdict: 'stale',
      ageMs: 180_000,
      holders: [],
    }
    const dispatcher = new TestDispatcher()
    let dismissed = 0

    render(
      <GitLockFileDialog
        dispatcher={dispatcher as unknown as Dispatcher}
        repository={repository}
        probe={probe}
        operation="git commit -F -"
        retryAction={retryAction}
        onDismissed={() => dismissed++}
      />
    )

    assert.ok(screen.getByText(/most likely crashed or was killed/))
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Delete lock and retry commit',
        hidden: true,
      })
    )

    await waitFor(() => assert.equal(dispatcher.retried.length, 1))
    assert.equal(existsSync(lockPath), false)
    assert.equal(dismissed, 1)
    assert.equal(dispatcher.retried[0], retryAction)
    assert.deepEqual(
      loadLockLog().map(e => e.action),
      ['deleted']
    )
  })

  it('shows who holds a live lock and leads with Check Again', async t => {
    await stubIpcSend()
    const root = await createTempDirectory(t)
    const repository = new Repository(root, 1, null, false)
    const probe: ILockProbe = {
      lockPath: Path.join(root, '.git', 'index.lock'),
      verdict: 'held',
      ageMs: 4000,
      holders: [
        { pid: 4121, command: 'git rebase --continue', elapsed: '02:13' },
      ],
    }

    render(
      <GitLockFileDialog
        dispatcher={new TestDispatcher() as unknown as Dispatcher}
        repository={repository}
        probe={probe}
        operation="git commit -F -"
        onDismissed={() => {}}
      />
    )

    assert.ok(screen.getByText('git rebase --continue'))
    assert.ok(screen.getByText(/pid 4121, running 02:13/))
    assert.ok(
      screen.getByRole('button', { name: /Check again/i, hidden: true })
    )
    assert.ok(
      screen.getByRole('button', { name: /Delete anyway/i, hidden: true })
    )
  })
})
