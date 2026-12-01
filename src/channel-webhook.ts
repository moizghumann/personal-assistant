import type { Context } from 'hono'
import { clerkBillingUrl, hasClerkPro } from './clerk-billing.js'
import { clerkLinkMessage, requestClerkDeviceCode } from './clerk-device.js'
import { createDb, findChannelClerkUser } from './db.js'
import { channelCredential, sendChannelReply } from './channel-delivery.js'
import type { ChannelTarget } from './channel-message.js'

export async function receiveChannelMessage(
  c: Context, externalUserId: string, message: ChannelTarget & { text: string; attachment?: unknown },
) {
  const { DATABASE_URL, AGENT_WORKER_URL, AGENT_WORKER_TOKEN, CLERK_SECRET_KEY, CLERK_ISSUER_URL } = process.env
  const channel = message.channel ?? 'telegram'
  const label = channel === 'linq' ? 'Linq' : 'Telegram'
  if (!DATABASE_URL || !AGENT_WORKER_URL || !AGENT_WORKER_TOKEN || !channelCredential(process.env, message)) {
    return c.text(label + ' webhook is not configured', 503)
  }

  function handoff(path: string, body: object) {
    return fetch(new URL(path, AGENT_WORKER_URL), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + AGENT_WORKER_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
  }

  try {
    const clerkUserId = await findChannelClerkUser(createDb(DATABASE_URL), channel, externalUserId)
    if (clerkUserId) {
      if (!await hasClerkPro(clerkUserId, CLERK_SECRET_KEY)) {
        const url = await clerkBillingUrl(CLERK_ISSUER_URL)
        await sendChannelReply(process.env, message, 'Upgrade to Pro to use the assistant.\n\n' + url, 'upgrade')
        return c.body(null, 204)
      }
      const response = await handoff('/' + channel, { ...message, clerkUserId })
      return response.status === 202 ? c.body(null, 204) : c.text(label + ' agent is unavailable', 503)
    }

    const { userCode, verificationUrl, ...device } = await requestClerkDeviceCode(process.env)
    const target = message.channel === 'linq'
      ? { channel: 'linq', externalUserId, updateId: message.updateId, chatId: message.chatId, userCode, verificationUrl }
      : { updateId: message.updateId, chatId: message.chatId, messageId: message.messageId, threadId: message.threadId }
    const response = await handoff('/' + channel + '/link', { ...target, ...device })
    if (response.status === 204) return c.body(null, 204)
    if (response.status !== 202) return c.text(label + ' account linking is unavailable', 503)
    if (message.channel !== 'linq') {
      await sendChannelReply(process.env, message, clerkLinkMessage(verificationUrl, userCode), 'link')
    }
    return c.body(null, 204)
  } catch {
    console.error('Channel webhook processing failed', channel)
    return c.text(label + ' webhook temporarily unavailable', 503)
  }
}
