import * as React from 'react'
import { Octicon } from '../octicons'
import * as octicons from '../octicons/octicons.generated'
import { Banner } from './banner'
import { formatRelative } from '../../lib/format-relative'

/** Says a stale git lock file was deleted unasked (Settings → Automation). */
export function StaleLockCleared({
  lockName,
  ageMs,
  retried,
  onDismissed,
}: {
  readonly lockName: string
  readonly ageMs: number
  readonly retried: boolean
  readonly onDismissed: () => void
}) {
  return (
    <Banner id="stale-lock-cleared" timeout={6000} onDismissed={onDismissed}>
      <div className="green-circle">
        <Octicon className="check-icon" symbol={octicons.check} />
      </div>
      <div className="banner-message">
        Cleared a stale lock file, <strong>{lockName}</strong> (made{' '}
        {formatRelative(-ageMs)})
        {retried ? ', and tried again.' : '. Try again.'}
      </div>
    </Banner>
  )
}
