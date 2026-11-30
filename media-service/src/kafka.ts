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
      await handle({ topic, value: message.value?.toString('utf8') ?? null })
    },
  })
  log.info({ group_id: groupId, topics }, 'consumer started')
  return consumer
}
