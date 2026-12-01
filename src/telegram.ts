import type { Context } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'
import { clerkBillingUrl, hasClerkPro } from './clerk-billing.js'
import { requestClerkDeviceCode } from './clerk-device.js'
import { createDb, findTelegramClerkUser } from './db.js'
import { parsePrivateTelegramUpdate, sendTelegramReply } from './telegram-api.js'

export async function receiveTelegramWebhook(c: Context) {
  const { TELEGRAM_WEBHOOK_SECRET, TELEGRAM_BOT_TOKEN, DATABASE_URL, AGENT_WORKER_URL, AGENT_WORKER_TOKEN } = process.env
  if (!TELEGRAM_WEBHOOK_SECRET) return c.text('Telegram webhook is not configured', 503)

  const secret = c.req.header('X-Telegram-Bot-Api-Secret-Token')
  if (!secret || !await timingSafeEqual(secret, TELEGRAM_WEBHOOK_SECRET)) return c.text('Unauthorized', 401)

  const update = parsePrivateTelegramUpdate(await c.req.json().catch(() => null))
  if (typeof update === 'string') return c.text(update, 400)
  if (!update) return c.body(null, 204)
  if (!DATABASE_URL || !AGENT_WORKER_URL || !AGENT_WORKER_TOKEN || !TELEGRAM_BOT_TOKEN) {
    return c.text('Telegram webhook is not configured', 503)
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

  const { telegramUserId, ...message } = update
  try {
    const clerkUserId = await findTelegramClerkUser(createDb(DATABASE_URL), telegramUserId)
    if (clerkUserId) {
      if (!await hasClerkPro(clerkUserId, process.env.CLERK_SECRET_KEY)) {
        const url = await clerkBillingUrl(process.env.CLERK_ISSUER_URL)
        await sendTelegramReply(TELEGRAM_BOT_TOKEN, message, 'Upgrade to Pro to use the assistant.\n\n' + url)
        return c.body(null, 204)
      }
      const response = await handoff('/telegram', { ...message, clerkUserId })
      return response.status === 202 ? c.body(null, 204) : c.text('Telegram agent is unavailable', 503)
    }

    const { userCode, verificationUrl, ...device } = await requestClerkDeviceCode(process.env)
    const { updateId, chatId, messageId, threadId } = message
    const response = await handoff('/telegram/link', { updateId, chatId, messageId, threadId, ...device })
    if (response.status === 204) return c.body(null, 204)
    if (response.status !== 202) return c.text('Telegram account linking is unavailable', 503)
    await sendTelegramReply(TELEGRAM_BOT_TOKEN, message,
      'Connect your account\n\nOpen ' + verificationUrl + ', enter code ' + userCode +
      ', and sign in with Google to approve. Use this code only to connect your own Telegram account.')
    return c.body(null, 204)
  } catch {
    console.error('Telegram webhook processing failed')
    return c.text('Telegram webhook temporarily unavailable', 503)
  }
}
