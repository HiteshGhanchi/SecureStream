import { useEffect, useRef, useState } from 'react'

const REDUCED = '(prefers-reduced-motion: reduce)'

/**
 * The product demo on the public pages: muted, looping, no controls. It shows only the poster
 * under reduced motion, and pauses while scrolled out of view.
 */
export function HeroVideo() {
  const ref = useRef<HTMLVideoElement>(null)
  const [reduced, setReduced] = useState(() => window.matchMedia(REDUCED).matches)
  const visible = useRef(false)
  const [userPaused, setUserPaused] = useState(false)

  useEffect(() => {
    const query = window.matchMedia(REDUCED)
    const onChange = () => setReduced(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    const video = ref.current
    if (!video) return
    const sync = () => {
      if (reduced || userPaused || !visible.current) video.pause()
      else void video.play().catch(() => undefined)
    }
    const observer = new IntersectionObserver((entries) => {
      visible.current = entries[entries.length - 1]?.isIntersecting ?? true
      sync()
    })
    observer.observe(video)
    sync()
    return () => observer.disconnect()
  }, [reduced, userPaused])

  return (
    <>
    <video
      ref={ref}
      className="hero__video"
      autoPlay={!reduced}
      muted
      loop
      playsInline
      preload="metadata"
      poster="/demo-poster.jpg"
      aria-hidden="true"
      tabIndex={-1}
    >
      <source src="/demo.mp4" type="video/mp4" />
      <source src="/demo.webm" type="video/webm" />
    </video>
    {reduced ? null : (
      <button type="button" className="hero__toggle" aria-label={userPaused ? 'Play demo video' : 'Pause demo video'} onClick={() => setUserPaused((p) => !p)}>
        <svg aria-hidden="true" viewBox="0 0 12 12" fill="currentColor">
          {userPaused ? <path d="M3 1.5 10.5 6 3 10.5z" /> : <path d="M2.5 1.5h2.6v9H2.5zM6.9 1.5h2.6v9H6.9z" />}
        </svg>
      </button>
    )}
    </>
  )
}
