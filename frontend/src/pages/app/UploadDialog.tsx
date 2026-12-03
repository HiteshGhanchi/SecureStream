import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react'
import { Dialog } from '../../components/Dialog'
import { TextAreaField, TextField } from '../../components/Field'
import { Notice } from '../../components/ui'
import { hasRole, useMe } from '../../auth/SessionContext'
import { errorWithPlanHint } from '../../lib/limits'
import { MANAGERS } from '../../lib/types'
import { formatBytes } from '../../lib/format'
import type { Video } from '../../lib/types'
import { uploadVideo } from '../../lib/upload'

type Props = { open: boolean; onClose: () => void; onUploaded: (video: Video) => void }

function titleFrom(filename: string): string {
  return filename.replace(/\.[^./\\]{1,10}$/, '').trim().slice(0, 200)
}

export function UploadDialog({ open, onClose, onUploaded }: Props) {
  return (
    <Dialog open={open} title="Upload a video" onClose={onClose}>
      <UploadForm onDone={(video) => {
        onUploaded(video)
        onClose()
      }} />
    </Dialog>
  )
}

function UploadForm({ onDone }: { onDone: (video: Video) => void }) {
  const me = useMe()
  const canManageBilling = hasRole(me.user.role, MANAGERS)
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [dragging, setDragging] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const controller = useRef<AbortController | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  // Closing the dialog (Esc, ×) unmounts the form: stop the upload rather than leave it running unseen.
  useEffect(() => () => controller.current?.abort(), [])

  const choose = (f: File | null | undefined) => {
    if (!f) return
    setFile(f)
    setError(null)
    if (!title) setTitle(titleFrom(f.name))
  }

  const onDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault()
    setDragging(false)
    choose(e.dataTransfer.files[0])
  }

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!file) {
      setError('Choose a video file first.')
      inputRef.current?.focus()
      return
    }
    controller.current = new AbortController()
    setProgress(0)
    setError(null)
    try {
      const video = await uploadVideo({ file, title: title.trim() || undefined, description: description.trim() || undefined }, setProgress, controller.current.signal)
      onDone(video)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') setError('Upload cancelled.')
      else setError(errorWithPlanHint(err, canManageBilling))
      setProgress(null)
    }
  }

  const uploading = progress !== null
  const percent = Math.round((progress ?? 0) * 100)

  return (
    <form className="stack" onSubmit={submit}>
      <label
        className={dragging ? 'dropzone dropzone--active' : 'dropzone'}
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <input
          ref={inputRef}
          type="file"
          accept="video/*,.mkv,.mov"
          className="dropzone__input"
          disabled={uploading}
          onChange={(e) => choose(e.target.files?.[0])}
        />
        {file ? (
          <span className="dropzone__file">
            <strong>{file.name}</strong> <span className="muted">· {formatBytes(file.size)}</span>
          </span>
        ) : (
          <span>
            <strong>Drop a video here</strong> or click to choose a file
          </span>
        )}
        <span className="dropzone__hint">MP4, MOV, WebM or MKV. It goes straight to private storage.</span>
      </label>

      <TextField label="Title" maxLength={200} value={title} onChange={(e) => setTitle(e.target.value)} disabled={uploading} />
      <TextAreaField
        label="Description"
        hint="Optional. Recipients do not see it."
        maxLength={5000}
        rows={3}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        disabled={uploading}
      />

      {uploading ? (
        <div className="upload-progress">
          <label htmlFor="upload-progress">Uploading… {percent}%</label>
          <progress id="upload-progress" className="progress" max={100} value={percent} />
        </div>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}

      <div className="actions">
        {uploading ? (
          <button type="button" className="button button--secondary" onClick={() => controller.current?.abort()}>
            Cancel upload
          </button>
        ) : null}
        <button type="submit" className="button button--primary" disabled={uploading}>
          {uploading ? 'Uploading…' : 'Upload'}
        </button>
      </div>
    </form>
  )
}
