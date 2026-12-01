import { createHash, timingSafeEqual } from 'node:crypto'
import { getAgentByName } from 'agents'
import { deviceLinkSchema } from '../clerk-device.js'
import { channelConversation, isChannelMessage } from '../channel-message.js'
import type { ChannelMessage } from '../channel-message.js'
import { channelCredential } from '../channel-delivery.js'
import { isScopedTelegramReply, parsePrivateTelegramUpdate } from '../telegram-api.js'

export { TelegramChat } from './telegram-chat.js'
export { LinqReplyWorkflow, TelegramReplyWorkflow } from './workflows/telegram-reply.js'
export { LinqLinkWorkflow, TelegramLinkWorkflow } from './workflows/telegram-link.js'

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (pathname === '/telegram/webhook' && request.method === 'POST') {
      if (String(env.TELEGRAM_DIRECT_WEBHOOK) !== 'true') return new Response('404 Not Found', { status: 404 })
      if (!env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response('Telegram webhook is unavailable', { status: 503 })
      }
      if (!matchesSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response('Unauthorized', { status: 401 })
      }
      const message = parsePrivateTelegramUpdate(await request.json().catch(() => null))
      if (typeof message === 'string') return new Response(message, { status: 400 })
      if (!message) return new Response(null, { status: 204 })
      const { telegramUserId: _telegramUserId, ...reply } = message
      return startReply(env, reply)
    }

    const route = /^\/(telegram|linq)(\/link)?$/.exec(pathname)
    if (route && request.method === 'POST') {
      const [, channel, linkPath] = route
      if (!env.AGENT_WORKER_TOKEN || !matchesSecret(request.headers.get('Authorization'), 'Bearer ' + env.AGENT_WORKER_TOKEN)) {
        return new Response('Unauthorized', { status: 401 })
      }
      const message: unknown = await request.json().catch(() => null)
      if (linkPath) {
        const link = deviceLinkSchema.safeParse(message)
        if (!link.success || (link.data.channel ?? 'telegram') !== channel || link.data.expiresAt <= Date.now()) {
          return new Response('Invalid channel link payload', { status: 400 })
        }
        if (!env.DATABASE_URL || !env.CLERK_ISSUER_URL || !env.CLERK_OAUTH_CLIENT_ID || !env.CLERK_OAUTH_CLIENT_SECRET ||
          !channelCredential(env, link.data)) return new Response('Account linking unavailable', { status: 503 })
        const binding = channel === 'linq' ? env.LINQ_LINK : env.TELEGRAM_LINK
        try {
          await binding.create({ id: `${channel}-link-${link.data.updateId}`, params: link.data })
          return new Response(null, { status: 202 })
        } catch (error) {
          if (error instanceof Error && error.message.includes('(instance.already_exists)')) {
            return new Response(null, { status: 204 })
          }
          console.error('Account link workflow could not be started', channel)
          return new Response('Account linking unavailable', { status: 503 })
        }
      }
      if (!isChannelMessage(message) || (message.channel ?? 'telegram') !== channel ||
        (channel === 'telegram' && !isScopedTelegramReply(message))) {
        return new Response('Invalid scoped channel reply payload', { status: 400 })
      }
      return startReply(env, message)
    }

    return new Response('404 Not Found', { status: 404 })
  },
} satisfies ExportedHandler<Env>

function matchesSecret(received: string | null, expected: string) {
  return received !== null && timingSafeEqual(
    createHash('sha256').update(received).digest(),
    createHash('sha256').update(expected).digest(),
  )
}

async function startReply(env: Env, message: ChannelMessage) {
  if (!channelCredential(env, message) || !env.NEON_AI_GATEWAY_BASE_URL || !env.NEON_AI_GATEWAY_TOKEN) {
    return new Response('Agent is unavailable', { status: 503 })
  }
  try {
    const agent = await getAgentByName(env.TELEGRAM_CHAT, channelConversation(message))
    const id = await agent.acceptUpdate(message)
    return new Response(null, { status: 202, headers: { 'X-Workflow-Id': id } })
  } catch {
    console.error('Reply workflow could not be started', message.channel ?? 'telegram')
    return new Response('Reply workflow unavailable', { status: 503 })
  }
}
