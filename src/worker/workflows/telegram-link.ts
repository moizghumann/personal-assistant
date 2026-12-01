import { WorkflowEntrypoint } from 'cloudflare:workers'
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers'
import { clerkLinkMessage, discoverClerkDeviceEndpoints, pollClerkDeviceCode } from '../../clerk-device.js'
import type { DeviceLink } from '../../clerk-device.js'
import { createDb, linkChannelClerkUser } from '../../db.js'
import { sendChannelReply } from '../../channel-delivery.js'

export class TelegramLinkWorkflow extends WorkflowEntrypoint<Env, DeviceLink> {
  async run(event: WorkflowEvent<DeviceLink>, step: WorkflowStep) {
    const link = event.payload
    if (link.channel === 'linq') {
      const sent = await step.do('send-account-link', { retries: { limit: 2, delay: '3 seconds' } }, async () => {
        if (Date.now() >= link.expiresAt) return false
        await sendChannelReply(this.env, link, clerkLinkMessage(link.verificationUrl, link.userCode), 'link')
        return true
      })
      if (!sent) return { status: 'expired' }
    }
    const metadata = await step.do('discover-clerk-endpoints', () => discoverClerkDeviceEndpoints(this.env.CLERK_ISSUER_URL))
    // Leave subrequests for discovery, token verification, the database write, and confirmation.
    let interval = Math.max(link.interval, Math.ceil((link.expiresAt - event.timestamp.getTime()) / 40_000))

    for (let attempt = 1; ; attempt++) {
      await step.sleep(`wait-for-clerk-${attempt}`, `${interval} seconds`)
      const result = await step.do(`poll-clerk-${attempt}`, {
        retries: { limit: 0, delay: '1 second' },
      }, async () => Date.now() >= link.expiresAt ? { status: 'expired' } as const : pollClerkDeviceCode(this.env, link, metadata))

      if (result.status === 'slow-down') interval += 5
      if (result.status === 'pending' || result.status === 'slow-down') continue
      if (result.status !== 'approved') return { status: result.status }

      const linked = await step.do('save-telegram-link', () =>
        linkChannelClerkUser(createDb(this.env.DATABASE_URL), link.channel ?? 'telegram',
          link.channel === 'linq' ? link.externalUserId : String(link.chatId), result.clerkUserId))
      await step.do('confirm-telegram-link', { retries: { limit: 0, delay: '1 second' } }, () =>
        sendChannelReply(this.env, link, linked
          ? 'Your account is connected. Send your message again to get started.'
          : 'This messaging account is already linked to a different account.', 'linked'))
      return { status: linked ? 'linked' : 'conflict' }
    }
  }
}

export class LinqLinkWorkflow extends TelegramLinkWorkflow {}
