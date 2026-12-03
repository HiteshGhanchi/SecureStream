import type HlsType from 'hls.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import { messageOf } from '../lib/errors'
import type { Playback } from '../lib/types'

type Props = {
  /** Starts (or restarts) a playback session: employee or share-link recipient. */
  start: () => Promise<Playback>
  poster?: string | null
  title: string
}

type Level = { index: number; label: string }

// A token or segment URL expiring mid-watch restarts playback quietly; repeated failures stop.
const MAX_RESTARTS = 4
const RESTART_WINDOW_MS = 60_000
const WATERMARK_MOVE_MS = 7_000

function clockText(d = new Date()): string {
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function isAuthFailure(data: { response?: { code?: number } }): boolean {
  const code = data.response?.code
  return code === 401 || code === 403
}

/**
 * Plays a protected video. The playlist URL carries a short-lived playback token and every
 * segment is a short-lived presigned URL (ADR 0005), so when either expires the player asks
 * for a new session and continues where it was. The watermark (viewer email and the time)
 * moves around the frame; it is drawn by the page, so it deters and traces but cannot prevent
 * copying. Fullscreen is applied to the frame, not the <video>, so the watermark stays visible.
 */
export function Player({ start, poster, title }: Props) {
  const frameRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<HlsType | null>(null)
  const playbackRef = useRef<Playback | null>(null)
  const restartsRef = useRef<number[]>([])
  const resumeRef = useRef<{ time: number; playing: boolean } | null>(null)
  const startRef = useRef(start)
  // The hls.js error handler is registered once; it calls whatever restart is current.
  const restartRef = useRef<() => void>(() => undefined)
  // Bumped on mount and unmount: a load that finishes for an unmounted player does nothing.
  const mountRef = useRef(0)
  // One restart at a time: a single expiry makes hls.js report several failed requests.
  const restartingRef = useRef(false)
  // The playback token expired while paused (heartbeat refused): start a new session on play.
  const staleRef = useRef(false)

  const [error, setError] = useState<string | null>(null)
  const [watermark, setWatermark] = useState<string | null>(null)
  const [clock, setClock] = useState(clockText())
  const [position, setPosition] = useState({ top: 12, left: 8 })
  const [levels, setLevels] = useState<Level[]>([])
  const [level, setLevel] = useState(-1)
  const [fullscreen, setFullscreen] = useState(false)

  useEffect(() => {
    startRef.current = start
  })

  const load = useCallback(async (mount: number) => {
    const video = videoRef.current
    if (!video) return
    const playback = await startRef.current()
    if (mount !== mountRef.current) return
    playbackRef.current = playback
    staleRef.current = false
    setWatermark(playback.watermark.text)

    const { default: Hls } = await import('hls.js')
    if (mount !== mountRef.current) return
    setError(null)
    if (Hls.isSupported()) {
      if (!hlsRef.current) {
        const hls = new Hls({ enableWorker: true, capLevelToPlayerSize: true })
        hlsRef.current = hls
        hls.attachMedia(video)
        hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
          setLevels(
            data.levels
              .map((l, index) => ({ index, label: l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)} kbps` }))
              .sort((a, b) => b.index - a.index),
          )
          const resume = resumeRef.current
          if (resume) {
            video.currentTime = resume.time
            if (resume.playing) void video.play().catch(() => undefined)
            resumeRef.current = null
          }
        })
        hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => setLevel(hls.autoLevelEnabled ? -1 : data.level))
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (isAuthFailure(data) || (data.fatal && data.type === Hls.ErrorTypes.NETWORK_ERROR)) {
            restartRef.current()
          } else if (data.fatal && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError()
          } else if (data.fatal) {
            setError('This video could not be played.')
          }
        })
      }
      hlsRef.current.loadSource(playback.playlist_url)
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // Safari without Media Source Extensions plays HLS natively.
      const resume = resumeRef.current
      video.src = playback.playlist_url
      if (resume) {
        video.addEventListener(
          'loadedmetadata',
          () => {
            video.currentTime = resume.time
            if (resume.playing) void video.play().catch(() => undefined)
          },
          { once: true },
        )
        resumeRef.current = null
      }
    } else {
      setError('This browser cannot play the video. Try a current version of Chrome, Edge, Firefox or Safari.')
    }
  }, [])

  const restart = useCallback(async () => {
    if (restartingRef.current) return
    const now = Date.now()
    restartsRef.current = restartsRef.current.filter((t) => now - t < RESTART_WINDOW_MS)
    if (restartsRef.current.length >= MAX_RESTARTS) {
      setError('Playback keeps failing. Reload the page to try again.')
      return
    }
    restartsRef.current.push(now)
    restartingRef.current = true
    const video = videoRef.current
    if (video) resumeRef.current = { time: video.currentTime, playing: !video.paused }
    try {
      await load(mountRef.current)
    } catch (err) {
      setError(messageOf(err))
    } finally {
      restartingRef.current = false
    }
  }, [load])

  useEffect(() => {
    restartRef.current = () => void restart()
  }, [restart])

  useEffect(() => {
    const mount = ++mountRef.current
    // Started one tick later: in development React mounts, unmounts and mounts again at once,
    // and the cleanup cancels this timer, so only one playback session is opened.
    const timer = window.setTimeout(() => {
      load(mount).catch((err: unknown) => {
        if (mount === mountRef.current) setError(messageOf(err))
      })
    }, 0)
    return () => {
      window.clearTimeout(timer)
      mountRef.current += 1
      hlsRef.current?.destroy()
      hlsRef.current = null
    }
  }, [load])

  // Heartbeats: who watched and how far. keepalive lets the last one leave with the page.
  useEffect(() => {
    const send = (final = false) => {
      const playback = playbackRef.current
      const video = videoRef.current
      if (!playback || !video) return
      void fetch(playback.heartbeat_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ position_seconds: Math.floor(video.currentTime), playing: !video.paused && !video.ended }),
        keepalive: true,
      })
        .then((res) => {
          // The playback token (in the URL) lives 5 minutes; segments keep playing longer. When
          // heartbeats are refused, open a new session now, or on the next play if paused.
          if (res.status !== 401 || final) return
          if (!video.paused && !video.ended) restartRef.current()
          else staleRef.current = true
        })
        .catch(() => undefined)
    }
    const onPageHide = () => send(true)
    let timer: number | undefined
    const schedule = () => {
      const seconds = playbackRef.current?.heartbeat_interval_seconds ?? 15
      timer = window.setTimeout(() => {
        send()
        schedule()
      }, seconds * 1000)
    }
    schedule()
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pagehide', onPageHide)
      send(true)
    }
  }, [])

  // The watermark's clock ticks every second and the mark moves every few seconds.
  useEffect(() => {
    const tick = window.setInterval(() => setClock(clockText()), 1000)
    const move = window.setInterval(() => setPosition({ top: 6 + Math.random() * 78, left: 4 + Math.random() * 60 }), WATERMARK_MOVE_MS)
    return () => {
      window.clearInterval(tick)
      window.clearInterval(move)
    }
  }, [])

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === frameRef.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void frameRef.current?.requestFullscreen().catch(() => undefined)
  }

  const chooseLevel = (value: number) => {
    setLevel(value)
    if (hlsRef.current) hlsRef.current.currentLevel = value
  }

  return (
    <div className="player">
      <div ref={frameRef} className={fullscreen ? 'player__frame player__frame--fullscreen' : 'player__frame'}>
        <video
          ref={videoRef}
          className="player__video"
          controls
          playsInline
          poster={poster ?? undefined}
          aria-label={title}
          controlsList="nodownload nofullscreen noremoteplayback"
          disablePictureInPicture
          onContextMenu={(e) => e.preventDefault()}
          onPlay={() => {
            if (staleRef.current) restartRef.current()
          }}
          onError={() => {
            if (!hlsRef.current) restartRef.current()
          }}
        />
        {watermark ? (
          <div className="player__watermark" style={{ top: `${position.top}%`, left: `${position.left}%` }} aria-hidden="true">
            {watermark} · {clock}
          </div>
        ) : null}
        {error ? (
          <div className="player__error" role="alert">
            {error}
          </div>
        ) : null}
      </div>
      <div className="player__toolbar">
        {levels.length > 1 ? (
          <label className="player__quality">
            <span>Quality</span>
            <select className="input input--compact" value={level} onChange={(e) => chooseLevel(Number(e.target.value))}>
              <option value={-1}>Auto</option>
              {levels.map((l) => (
                <option key={l.index} value={l.index}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span />
        )}
        <button type="button" className="button button--secondary button--small" onClick={toggleFullscreen}>
          {fullscreen ? 'Exit full screen' : 'Full screen'}
        </button>
      </div>
      {watermark ? <p className="player__note">Your email address is shown on the video while you watch.</p> : null}
    </div>
  )
}
