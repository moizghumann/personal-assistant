import { APIError } from '@linqapp/sdk'
import { linqClient, sendLinqReply } from './linq-api.js'
import { sendTelegramReply, sendTelegramTyping, TelegramRateLimitError, TelegramRejectedError } from './telegram-api.js'
import type { ChannelMessage, ChannelTarget } from './channel-message.js'
import type { TelegramDocument } from './telegram-api.js'

type DeliveryEnv = { TELEGRAM_BOT_TOKEN?: string; LINQ_API_V3_API_KEY?: string }

export function channelCredential(env: DeliveryEnv, target: ChannelTarget) {
  return target.channel === 'linq' ? env.LINQ_API_V3_API_KEY : env.TELEGRAM_BOT_TOKEN
}

export async function sendChannelReply(env: DeliveryEnv, target: ChannelTarget, text: string, purpose: string, file?: TelegramDocument) {
  const key = channelCredential(env, target)
  if (!key) throw new Error('Channel delivery is not configured')
  if (target.channel !== 'linq') return sendTelegramReply(key, target, text, file)

  try {
    return await sendLinqReply(key, target, text, purpose, file)
  } catch (error) {
    if (error instanceof APIError && error.status === 429) {
      const retryAfter = Number(error.headers?.get('retry-after'))
      throw new TelegramRateLimitError(Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter : 1)
    }
    if (error instanceof APIError && error.status && error.status >= 400 && error.status < 500 &&
      ![408, 409].includes(error.status)) throw new TelegramRejectedError(error.status)
    throw new Error('Linq delivery could not be confirmed')
  }
}

export async function sendChannelTyping(env: DeliveryEnv, message: ChannelMessage) {
  const key = channelCredential(env, message)
  if (!key) return
  if (message.channel !== 'linq') return sendTelegramTyping(key, message)
  await linqClient(key).chats.typing.start(message.chatId, { timeout: 1_500 }).catch(() => {})
}
