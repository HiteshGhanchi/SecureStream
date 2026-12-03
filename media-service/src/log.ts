// One log format across services (F11, ADR 0011): JSON lines with `ts` (ISO 8601, UTC), `level` as a
// word, `service`, `msg` and `request_id` when one is known. Same fields as auth and the gateway.
import type { Request } from 'express'
import { pino, type DestinationStream, type Logger } from 'pino'

export function createLogger(service: string, level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service },
      messageKey: 'msg',
      formatters: { level: (label) => ({ level: label }) },
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
    },
    destination,
  )
}

/** The request id pino-http assigned (from X-Request-Id or new), for outbox rows and logs. */
export function requestIdOf(req: Request): string | null {
  return typeof req.id === 'string' && req.id !== '' ? req.id : null
}
