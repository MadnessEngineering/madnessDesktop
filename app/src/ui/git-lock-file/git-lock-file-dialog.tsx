import * as React from 'react'
import * as Path from 'path'
import { Dialog, DialogContent, DialogFooter } from '../dialog'
import { OkCancelButtonGroup } from '../dialog/ok-cancel-button-group'
import { Button } from '../lib/button'
import { Ref } from '../lib/ref'
import { Dispatcher } from '../dispatcher'
import { Repository } from '../../models/repository'
import { RetryAction, getRetryActionName } from '../../models/retry-actions'
import {
  ILockProbe,
  appendLockLog,
  getAutoClearStaleLocks,
  lockLogEntry,
  probeLockFile,
  removeLockFile,
} from '../../lib/git/lock-file'
import { formatRelative } from '../../lib/format-relative'

interface IGitLockFileDialogProps {
  readonly dispatcher: Dispatcher
  readonly repository: Repository
  readonly probe: ILockProbe
  /** The git command that ran into the lock. */
  readonly operation: string
  readonly retryAction?: RetryAction
  readonly onDismissed: () => void
}

interface IGitLockFileDialogState {
  readonly probe: ILockProbe
  readonly busy: boolean
  readonly error: string | null
}

/**
 * Shown when a git operation fails on a lock file that's still there (see
 * lib/git/lock-file). Says whether anything still owns it, and deletes it and
 * runs the operation again in one click, instead of a trip to the terminal.
 */
export class GitLockFileDialog extends React.Component<
  IGitLockFileDialogProps,
  IGitLockFileDialogState
> {
  public constructor(props: IGitLockFileDialogProps) {
    super(props)
    this.state = { probe: props.probe, busy: false, error: null }
  }

  private get retryName() {
    const { retryAction } = this.props
    return retryAction === undefined ? null : getRetryActionName(retryAction)
  }

  /** The lock's path, relative to the repository when it's inside it. */
  private get displayPath() {
    const { lockPath } = this.state.probe
    const relative = Path.relative(this.props.repository.path, lockPath)
    return relative.startsWith('..') || Path.isAbsolute(relative)
      ? lockPath
      : relative
  }

  public render() {
    const { busy } = this.state

    return (
      <Dialog
        id="git-lock-file"
        title={
          __DARWIN__ ? 'Git Lock File in the Way' : 'Git lock file in the way'
        }
        type="warning"
        loading={busy}
        disabled={busy}
        onSubmit={this.onSubmit}
        onDismissed={this.props.onDismissed}
      >
        <DialogContent>
          <p>
            <Ref>{this.props.operation}</Ref> failed in{' '}
            <strong>{this.props.repository.name}</strong> because{' '}
            <Ref>{this.displayPath}</Ref> already exists.
          </p>
          {this.renderVerdict()}
          {this.state.error !== null && (
            <p className="git-lock-file-error">{this.state.error}</p>
          )}
        </DialogContent>
        {this.renderFooter()}
      </Dialog>
    )
  }

  private renderVerdict() {
    const { verdict, ageMs, holders } = this.state.probe
    const made = ageMs === null ? '' : formatRelative(-ageMs)
    const couldNotLook =
      holders === null ? (
        <p>Couldn't check for running git processes on this system.</p>
      ) : null

    switch (verdict) {
      case 'gone':
        return <p>It's gone now: whatever held it has finished.</p>
      case 'stale':
        return (
          <>
            <p>
              It was made {made} and no git process is working in this
              repository, so one most likely crashed or was killed and left it
              behind. It's safe to delete.
            </p>
            {couldNotLook}
            {!getAutoClearStaleLocks() && (
              <p className="git-lock-file-hint">
                Settings → Automation can clear stale lock files for you.
              </p>
            )}
          </>
        )
      case 'recent':
        return (
          <>
            <p>
              No git process is working in this repository, but the lock was
              made only {made}. If another app is in the middle of something,
              give it a moment and check again; otherwise it's safe to delete.
            </p>
            {couldNotLook}
          </>
        )
      case 'held':
        return (
          <>
            <p>
              The lock was made {made}. These git processes are working in this
              repository and may still be using it:
            </p>
            <ul className="git-lock-file-holders">
              {(holders ?? []).map(h => (
                <li key={h.pid}>
                  <Ref>{h.command}</Ref>{' '}
                  <span className="git-lock-file-pid">
                    pid {h.pid}
                    {h.elapsed.length > 0 ? `, running ${h.elapsed}` : ''}
                  </span>
                </li>
              ))}
            </ul>
            <p>
              Wait for them to finish and check again. Deleting the lock now can
              corrupt the index (<Ref>git reset</Ref> fixes that; your files are
              safe) or lose a branch update.
            </p>
          </>
        )
    }
  }

  private renderFooter() {
    const { verdict } = this.state.probe
    const retryName = this.retryName

    if (verdict === 'gone') {
      return (
        <DialogFooter>
          <OkCancelButtonGroup
            okButtonText={retryName === null ? 'Close' : `Retry ${retryName}`}
            cancelButtonVisible={retryName !== null}
          />
        </DialogFooter>
      )
    }

    const deleteText =
      retryName === null ? 'Delete lock' : `Delete lock and retry ${retryName}`

    if (verdict === 'held') {
      return (
        <DialogFooter>
          <div className="git-lock-file-footer">
            <Button
              className="git-lock-file-delete-anyway"
              onClick={this.onDelete}
            >
              {__DARWIN__ ? 'Delete Anyway' : 'Delete anyway'}
            </Button>
            <OkCancelButtonGroup
              okButtonText={__DARWIN__ ? 'Check Again' : 'Check again'}
            />
          </div>
        </DialogFooter>
      )
    }

    return (
      <DialogFooter>
        <div className="git-lock-file-footer">
          <Button onClick={this.onCheckAgain}>
            {__DARWIN__ ? 'Check Again' : 'Check again'}
          </Button>
          <OkCancelButtonGroup okButtonText={deleteText} />
        </div>
      </DialogFooter>
    )
  }

  private onSubmit = () => {
    switch (this.state.probe.verdict) {
      case 'gone':
        return this.retryAndClose()
      case 'held':
        return this.onCheckAgain()
      case 'stale':
      case 'recent':
        return this.onDelete()
    }
  }

  private onCheckAgain = async () => {
    this.setState({ busy: true, error: null })
    const probe = await probeLockFile(
      this.state.probe.lockPath,
      this.props.repository.path
    )
    this.setState({ probe, busy: false })
  }

  private onDelete = async () => {
    const { probe } = this.state
    this.setState({ busy: true, error: null })

    try {
      await removeLockFile(probe.lockPath)
    } catch (e) {
      this.setState({
        busy: false,
        error: `Couldn't delete the lock file: ${e.message}`,
      })
      return
    }

    appendLockLog(
      lockLogEntry(
        this.props.repository.name,
        probe,
        this.props.operation,
        'deleted'
      )
    )
    this.retryAndClose()
  }

  private retryAndClose() {
    const { dispatcher, retryAction } = this.props
    this.props.onDismissed()
    if (retryAction !== undefined) {
      dispatcher
        .performRetry(retryAction)
        .catch(e => log.error('git lock: retry failed', e))
    }
  }
}
