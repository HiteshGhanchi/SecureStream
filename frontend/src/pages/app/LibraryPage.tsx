import { useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router'
import { hasRole, useMe } from '../../auth/SessionContext'
import { EmptyState, Loadable, Notice, PageHeader, VideoStatusBadge } from '../../components/ui'
import { api } from '../../lib/api'
import { messageOf } from '../../lib/errors'
import { formatDate, formatDuration } from '../../lib/format'
import { UPLOADERS, type Video, type VideoPage, type VideoStatus } from '../../lib/types'
import { useResource } from '../../lib/useResource'
import { UploadDialog } from './UploadDialog'

const IN_PROGRESS: VideoStatus[] = ['pending_upload', 'uploaded', 'processing']
const STATUS_FILTERS: { value: string; label: string }[] = [
  { value: '', label: 'All statuses' },
  { value: 'ready', label: 'Ready' },
  { value: 'processing', label: 'Processing' },
  { value: 'uploaded', label: 'Queued' },
  { value: 'failed', label: 'Failed' },
]

export function LibraryPage() {
  const me = useMe()
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const status = params.get('status') ?? ''
  const mine = params.get('mine') === '1'
  const [search, setSearch] = useState(q)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [more, setMore] = useState<{ items: Video[]; cursor: string | null } | null>(null)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [justUploaded, setJustUploaded] = useState<Video | null>(null)
  const canUpload = hasRole(me.user.role, UPLOADERS)

  const key = `${q}|${status}|${mine}`
  const page = useResource<VideoPage>(
    key,
    (signal) => api<VideoPage>('/api/media/videos', { query: { q, status, uploader: mine ? 'me' : undefined, limit: 24 }, signal }),
    // Keep statuses moving while something is being uploaded or transcoded.
    { pollMs: 5000, shouldPoll: (data) => data.items.some((v) => IN_PROGRESS.includes(v.status)) },
  )

  const update = (next: Record<string, string>) => {
    const p = new URLSearchParams(params)
    for (const [k, v] of Object.entries(next)) {
      if (v) p.set(k, v)
      else p.delete(k)
    }
    setMore(null)
    setParams(p, { replace: true })
  }

  const onSearch = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    update({ q: search.trim() })
  }

  const loadMore = async () => {
    const cursor = more?.cursor ?? page.data?.next_cursor
    if (!cursor) return
    setMoreError(null)
    try {
      const next = await api<VideoPage>('/api/media/videos', { query: { q, status, uploader: mine ? 'me' : undefined, limit: 24, cursor } })
      setMore({ items: [...(more?.items ?? []), ...next.items], cursor: next.next_cursor })
    } catch (err) {
      setMoreError(messageOf(err))
    }
  }

  const items = [...(page.data?.items ?? []), ...(more?.items ?? [])]
  const nextCursor = more ? more.cursor : page.data?.next_cursor
  const filtered = Boolean(q || status || mine)

  return (
    <>
      <PageHeader
        title="Library"
        actions={
          canUpload ? (
            <button type="button" className="button button--primary" onClick={() => setUploadOpen(true)}>
              Upload video
            </button>
          ) : null
        }
      >
        Videos in {me.company.name}. Only people in your company can see this list.
      </PageHeader>

      <div className="toolbar" role="search">
        <form onSubmit={onSearch} className="toolbar__search">
          <label htmlFor="library-search" className="visually-hidden">
            Search videos
          </label>
          <input
            id="library-search"
            type="search"
            className="input"
            placeholder="Search titles and descriptions"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button type="submit" className="button button--secondary">
            Search
          </button>
        </form>
        <label className="toolbar__filter">
          <span className="visually-hidden">Status</span>
          <select className="input" value={status} onChange={(e) => update({ status: e.target.value })}>
            {STATUS_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        {canUpload ? (
          <label className="checkbox">
            <input type="checkbox" checked={mine} onChange={(e) => update({ mine: e.target.checked ? '1' : '' })} />
            My uploads
          </label>
        ) : null}
      </div>

      {justUploaded ? <UploadedNotice video={items.find((v) => v.id === justUploaded.id) ?? justUploaded} /> : null}

      <Loadable loading={page.loading && !page.data} error={page.data ? null : page.error} onRetry={() => void page.reload()}>
        {items.length === 0 ? (
          filtered ? (
            <EmptyState title="No videos match">
              <p>Try other words or clear the filters.</p>
            </EmptyState>
          ) : (
            <EmptyState title="No videos yet">
              <p>{canUpload ? 'Upload your first video to share it securely.' : 'Videos your colleagues upload appear here.'}</p>
            </EmptyState>
          )
        ) : (
          <ul className="video-grid">
            {items.map((video) => (
              <li key={video.id}>
                <VideoCard video={video} />
              </li>
            ))}
          </ul>
        )}
        {nextCursor ? (
          <div className="center">
            <button type="button" className="button button--secondary" onClick={() => void loadMore()}>
              Show more
            </button>
          </div>
        ) : null}
        {moreError ? <Notice kind="error">{moreError}</Notice> : null}
      </Loadable>

      <UploadDialog
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onUploaded={(video) => {
          setJustUploaded(video)
          setMore(null)
          void page.reload()
        }}
      />
    </>
  )
}

function UploadedNotice({ video }: { video: Video }) {
  if (video.status === 'ready') {
    return (
      <Notice kind="success">
        “{video.title}” is ready. <Link to={`/videos/${video.id}`}>Watch or share it</Link>.
      </Notice>
    )
  }
  if (video.status === 'failed') {
    return <Notice kind="error">“{video.title}” could not be processed. {video.failure_reason ?? ''}</Notice>
  }
  return <Notice kind="info">“{video.title}” is uploaded and being prepared for streaming. Its status updates here on its own.</Notice>
}

function VideoCard({ video }: { video: Video }) {
  return (
    <article className="video-card">
      <Link to={`/videos/${video.id}`} className="video-card__link">
        <div className="video-card__thumb">
          {video.thumbnail_url ? (
            <img src={video.thumbnail_url} alt="" loading="lazy" decoding="async" />
          ) : (
            <span className="video-card__placeholder" aria-hidden="true">
              <svg viewBox="0 0 10 10" width="22" height="22" fill="currentColor">
                <path d="M2 0.8 9 5 2 9.2z" />
              </svg>
            </span>
          )}
          {video.duration_seconds ? <span className="video-card__duration">{formatDuration(video.duration_seconds)}</span> : null}
        </div>
        <h2 className="video-card__title">{video.title}</h2>
      </Link>
      <div className="video-card__meta">
        <VideoStatusBadge status={video.status} />
        <span className="muted">
          {video.uploader.display} · {formatDate(video.created_at)}
        </span>
      </div>
    </article>
  )
}
