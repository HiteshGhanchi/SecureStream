// Kafka via @confluentinc/kafka-javascript (librdkafka, KafkaJS-style API; ADR 0004).
import confluent from '@confluentinc/kafka-javascript'
import type { Config } from './config'
import type { Publish } from './events'

const { Kafka, logLevel } = confluent.KafkaJS

export function createKafka(config: Config) {
  return new Kafka({ kafkaJS: { brokers: config.KAFKA_BROKERS, clientId: config.KAFKA_CLIENT_ID, logLevel: logLevel.WARN } })
}

export type KafkaClient = ReturnType<typeof createKafka>

export async function createPublisher(kafka: KafkaClient): Promise<{ publish: Publish; disconnect(): Promise<void> }> {
  const producer = kafka.producer({ kafkaJS: { idempotent: true, acks: -1 } })
  await producer.connect()
  return {
    publish: async ({ topic, key, event }) => {
      await producer.send({
        topic,
        messages: [
          {
            key,
            value: JSON.stringify(event),
            headers: { 'event-id': event.id, 'event-type': event.type, 'event-version': String(event.version) },
          },
        ],
      })
    },
    disconnect: () => producer.disconnect(),
  }
}

/**
 * The consumer processes one message at a time. A transcode can take far longer than Kafka's
 * default 5-minute poll interval, so the interval covers every attempt plus backoff; librdkafka
 * heartbeats from a background thread, so the group does not rebalance meanwhile.
 */
export function maxPollIntervalMs(config: Config): number {
  const perAttempt = config.TRANSCODE_TIMEOUT_SECONDS * 1000 + 10 * 60_000 // download, probe, upload
  const backoff = config.RETRY_BASE_DELAY_MS * 2 ** config.MAX_ATTEMPTS
  return Math.min(86_400_000, perAttempt * config.MAX_ATTEMPTS + backoff)
}

export function createConsumer(kafka: KafkaClient, config: Config) {
  return kafka.consumer({
    kafkaJS: { groupId: config.KAFKA_GROUP_ID, fromBeginning: true, autoCommit: true },
    'max.poll.interval.ms': maxPollIntervalMs(config),
  })
}
