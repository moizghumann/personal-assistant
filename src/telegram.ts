import type { Context } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'
import { receiveChannelMessage } from './channel-webhook.js'
import { receiveOnboarding } from './onboarding.js'
import { parsePrivateTelegramUpdate } from './telegram-api.js'

export async function receiveTelegramWebhook(c: Context) {
  const { TELEGRAM_WEBHOOK_SECRET } = process.env
  if (!TELEGRAM_WEBHOOK_SECRET) return c.text('Telegram webhook is not configured', 503)

  const secret = c.req.header('X-Telegram-Bot-Api-Secret-Token')
  if (!secret || !await timingSafeEqual(secret, TELEGRAM_WEBHOOK_SECRET)) return c.text('Unauthorized', 401)

  const update = parsePrivateTelegramUpdate(await c.req.json().catch(() => null))
  if (typeof update === 'string') return c.text(update, 400)
  if (!update) return c.body(null, 204)
  const { telegramUserId, ...message } = update
  return await receiveOnboarding(c, telegramUserId, message) ?? receiveChannelMessage(c, telegramUserId, message)
}
