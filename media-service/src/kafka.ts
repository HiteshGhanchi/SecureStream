// Kafka through @confluentinc/kafka-javascript (librdkafka, KafkaJS-style API; ADR 0004).
// Only this file and worker.ts load the native client, so the API process and the tests do not.
import confluent from '@confluentinc/kafka-javascript'
import type { Logger } from 'pino'
import type { Publisher } from './relay.js'

const { Kafka, logLevel } = confluent.KafkaJS

export function createKafka(brokers: string[], clientId: string) {
  return new Kafka({ kafkaJS: { brokers, clientId, logLevel: logLevel.WARN } })
}

export type KafkaClient = ReturnType<typeof createKafka>

/** An idempotent producer that waits for every in-sync replica (acks=all). */
export async function createPublisher(kafka: KafkaClient): Promise<Publisher & { disconnect(): Promise<void> }> {
  const producer = kafka.producer({ kafkaJS: { idempotent: true, acks: -1 } })
  await producer.connect()
  return {
    async publish(messages) {
      const byTopic = new Map<string, typeof messages>()
      for (const message of messages) byTopic.set(message.topic, [...(byTopic.get(message.topic) ?? []), message])
      await producer.sendBatch({
        topicMessages: [...byTopic].map(([topic, list]) => ({
          topic,
          messages: list.map(({ key, value, headers }) => ({ key, value, headers })),
        })),
      })
    },
    disconnect: () => producer.disconnect(),
  }
}

export interface ConsumedMessage {
  topic: string
  value: string | null
  /** Header values as strings (`event-id`, `event-type`, `request-id`, ...). */
  headers: Record<string, string>
}

// Same rule as for X-Request-Id: anything else is dropped, not logged.
const VALID_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/

/** The `request-id` header if it is sane, otherwise null (events published before F11 have none). */
export function requestIdFrom(headers: Record<string, string>): string | null {
  const value = headers['request-id']
  return value !== undefined && VALID_REQUEST_ID.test(value) ? value : null
}

export function decodeHeaders(raw: Record<string, unknown> | undefined): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(raw ?? {})) {
    const first = Array.isArray(value) ? value[0] : value
    if (typeof first === 'string') headers[name] = first
    else if (Buffer.isBuffer(first)) headers[name] = first.toString('utf8')
  }
  return headers
}

/**
 * Consume topics one message at a time. A handler that throws makes the message be delivered
 * again (offsets are committed only for messages whose handler resolved).
 */
export async function runConsumer(
  kafka: KafkaClient,
  groupId: string,
  topics: readonly string[],
  handle: (message: ConsumedMessage) => Promise<void>,
  log: Logger,
) {
  const consumer = kafka.consumer({ kafkaJS: { groupId, fromBeginning: true, autoCommit: true } })
  await consumer.connect()
  await consumer.subscribe({ topics: [...topics] })
  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      await handle({ topic, value: message.value?.toString('utf8') ?? null, headers: decodeHeaders(message.headers) })
    },
  })
  log.info({ group_id: groupId, topics }, 'consumer started')
  return consumer
}
