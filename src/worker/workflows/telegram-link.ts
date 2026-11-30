import { WorkflowEntrypoint } from 'cloudflare:workers'
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers'
import { discoverClerkDeviceEndpoints, pollClerkDeviceCode } from '../../clerk-device.js'
import type { DeviceLink } from '../../clerk-device.js'
import { createDb, linkTelegramClerkUser } from '../../db.js'
import { sendTelegramReply } from '../../telegram-api.js'

export class TelegramLinkWorkflow extends WorkflowEntrypoint<Env, DeviceLink> {
  async run(event: WorkflowEvent<DeviceLink>, step: WorkflowStep) {
    const link = event.payload
    const metadata = await step.do('discover-clerk-endpoints', () => discoverClerkDeviceEndpoints(this.env.CLERK_ISSUER_URL))
    let interval = link.interval

    for (let attempt = 1; ; attempt++) {
      await step.sleep(`wait-for-clerk-${attempt}`, `${interval} seconds`)
      const result = await step.do(`poll-clerk-${attempt}`, {
        retries: { limit: 0, delay: '1 second' },
      }, async () => Date.now() >= link.expiresAt ? { status: 'expired' } as const : pollClerkDeviceCode(this.env, link, metadata))

      if (result.status === 'slow-down') interval += 5
      if (result.status === 'pending' || result.status === 'slow-down') continue
      if (result.status !== 'approved') return { status: result.status }

      const linked = await step.do('save-telegram-link', () =>
        linkTelegramClerkUser(createDb(this.env.DATABASE_URL), String(link.chatId), result.clerkUserId))
      await step.do('confirm-telegram-link', { retries: { limit: 0, delay: '1 second' } }, () =>
        sendTelegramReply(this.env.TELEGRAM_BOT_TOKEN, link, linked
          ? 'Your account is connected. Send your message again to get started.'
          : 'This Telegram account is already linked to a different account.'))
      return { status: linked ? 'linked' : 'conflict' }
    }
  }
}
