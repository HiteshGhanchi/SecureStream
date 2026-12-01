import { describe, expect, it } from 'vitest'
import { formatBytes, formatDuration, percentWatched, toLocalInputValue } from './format'

describe('format', () => {
  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(250 * 1024 * 1024)).toBe('250 MB')
    expect(formatBytes(-1)).toBe('—')
  })

  it('formats durations', () => {
    expect(formatDuration(75)).toBe('1:15')
    expect(formatDuration(3725)).toBe('1:02:05')
    expect(formatDuration(5.6)).toBe('0:06')
    expect(formatDuration(null)).toBe('—')
  })

  it('computes how much was watched, capped at 100', () => {
    expect(percentWatched(30, 60)).toBe(50)
    expect(percentWatched(90, 60)).toBe(100)
    expect(percentWatched(10, null)).toBe(0)
  })

  it('builds datetime-local values in local time', () => {
    expect(toLocalInputValue(new Date(2026, 0, 5, 9, 7))).toBe('2026-01-05T09:07')
  })
})
