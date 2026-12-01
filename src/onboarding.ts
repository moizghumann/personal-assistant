import { createHmac } from 'node:crypto'
import { captureException } from '@sentry/node'
import type { Context } from 'hono'
import { z } from 'zod'
import { channelCredential, sendChannelReply } from './channel-delivery.js'
import type { ChannelTarget } from './channel-message.js'
import { claimChannelOnboarding, createDb, hasPaddlePro, linkedChannels, startChannelOnboarding } from './db.js'
import { linqClient } from './linq-api.js'
import { billingUser } from './paddle-billing.js'

const phoneSchema = z.string().max(40).transform(value => value.replace(/[\s().-]/g, ''))
  .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/))
const selection = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('telegram') }),
  z.object({ channel: z.literal('linq'), phone: phoneSchema }),
])

export function onboardingChannels() {
  const bot = process.env.TELEGRAM_BOT_USERNAME?.replace(/^@/, '')
  const line = phoneSchema.safeParse(process.env.LINQ_ONBOARDING_NUMBER)
  return {
    telegram: bot && /^[a-zA-Z0-9_]{5,32}$/.test(bot) ? `https://t.me/${bot}` : undefined,
    linq: line.success ? `sms:${line.data}` : undefined,
    sendFirst: process.env.LINQ_ONBOARDING_SEND_FIRST === 'true' && Boolean(process.env.LINQ_API_V3_API_KEY),
  }
}

function phoneProof(secret: string, phone: string) {
  return createHmac('sha256', secret).update('assistant:onboarding:' + phone).digest('hex')
}

export async function beginOnboarding(c: Context) {
  c.header('Cache-Control', 'no-store')
  const { DATABASE_URL, PADDLE_PRICE_ID, PADDLE_NOTIFICATION_WEBHOOK_SECRET, LINQ_API_V3_API_KEY } = process.env
  if (!DATABASE_URL || !PADDLE_PRICE_ID || !PADDLE_NOTIFICATION_WEBHOOK_SECRET) {
    return c.text('Chat setup is unavailable', 503)
  }
  try {
    const user = await billingUser(c)
    if (!user) return c.text('Unauthorized', 401)
    const db = createDb(DATABASE_URL)
    if (!await hasPaddlePro(db, user)) return c.text('Pro subscription required', 403)
    const input = selection.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.text('Enter a phone number with its country code, starting with +', 400)
    const { channel } = input.data
    const channels = onboardingChannels()
    const url = channels[channel]
    if (!url) return c.text('This chat option is unavailable', 503)
    if ((await linkedChannels(db, user)).includes(channel)) return c.json({ url, linked: true })

    const phone = input.data.channel === 'linq' ? input.data.phone : undefined
    const code = await startChannelOnboarding(db, user, channel,
      phone ? phoneProof(PADDLE_NOTIFICATION_WEBHOOK_SECRET, phone) : null)
    if (!code) return c.text('A setup code is already pending. Try again after it expires.', 409)
    const command = 'connect_' + code
    if (channel === 'telegram') return c.json({ url: url + '?start=' + command })

    let sent = false
    let openMessages = url
    if (phone && LINQ_API_V3_API_KEY) {
      const client = linqClient(LINQ_API_V3_API_KEY)
      try {
        if (channels.sendFirst && (await client.capability.checkIMessage({ address: phone })).available) {
          const result = await client.messages.create({
            to: [phone],
            message: {
              parts: [{ type: 'text', value: 'Hi, this is your personal assistant. To connect this chat, reply with the code on your setup page.' }],
              idempotency_key: 'assistant-onboarding-' + code,
            },
          })
          sent = result.service === 'iMessage'
        }
      } catch {
        captureException(new Error('Linq onboarding welcome could not be sent'))
      }
      if (!sent) {
        const line = await client.availableNumber.retrieve({ to: [phone], type: 'iMessage' }).catch(() => undefined)
        const number = phoneSchema.safeParse(line?.phone_number)
        if (number.success) openMessages = 'sms:' + number.data
      }
    }
    return c.json({ url: openMessages, command, sent })
  } catch {
    captureException(new Error('Channel onboarding could not start'))
    return c.text('Chat setup is unavailable', 503)
  }
}

export async function receiveOnboarding(
  c: Context, externalUserId: string, message: ChannelTarget & { text: string }, senderPhone?: string,
) {
  const channel = message.channel ?? 'telegram'
  const match = (channel === 'telegram' ? /^\/start\s+connect_(\S+)$/ : /^connect_(\S+)$/).exec(message.text.trim())
  if (!match) return

  const { DATABASE_URL, PADDLE_PRICE_ID, PADDLE_NOTIFICATION_WEBHOOK_SECRET } = process.env
  if (!DATABASE_URL || !PADDLE_PRICE_ID || !PADDLE_NOTIFICATION_WEBHOOK_SECRET ||
    !channelCredential(process.env, message)) return c.text('Chat setup is unavailable', 503)

  try {
    const code = z.uuidv4().safeParse(match[1])
    const phone = phoneSchema.safeParse(senderPhone)
    const linked = code.success && (channel === 'telegram' || phone.success) &&
      await claimChannelOnboarding(createDb(DATABASE_URL), channel, externalUserId, String(message.updateId), code.data,
        phone.success ? phoneProof(PADDLE_NOTIFICATION_WEBHOOK_SECRET, phone.data) : null)
    const reply = linked
      ? 'Your account is connected. What can I help you with?'
      : 'This setup code could not connect this chat. Open your account setup page and try again.'
    await sendChannelReply(process.env, message, reply, 'onboarding')
    return c.body(null, 204)
  } catch {
    captureException(new Error('Channel onboarding confirmation failed'), { tags: { channel } })
    return c.text('Chat setup is unavailable', 503)
  }
}
