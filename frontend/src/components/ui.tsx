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

/** Small drawn marks for the plans: one frame, two frames, a grid of frames. Decorative. */
export function PlanIcon({ name }: { name: string }) {
  const key = name.toLowerCase()
  return (
    <svg className="plan__icon" viewBox="0 0 32 32" aria-hidden="true">
      {key === 'pro' ? (
        <>
          <rect x="4" y="9" width="17" height="17" rx="2.5" />
          <rect x="11" y="5" width="17" height="17" rx="2.5" />
          <path d="M17.5 10.5v6l5-3z" className="plan__icon-fill" />
        </>
      ) : key === 'business' ? (
        <>
          <rect x="4" y="4" width="10" height="10" rx="2" />
          <rect x="18" y="4" width="10" height="10" rx="2" />
          <rect x="4" y="18" width="10" height="10" rx="2" />
          <rect x="18" y="18" width="10" height="10" rx="2" />
          <circle cx="23" cy="9" r="1.6" className="plan__icon-fill" />
        </>
      ) : (
        <>
          <rect x="6" y="6" width="20" height="20" rx="3" />
          <path d="M13.5 11.5v9l7-4.5z" className="plan__icon-fill" />
        </>
      )}
    </svg>
  )
}
