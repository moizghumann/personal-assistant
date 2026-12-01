import { WorkflowEntrypoint } from 'cloudflare:workers'
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers'
import { NonRetryableError } from 'cloudflare:workflows'
import { getAgentByName } from 'agents'
import { logger } from '@sentry/cloudflare'
import { neonRateLimit, telegramGenerationFailure } from '../../ai.js'
import { channelConversation, channelRunId, isChannelMessage } from '../../channel-message.js'
import type { ChannelMessage, ChannelWorkflowInput } from '../../channel-message.js'
import { sendChannelTyping } from '../../channel-delivery.js'

export class TelegramReplyWorkflow extends WorkflowEntrypoint<Env, ChannelWorkflowInput> {
  async run(event: WorkflowEvent<ChannelWorkflowInput>, step: WorkflowStep) {
    const message = event.payload
    if (!isChannelMessage(message)) throw new Error('Invalid channel reply payload')

    const previousId = message.previousWorkflowId
    if (previousId) {
      await step.do('wait-for-previous-reply', { timeout: '30 seconds', retries: { limit: 1_000, delay: '5 seconds' } }, async () => {
        const binding = message.channel === 'linq' ? this.env.LINQ_REPLY : this.env.TELEGRAM_REPLY
        const previous = await binding.get(previousId)
        const { status } = await previous.status()
        if (['complete', 'errored', 'terminated'].includes(status)) return

        using events = await previous.subscribe({ filter: ['workflow_completed', 'workflow_errored', 'workflow_terminated'] })
        for (;;) {
          const { done } = await events.next()
          if (['complete', 'errored', 'terminated'].includes((await previous.status()).status)) return
          if (done) throw new Error('Previous channel reply is still in progress')
        }
      })
    }

    const name = channelConversation(message)
    const metadata = { channel: message.channel ?? 'telegram', operation_id: channelRunId(message) }
    try {
      let reply: string
      try {
        reply = await step.do('generate-reply', { timeout: '3 minutes', retries: { limit: 2, delay: '2 seconds', backoff: 'exponential' } }, async () => {
          let typing = sendChannelTyping(this.env, message)
          const refresh = setInterval(() => { typing = sendChannelTyping(this.env, message) }, 4_000)
          try {
            const agent = await getAgentByName(this.env.TELEGRAM_CHAT, name)
            return await agent.replyToUpdate(message)
          } catch (error) {
            if (error instanceof Error && error.message === neonRateLimit) {
              logger.warn('Assistant generation rate limited', metadata)
              throw error
            }
            logger.error('Assistant generation failed', metadata)
            throw new NonRetryableError(error instanceof Error ? error.message : 'Assistant generation failed')
          } finally {
            clearInterval(refresh)
            await typing
          }
        })
      } catch (error) {
        await this.deliver(step, 'send-generation-failure', message, telegramGenerationFailure)
        throw error
      }

      const messageId = await this.deliver(step, 'send-reply', message, reply)
      return { sent: true, messageId }
    } finally {
      await step.do('release-conversation', async () => {
        const agent = await getAgentByName(this.env.TELEGRAM_CHAT, name)
        await agent.finishUpdate(event.instanceId)
      })
    }
  }

  private async deliver(step: WorkflowStep, name: string, message: ChannelMessage, text: string) {
    const metadata = { channel: message.channel ?? 'telegram', operation_id: channelRunId(message), stage: name }
    for (let attempt = 1; ; attempt++) {
      const stepName = attempt === 1 ? name : `${name}-${attempt}`
      const delivery = await step.do(stepName, { retries: { limit: 0, delay: '1 second' } }, async () => {
        try {
          const agent = await getAgentByName(this.env.TELEGRAM_CHAT, channelConversation(message))
          using result = await agent.deliverUpdate(message, text, name === 'send-reply')
          if ('messageId' in result) {
            logger.info('Channel delivery confirmed', { ...metadata, attempt })
            return { messageId: result.messageId }
          }
          logger.warn('Channel delivery rate limited', { ...metadata, attempt, retry_after_seconds: result.retryAfter })
          if (attempt === 3) throw new Error('Channel still rate limited after three attempts')
          return { retryAfter: result.retryAfter }
        } catch (error) {
          logger.error('Channel delivery failed', { ...metadata, attempt })
          throw error
        }
      })
      if ('messageId' in delivery) return delivery.messageId
      await step.sleep(`${stepName}-rate-limit`, `${delivery.retryAfter} seconds`)
    }
  }
}

export class LinqReplyWorkflow extends TelegramReplyWorkflow {}
