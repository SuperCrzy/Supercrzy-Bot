import type { ChatMessage } from '@/types'
import { createChatStream, type ChatStream } from './chat-stream'

/** Keep each assistant message's streaming buffer independent. */
export function createChatStreamRegistry() {
  const streams = new Map<string, ChatStream>()
  return {
    bind(message: ChatMessage, thinkingMessage: string): ChatStream {
      void streams.get(message.id)?.finish()
      const stream = createChatStream(message, { thinkingMessage })
      streams.set(message.id, stream)
      return stream
    },
    get(messageId: string): ChatStream | undefined { return streams.get(messageId) },
    take(messageId: string): ChatStream | undefined {
      const stream = streams.get(messageId)
      streams.delete(messageId)
      return stream
    },
  }
}
