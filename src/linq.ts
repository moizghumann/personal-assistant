import type { Context } from 'hono'
import { receiveChannelMessage } from './channel-webhook.js'
import { linqClient, parseLinqUpdate } from './linq-api.js'
import { receiveOnboarding } from './onboarding.js'

export async function receiveLinqWebhook(c: Context) {
  const { LINQ_WEBHOOK_SECRET, LINQ_API_V3_API_KEY } = process.env
  if (!LINQ_WEBHOOK_SECRET || !LINQ_API_V3_API_KEY) return c.text('Linq webhook is not configured', 503)

  let event: unknown
  try {
    event = linqClient(LINQ_API_V3_API_KEY).webhooks.unwrap(await c.req.text(), {
      headers: c.req.header(),
      key: LINQ_WEBHOOK_SECRET,
    })
  } catch {
    return c.text('Unauthorized', 401)
  }

  const message = parseLinqUpdate(event)
  if (typeof message === 'string') return c.text(message, 400)
  if (!message) return c.body(null, 204)
  const { senderPhone, ...target } = message
  return await receiveOnboarding(c, target.externalUserId, target, senderPhone) ??
    receiveChannelMessage(c, target.externalUserId, target)
}
