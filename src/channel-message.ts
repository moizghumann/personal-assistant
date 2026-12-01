import { z } from 'zod'
import { isClerkUserId, isTelegramReply, telegramConversation } from './telegram-api.js'
import type { ScopedTelegramReply, TelegramReply } from './telegram-api.js'

export const linqId = z.string().regex(/^[a-zA-Z0-9_-]{1,90}$/)
export const linqTargetSchema = z.object({
  channel: z.literal('linq'),
  updateId: linqId,
  chatId: linqId,
  externalUserId: linqId,
})
export const linqAttachmentSchema = z.object({
  fileId: linqId,
  name: z.string().min(1).max(255).regex(/^[^\x00-\x1f\x7f]+$/),
  mimeType: z.string().max(127).optional(),
  size: z.number().int().nonnegative().optional(),
  downloadUrl: z.url().max(4096).optional(),
})
const linqMessageSchema = linqTargetSchema.extend({
  text: z.string().trim().min(1).max(20_000),
  attachment: linqAttachmentSchema.optional(),
  clerkUserId: z.custom<string>(isClerkUserId),
})
export type LinqTarget = z.infer<typeof linqTargetSchema>
export type LinqMessage = z.infer<typeof linqMessageSchema>
export type TelegramTarget = Pick<TelegramReply, 'updateId' | 'chatId' | 'messageId' | 'threadId' | 'directTopicId'> & { channel?: 'telegram' }
export type ChannelTarget = TelegramTarget | LinqTarget
export type ChannelMessage = (ScopedTelegramReply & TelegramTarget) | LinqMessage
export type ChannelWorkflowInput = ChannelMessage & { previousWorkflowId?: string }

export function isChannelMessage(input: unknown): input is ChannelMessage {
  if (!input || typeof input !== 'object') return false
  if ('channel' in input && input.channel === 'linq') return linqMessageSchema.safeParse(input).success
  return (!('channel' in input) || input.channel === undefined || input.channel === 'telegram') && isTelegramReply(input)
}

export function channelConversation(message: ChannelMessage) {
  return message.channel === 'linq'
    ? `clerk:${message.clerkUserId}:linq:${message.chatId}:${message.externalUserId}`
    : telegramConversation(message)
}

export function channelRunId(message: ChannelTarget) {
  return `${message.channel ?? 'telegram'}-${message.updateId}`
}
