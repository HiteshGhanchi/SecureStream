import type { ReactNode } from 'react'
import { messageOf } from '../lib/errors'
import type { ShareStatus, VideoStatus } from '../lib/types'

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return (
    <span className="spinner" role="status">
      <span className="visually-hidden">{label}</span>
    </span>
  )
}

/** A page section that is loading, failed, or ready. */
export function Loadable({ loading, error, children, onRetry }: { loading: boolean; error: unknown; children: ReactNode; onRetry?: () => void }) {
  if (error) {
    return (
      <div className="notice notice--error" role="alert">
        <p>{messageOf(error)}</p>
        {onRetry ? (
          <button type="button" className="button button--secondary" onClick={onRetry}>
            Try again
          </button>
        ) : null}
      </div>
    )
  }
  if (loading) {
    return (
      <div className="loading-block">
        <Spinner />
      </div>
    )
  }
  return <>{children}</>
}

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'success' | 'error' | 'warning'; children: ReactNode }) {
  return (
    <div className={`notice notice--${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  )
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      <h2 className="empty-state__title">{title}</h2>
      {children}
    </div>
  )
}

const VIDEO_STATUS: Record<VideoStatus, { label: string; tone: string }> = {
  pending_upload: { label: 'Uploading', tone: 'neutral' },
  uploaded: { label: 'Queued', tone: 'info' },
  processing: { label: 'Processing', tone: 'info' },
  ready: { label: 'Ready', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
}

export function VideoStatusBadge({ status }: { status: VideoStatus }) {
  const s = VIDEO_STATUS[status]
  return <span className={`badge badge--${s.tone}`}>{s.label}</span>
}

const SHARE_STATUS: Record<ShareStatus, { label: string; tone: string }> = {
  active: { label: 'Active', tone: 'success' },
  revoked: { label: 'Revoked', tone: 'danger' },
  expired: { label: 'Expired', tone: 'neutral' },
  exhausted: { label: 'View limit reached', tone: 'warning' },
  unavailable: { label: 'Unavailable', tone: 'neutral' },
}

export function ShareStatusBadge({ status }: { status: ShareStatus }) {
  const s = SHARE_STATUS[status]
  return <span className={`badge badge--${s.tone}`}>{s.label}</span>
}

export function PageHeader({ title, actions, children }: { title: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-header">
      <div>
        <h1 className="page-header__title">{title}</h1>
        {children ? <div className="page-header__lede">{children}</div> : null}
      </div>
      {actions ? <div className="page-header__actions">{actions}</div> : null}
    </header>
  )
}
