import type { Context } from 'hono'
import { captureException, logger } from '@sentry/node'
import { clerkBillingUrl, hasClerkPro } from './clerk-billing.js'
import { clerkLinkMessage, requestClerkDeviceCode } from './clerk-device.js'
import { createDb, findChannelClerkUser, hasPaddlePro } from './db.js'
import { channelCredential, sendChannelReply } from './channel-delivery.js'
import { channelRunId } from './channel-message.js'
import type { ChannelTarget } from './channel-message.js'

export async function receiveChannelMessage(
  c: Context, externalUserId: string, message: ChannelTarget & { text: string; attachment?: unknown },
) {
  const { DATABASE_URL, AGENT_WORKER_URL, AGENT_WORKER_TOKEN, CLERK_SECRET_KEY, CLERK_ISSUER_URL } = process.env
  const channel = message.channel ?? 'telegram'
  const label = channel === 'linq' ? 'Linq' : 'Telegram'
  const metadata = { channel, operation_id: channelRunId(message) }
  if (!DATABASE_URL || !AGENT_WORKER_URL || !AGENT_WORKER_TOKEN || !channelCredential(process.env, message)) {
    logger.error('Channel webhook configuration missing', { channel })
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

  let stage = 'account_lookup'
  try {
    const db = createDb(DATABASE_URL)
    const clerkUserId = await findChannelClerkUser(db, channel, externalUserId)
    if (clerkUserId) {
      stage = 'billing_check'
      const paddleEnabled = Boolean(process.env.PADDLE_PRICE_ID)
      const hasPro = paddleEnabled ? await hasPaddlePro(db, clerkUserId) : await hasClerkPro(clerkUserId, CLERK_SECRET_KEY)
      if (!hasPro) {
        stage = 'send_upgrade'
        const reply = paddleEnabled ? 'This account needs an active Pro subscription to use the assistant.' :
          'Upgrade to Pro to use the assistant.\n\n' + await clerkBillingUrl(CLERK_ISSUER_URL)
        await sendChannelReply(process.env, message, reply, 'upgrade')
        logger.info('Channel upgrade prompted', metadata)
        return c.body(null, 204)
      }
      stage = 'reply_handoff'
      const response = await handoff('/' + channel, { ...message, clerkUserId })
      if (response.status !== 202) {
        logger.warn('Worker handoff rejected', { ...metadata, stage, status_code: response.status })
        return c.text(label + ' agent is unavailable', 503)
      }
      logger.info('Worker accepted reply handoff', metadata)
      return c.body(null, 204)
    }

    stage = 'request_account_link'
    const { userCode, verificationUrl, ...device } = await requestClerkDeviceCode(process.env)
    const target = message.channel === 'linq'
      ? { channel: 'linq', externalUserId, updateId: message.updateId, chatId: message.chatId, userCode, verificationUrl }
      : { updateId: message.updateId, chatId: message.chatId, messageId: message.messageId, threadId: message.threadId }
    stage = 'link_handoff'
    const response = await handoff('/' + channel + '/link', { ...target, ...device })
    if (response.status === 204) return c.body(null, 204)
    if (response.status !== 202) {
      logger.warn('Worker handoff rejected', { ...metadata, stage, status_code: response.status })
      return c.text(label + ' account linking is unavailable', 503)
    }
    if (message.channel !== 'linq') {
      stage = 'send_account_link'
      await sendChannelReply(process.env, message, clerkLinkMessage(verificationUrl, userCode), 'link')
    }
    logger.info('Channel account link requested', metadata)
    return c.body(null, 204)
  } catch {
    console.error('Channel webhook processing failed', channel)
    logger.error('Channel webhook processing failed', { ...metadata, stage })
    captureException(new Error(`Channel webhook failed during ${stage}`), { tags: { channel, stage } })
    return c.text(label + ' webhook temporarily unavailable', 503)
  }
}
