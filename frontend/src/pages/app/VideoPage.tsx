import { useState, type FormEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { hasRole, useMe } from '../../auth/SessionContext'
import { Dialog } from '../../components/Dialog'
import { TextAreaField, TextField } from '../../components/Field'
import { Player } from '../../components/Player'
import { EmptyState, Loadable, Notice, ShareStatusBadge, VideoStatusBadge } from '../../components/ui'
import { api } from '../../lib/api'
import { ApiError, messageOf } from '../../lib/errors'
import { formatBytes, formatDateTime, formatDuration, percentWatched } from '../../lib/format'
import { MANAGERS, type Playback, type Share, type Video, type View } from '../../lib/types'
import { useResource } from '../../lib/useResource'
import { CopyButton, ShareDialog } from './ShareDialog'

const IN_PROGRESS = ['pending_upload', 'uploaded', 'processing']

export function VideoPage() {
  const { id = '' } = useParams()
  const me = useMe()
  const video = useResource<Video>(
    id,
    async (signal) => (await api<{ video: Video }>(`/api/media/videos/${encodeURIComponent(id)}`, { signal })).video,
    { pollMs: 4000, shouldPoll: (v) => IN_PROGRESS.includes(v.status) },
  )

  if (video.error instanceof ApiError && video.error.status === 404) {
    return (
      <EmptyState title="Video not found">
        <p>
          It may have been deleted. <Link to="/videos">Back to the library</Link>
        </p>
      </EmptyState>
    )
  }

  return (
    <Loadable loading={video.loading && !video.data} error={video.data ? null : video.error} onRetry={() => void video.reload()}>
      {video.data ? <VideoDetail video={video.data} canManage={me.user.id === video.data.uploader.id || hasRole(me.user.role, MANAGERS)} onChange={video.set} /> : null}
    </Loadable>
  )
}

function VideoDetail({ video, canManage, onChange }: { video: Video; canManage: boolean; onChange: (v: Video) => void }) {
  const [editOpen, setEditOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [sharesVersion, setSharesVersion] = useState(0)

  return (
    <article className="video-page">
      <p className="breadcrumb">
        <Link to="/videos">Library</Link>
      </p>
      <header className="page-header">
        <div>
          <h1 className="page-header__title">{video.title}</h1>
          <div className="page-header__lede video-page__meta">
            <VideoStatusBadge status={video.status} />
            <span>{video.uploader.display}</span>
            <span>{formatDateTime(video.created_at)}</span>
            {video.duration_seconds ? <span>{formatDuration(video.duration_seconds)}</span> : null}
            <span>
              {video.view_count} {video.view_count === 1 ? 'view' : 'views'}
            </span>
          </div>
        </div>
        {canManage ? (
          <div className="page-header__actions">
            {video.status === 'ready' ? (
              <button type="button" className="button button--primary" onClick={() => setShareOpen(true)}>
                Share
              </button>
            ) : null}
            <button type="button" className="button button--secondary" onClick={() => setEditOpen(true)}>
              Edit
            </button>
            <button type="button" className="button button--danger-outline" onClick={() => setDeleteOpen(true)}>
              Delete
            </button>
          </div>
        ) : null}
      </header>

      {video.status === 'ready' ? (
        <Player
          title={video.title}
          poster={video.poster_url}
          start={() => api<Playback>(`/api/media/videos/${video.id}/playback`, { method: 'POST' })}
        />
      ) : video.status === 'failed' ? (
        <Notice kind="error">
          <p>
            <strong>This video could not be processed.</strong> {video.failure_reason ?? ''}
          </p>
          <p>Upload the file again, or try another format.</p>
        </Notice>
      ) : (
        <Notice kind="info">
          <p>
            {video.status === 'pending_upload'
              ? 'The upload has not finished. If you closed the page during the upload, upload the file again.'
              : 'This video is being prepared for streaming. This page updates on its own when it is ready.'}
          </p>
        </Notice>
      )}

      {video.description ? <p className="video-page__description">{video.description}</p> : null}

      <dl className="details">
        <div>
          <dt>File</dt>
          <dd>
            {video.original_filename} · {formatBytes(video.size_bytes)}
          </dd>
        </div>
        {video.renditions.length ? (
          <div>
            <dt>Qualities</dt>
            <dd>{video.renditions.map((r) => r.name).join(', ')}</dd>
          </div>
        ) : null}
      </dl>

      {canManage && video.status === 'ready' ? (
        <>
          <SharesSection videoId={video.id} duration={video.duration_seconds} version={sharesVersion} onShare={() => setShareOpen(true)} />
          <ViewsSection videoId={video.id} version={sharesVersion} />
        </>
      ) : null}

      <EditDialog open={editOpen} video={video} onClose={() => setEditOpen(false)} onSaved={onChange} />
      <DeleteDialog open={deleteOpen} video={video} onClose={() => setDeleteOpen(false)} />
      <ShareDialog videoId={video.id} open={shareOpen} onClose={() => setShareOpen(false)} onShared={() => setSharesVersion((v) => v + 1)} />
    </article>
  )
}

function SharesSection({ videoId, duration, version, onShare }: { videoId: string; duration: number | null; version: number; onShare: () => void }) {
  const shares = useResource<Share[]>(`${videoId}:${version}`, async (signal) => (await api<{ shares: Share[] }>(`/api/media/videos/${videoId}/shares`, { signal })).shares)
  const [revoking, setRevoking] = useState<Share | null>(null)
  const [error, setError] = useState<string | null>(null)

  const revoke = async (share: Share) => {
    setError(null)
    try {
      await api(`/api/media/videos/${videoId}/shares/${share.id}`, { method: 'DELETE' })
      await shares.reload()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setRevoking(null)
    }
  }

  return (
    <section className="section" aria-labelledby="shares-title">
      <div className="section__header">
        <h2 id="shares-title" className="section__title">
          Share links
        </h2>
        <button type="button" className="button button--secondary button--small" onClick={() => void shares.reload()}>
          Refresh
        </button>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <Loadable loading={shares.loading && !shares.data} error={shares.data ? null : shares.error} onRetry={() => void shares.reload()}>
        {shares.data?.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Recipient</th>
                  <th scope="col">Status</th>
                  <th scope="col">Views</th>
                  <th scope="col">Watched</th>
                  <th scope="col">Last viewed</th>
                  <th scope="col">Expires</th>
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shares.data.map((s) => (
                  <tr key={s.id}>
                    <td>{s.recipient_email}</td>
                    <td>
                      <ShareStatusBadge status={s.status} />
                    </td>
                    <td>
                      {s.view_count}
                      {s.max_views ? ` / ${s.max_views}` : ''}
                    </td>
                    <td>
                      <span className="watched">
                        <progress className="progress progress--small" max={100} value={percentWatched(s.max_position_seconds, duration)} aria-label={`${s.recipient_email} watched`} />
                        {percentWatched(s.max_position_seconds, duration)}%
                      </span>
                    </td>
                    <td>{formatDateTime(s.last_viewed_at)}</td>
                    <td>{s.expires_at ? formatDateTime(s.expires_at) : 'Never'}</td>
                    <td className="table__actions">
                      {s.status === 'active' || s.status === 'exhausted' ? (
                        <>
                          <CopyButton text={s.url} />
                          <button type="button" className="button button--danger-outline button--small" onClick={() => setRevoking(s)}>
                            Revoke
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="Not shared yet">
            <p>Share this video with people outside your company. Each one gets a personal link.</p>
            <button type="button" className="button button--primary" onClick={onShare}>
              Share this video
            </button>
          </EmptyState>
        )}
      </Loadable>

      <Dialog open={revoking !== null} title="Revoke this link?" onClose={() => setRevoking(null)}>
        {revoking ? (
          <div className="stack">
            <p>
              <strong>{revoking.recipient_email}</strong> will no longer be able to start or continue watching. Video already loaded
              in their player stops within 10 minutes.
            </p>
            <div className="actions">
              <button type="button" className="button button--secondary" onClick={() => setRevoking(null)} autoFocus>
                Keep link
              </button>
              <button type="button" className="button button--danger" onClick={() => void revoke(revoking)}>
                Revoke link
              </button>
            </div>
          </div>
        ) : null}
      </Dialog>
    </section>
  )
}

function ViewsSection({ videoId, version }: { videoId: string; version: number }) {
  const views = useResource<View[]>(`${videoId}:views:${version}`, async (signal) => (await api<{ views: View[] }>(`/api/media/videos/${videoId}/views`, { signal })).views)
  return (
    <section className="section" aria-labelledby="views-title">
      <div className="section__header">
        <h2 id="views-title" className="section__title">
          Who watched
        </h2>
        <button type="button" className="button button--secondary button--small" onClick={() => void views.reload()}>
          Refresh
        </button>
      </div>
      <Loadable loading={views.loading && !views.data} error={views.data ? null : views.error} onRetry={() => void views.reload()}>
        {views.data?.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Viewer</th>
                  <th scope="col">Started</th>
                  <th scope="col">Reached</th>
                  <th scope="col">Time watched</th>
                  <th scope="col">Finished</th>
                </tr>
              </thead>
              <tbody>
                {views.data.map((v) => (
                  <tr key={v.session_id}>
                    <td>
                      {v.viewer.email} <span className="muted">({v.viewer.kind === 'recipient' ? 'link' : 'colleague'})</span>
                    </td>
                    <td>{formatDateTime(v.started_at)}</td>
                    <td>{formatDuration(v.max_position_seconds)}</td>
                    <td>{formatDuration(v.watched_seconds)}</td>
                    <td>{v.completed ? 'Yes' : 'No'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Nobody has watched this video yet.</p>
        )}
      </Loadable>
    </section>
  )
}

function EditDialog({ open, video, onClose, onSaved }: { open: boolean; video: Video; onClose: () => void; onSaved: (v: Video) => void }) {
  return (
    <Dialog open={open} title="Edit video" onClose={onClose}>
      <EditForm video={video} onClose={onClose} onSaved={onSaved} />
    </Dialog>
  )
}

function EditForm({ video, onClose, onSaved }: { video: Video; onClose: () => void; onSaved: (v: Video) => void }) {
  const [title, setTitle] = useState(video.title)
  const [description, setDescription] = useState(video.description)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const res = await api<{ video: Video }>(`/api/media/videos/${video.id}`, { method: 'PATCH', body: { title: title.trim(), description } })
      onSaved(res.video)
      onClose()
    } catch (err) {
      setError(messageOf(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="stack" onSubmit={submit}>
      <TextField label="Title" required maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} autoFocus error="Enter a title." />
      <TextAreaField label="Description" rows={4} maxLength={5000} value={description} onChange={(e) => setDescription(e.target.value)} />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="actions">
        <button type="submit" className="button button--primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}

function DeleteDialog({ open, video, onClose }: { open: boolean; video: Video; onClose: () => void }) {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const remove = async () => {
    setBusy(true)
    setError(null)
    try {
      await api(`/api/media/videos/${video.id}`, { method: 'DELETE' })
      navigate('/videos', { replace: true })
    } catch (err) {
      setError(messageOf(err))
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} title="Delete this video?" onClose={onClose}>
      <div className="stack">
        <p>
          <strong>{video.title}</strong> and all its share links are deleted for everyone. This cannot be undone.
        </p>
        {error ? <Notice kind="error">{error}</Notice> : null}
        <div className="actions">
          <button type="button" className="button button--secondary" onClick={onClose} autoFocus>
            Keep video
          </button>
          <button type="button" className="button button--danger" onClick={() => void remove()} disabled={busy}>
            {busy ? 'Deleting…' : 'Delete video'}
          </button>
        </div>
      </div>
    </Dialog>
  )
}
