import { createHash, timingSafeEqual } from 'node:crypto'
import { getAgentByName } from 'agents'
import * as Sentry from '@sentry/cloudflare'
import { deviceLinkSchema } from '../clerk-device.js'
import { channelConversation, channelRunId, isChannelMessage } from '../channel-message.js'
import type { ChannelMessage } from '../channel-message.js'
import { channelCredential } from '../channel-delivery.js'
import { isScopedTelegramReply, parsePrivateTelegramUpdate } from '../telegram-api.js'
import { sentryOptions } from '../sentry-options.js'
import { TelegramChat as Chat } from './telegram-chat.js'
import { LinqReplyWorkflow as LinqReply, TelegramReplyWorkflow as TelegramReply } from './workflows/telegram-reply.js'
import { LinqLinkWorkflow as LinqLink, TelegramLinkWorkflow as TelegramLink } from './workflows/telegram-link.js'

const monitor = (env: Env & { SENTRY_DSN?: string }) => ({
  ...sentryOptions,
  dsn: env.SENTRY_DSN,
  environment: env.SENTRY_ENVIRONMENT,
  tracePropagationTargets: [],
  rpcTracePropagationBindings: ['TELEGRAM_CHAT'],
  integrations: [Sentry.vercelAIIntegration({ recordInputs: false, recordOutputs: false })],
})

export const TelegramChat = Sentry.instrumentAgentWithSentry(
  // The cached client keeps the isolate's first DSN, which can belong to the Worker project.
  (env) => ({ ...monitor(env), dsn: env.SENTRY_AGENT_DSN, cacheClient: false }),
  Chat,
)
export const TelegramReplyWorkflow = Sentry.instrumentWorkflowWithSentry(monitor, TelegramReply)
export const TelegramLinkWorkflow = Sentry.instrumentWorkflowWithSentry(monitor, TelegramLink)
export const LinqReplyWorkflow = Sentry.instrumentWorkflowWithSentry(monitor, LinqReply)
export const LinqLinkWorkflow = Sentry.instrumentWorkflowWithSentry(monitor, LinqLink)

export default Sentry.withSentry(monitor, {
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
          Sentry.logger.warn('Worker rejected internal handoff', { channel, stage: 'link_intake', status_code: 400 })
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
          Sentry.logger.error('Account link workflow could not be started', { channel, operation_id: channelRunId(link.data) })
          return new Response('Account linking unavailable', { status: 503 })
        }
      }
      if (!isChannelMessage(message) || (message.channel ?? 'telegram') !== channel ||
        (channel === 'telegram' && !isScopedTelegramReply(message))) {
        Sentry.logger.warn('Worker rejected internal handoff', { channel, stage: 'reply_intake', status_code: 400 })
        return new Response('Invalid scoped channel reply payload', { status: 400 })
      }
      return startReply(env, message)
    }

    return new Response('404 Not Found', { status: 404 })
  },
} satisfies ExportedHandler<Env>)

function matchesSecret(received: string | null, expected: string) {
  return received !== null && timingSafeEqual(
    createHash('sha256').update(received).digest(),
    createHash('sha256').update(expected).digest(),
  )
}

async function startReply(env: Env, message: ChannelMessage) {
  if (!channelCredential(env, message) || !env.NEON_AI_GATEWAY_BASE_URL || !env.NEON_AI_GATEWAY_TOKEN) {
    Sentry.logger.error('Assistant configuration missing', { channel: message.channel ?? 'telegram' })
    return new Response('Agent is unavailable', { status: 503 })
  }
  try {
    const agent = await getAgentByName(env.TELEGRAM_CHAT, channelConversation(message))
    const id = await agent.acceptUpdate(message)
    return new Response(null, { status: 202, headers: { 'X-Workflow-Id': id } })
  } catch {
    console.error('Reply workflow could not be started', message.channel ?? 'telegram')
    Sentry.logger.error('Reply workflow could not be started', { channel: message.channel ?? 'telegram', operation_id: channelRunId(message) })
    return new Response('Reply workflow unavailable', { status: 503 })
  }
}
