// JSON lines on stdout, one object per event, like the other services.
type Level = 'debug' | 'info' | 'warn' | 'error'
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>): void
  /** A logger that adds these fields to every line (request_id, video_id, event_id). */
  child(fields: Record<string, unknown>): Logger
}

function serialize(value: unknown): unknown {
  return value instanceof Error ? { name: value.name, message: value.message } : value
}

export function createLogger(
  level: Level = 'info',
  write: (line: string) => void = (l) => console.log(l),
  bound: Record<string, unknown> = {},
): Logger {
  const emit = (at: Level) => (msg: string, fields: Record<string, unknown> = {}) => {
    if (ORDER[at] < ORDER[level]) return
    const merged = { ...bound, ...fields }
    // Undefined fields (a request id an old event does not have) are left out, not written as null.
    const entry = Object.fromEntries(
      Object.entries(merged)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, serialize(v)]),
    )
    write(JSON.stringify({ ts: new Date().toISOString(), level: at, service: 'video-processor', msg, ...entry }))
  }
  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    child: (fields) => createLogger(level, write, { ...bound, ...fields }),
  }
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child: () => silentLogger,
}
