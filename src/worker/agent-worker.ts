import { createHash, timingSafeEqual } from 'node:crypto'
import { getAgentByName } from 'agents'
import { deviceLinkSchema } from '../clerk-device.js'
import { isScopedTelegramReply, parsePrivateTelegramUpdate, telegramConversation } from '../telegram-api.js'
import type { ScopedTelegramReply } from '../telegram-api.js'

export { TelegramChat } from './telegram-chat.js'
export { TelegramReplyWorkflow } from './workflows/telegram-reply.js'
export { TelegramLinkWorkflow } from './workflows/telegram-link.js'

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
      return startTelegramReply(env, reply)
    }

    if ((pathname === '/telegram' || pathname === '/telegram/link') && request.method === 'POST') {
      if (!env.AGENT_WORKER_TOKEN || !matchesSecret(request.headers.get('Authorization'), 'Bearer ' + env.AGENT_WORKER_TOKEN)) {
        return new Response('Unauthorized', { status: 401 })
      }
      const message: unknown = await request.json().catch(() => null)
      if (pathname === '/telegram/link') {
        if (!env.DATABASE_URL || !env.CLERK_ISSUER_URL || !env.CLERK_OAUTH_CLIENT_ID || !env.CLERK_OAUTH_CLIENT_SECRET || !env.TELEGRAM_BOT_TOKEN) {
          return new Response('Telegram account linking unavailable', { status: 503 })
        }
        const link = deviceLinkSchema.safeParse(message)
        if (!link.success || link.data.expiresAt <= Date.now()) return new Response('Invalid Telegram link payload', { status: 400 })
        try {
          await env.TELEGRAM_LINK.create({ id: `telegram-link-${link.data.updateId}`, params: link.data })
          return new Response(null, { status: 202 })
        } catch (error) {
          if (error instanceof Error && error.message.includes('(instance.already_exists)')) {
            return new Response(null, { status: 204 })
          }
          console.error('Telegram link workflow could not be started')
          return new Response('Telegram account linking unavailable', { status: 503 })
        }
      }
      if (!isScopedTelegramReply(message)) return new Response('Invalid scoped Telegram reply payload', { status: 400 })
      return startTelegramReply(env, message)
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

async function startTelegramReply(env: Env, message: ScopedTelegramReply) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.NEON_AI_GATEWAY_BASE_URL || !env.NEON_AI_GATEWAY_TOKEN) {
    return new Response('Telegram agent is unavailable', { status: 503 })
  }
  try {
    const agent = await getAgentByName(env.TELEGRAM_CHAT, telegramConversation(message))
    const id = await agent.acceptUpdate(message)
    return new Response(null, { status: 202, headers: { 'X-Workflow-Id': id } })
  } catch {
    console.error('Telegram workflow could not be started')
    return new Response('Telegram workflow unavailable', { status: 503 })
  }
}
