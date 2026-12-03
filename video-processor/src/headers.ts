// Kafka message headers, without the native Kafka client, so tests can load this.
import type { OutgoingEvent } from './events'

// Same rule as X-Request-Id in the HTTP services: anything else is dropped.
const VALID_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/

/** The `request-id` header if present and sane, otherwise null (events published before F11). */
export function requestIdFrom(headers: Record<string, unknown> | undefined): string | null {
  const raw = headers?.['request-id']
  const first = Array.isArray(raw) ? raw[0] : raw
  const value = Buffer.isBuffer(first) ? first.toString('utf8') : typeof first === 'string' ? first : null
  return value !== null && VALID_REQUEST_ID.test(value) ? value : null
}

export function toKafkaMessage({ key, event, requestId }: OutgoingEvent) {
  return {
    key,
    value: JSON.stringify(event),
    headers: {
      'event-id': event.id,
      'event-type': event.type,
      'event-version': String(event.version),
      ...(requestId ? { 'request-id': requestId } : {}),
    },
  }
}
