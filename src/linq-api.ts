import Linq from '@linqapp/sdk'
import type { SupportedContentType } from '@linqapp/sdk/resources/attachments'
import { z } from 'zod'
import { linqAttachmentSchema, linqId } from './channel-message.js'
import type { LinqTarget } from './channel-message.js'
import type { TelegramDocument } from './telegram-api.js'

const messageEventSchema = z.object({
  chat: z.object({
    id: linqId,
    is_group: z.boolean().nullish(),
    health_status: z.object({ status: z.string() }).nullish(),
  }),
  direction: z.enum(['inbound', 'outbound']),
  service: z.enum(['iMessage', 'SMS', 'RCS']),
  id: linqId,
  sender_handle: z.object({ id: linqId, handle: z.string().optional(), is_me: z.boolean().nullish() }),
  reconciled_at: z.string().nullish(),
  parts: z.array(z.object({ type: z.string() }).passthrough()),
})

export function linqClient(key: string) {
  return new Linq({ apiKey: key, maxRetries: 0, timeout: 5_000, fetchOptions: { redirect: 'manual' } })
}

export function parseLinqUpdate(event: unknown) {
  if (!event || typeof event !== 'object' || !('event_type' in event)) return 'Invalid Linq event'
  if (event.event_type !== 'message.received') return null
  if (!('webhook_version' in event) || event.webhook_version !== '2026-02-03' || !('data' in event)) {
    return 'Linq webhook requires version 2026-02-03'
  }
  const parsed = messageEventSchema.safeParse(event.data)
  if (!parsed.success) return 'Invalid Linq message'
  const data = parsed.data
  if (data.chat.is_group !== false || data.chat.health_status?.status === 'OPTED_OUT' ||
    data.direction !== 'inbound' || data.service !== 'iMessage' ||
    data.sender_handle.is_me || data.reconciled_at) return null

  const text = data.parts.flatMap(({ type, value }) =>
    (type === 'text' || type === 'link') && typeof value === 'string' ? [value] : []).join('\n').trim()
  if (/^(?:stop|unsubscribe|opt[\s-]*out|cancel|end|quit|stop (?:texting|messaging)(?: me)?)[.!]?$/i.test(text)) return null

  // shortcut: process one attachment per turn, extend the shared file tools before supporting albums.
  const media = data.parts.find(part => part.type === 'media')
  const attachment = media && linqAttachmentSchema.safeParse({
    fileId: media.id, name: media.filename, mimeType: media.mime_type,
    size: media.size_bytes, downloadUrl: media.url,
  })
  if (!text && !attachment?.success) return null
  return {
    channel: 'linq' as const, updateId: data.id, chatId: data.chat.id, externalUserId: data.sender_handle.id,
    senderPhone: data.sender_handle.handle,
    text: text.slice(0, 20_000).toWellFormed() || 'I uploaded a file.',
    ...(attachment?.success && { attachment: attachment.data }),
  }
}

const fileTypes: Partial<Record<string, SupportedContentType>> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export async function sendLinqReply(key: string, target: LinqTarget, text: string, purpose: string, file?: TelegramDocument) {
  const client = linqClient(key)
  let media
  if (file) {
    const contentType = fileTypes[file.name.split('.').at(-1)?.toLowerCase() ?? '']
    if (!contentType) throw new Error('Linq does not support this reply file type')
    const upload = await client.attachments.create({ filename: file.name, content_type: contentType, size_bytes: file.bytes.byteLength })
    const url = new URL(upload.upload_url)
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid Linq upload URL')
    const result = await fetch(url, {
      method: 'PUT', headers: upload.required_headers, body: file.bytes,
      redirect: 'manual', signal: AbortSignal.timeout(10_000),
    })
    if (!result.ok) throw new Error('Linq file upload failed')
    media = { type: 'media' as const, attachment_id: upload.attachment_id }
  }
  const message = await client.chats.messages.send(target.chatId, { message: {
    parts: [{ type: 'text', value: text }, ...(media ? [media] : [])],
    idempotency_key: `assistant-${target.updateId}-${purpose}`,
  } })
  if (typeof message.message?.id !== 'string') throw new Error('Linq delivery acknowledgement missing')
  return message.message.id
}

export async function fetchLinqAttachment(key: string, attachment: z.infer<typeof linqAttachmentSchema>) {
  const download = (value: string) => {
    const url = new URL(value)
    if (url.origin !== 'https://cdn.linqapp.com' || url.username || url.password) throw new Error('Invalid Linq download URL')
    return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
  }
  if (attachment.downloadUrl) {
    const result = await download(attachment.downloadUrl)
    if (![401, 403, 404].includes(result.status)) return result
    await result.body?.cancel()
  }
  const fresh = await linqClient(key).attachments.retrieve(attachment.fileId)
  if (!fresh.download_url) throw new Error('Linq attachment is unavailable')
  return download(fresh.download_url)
}
