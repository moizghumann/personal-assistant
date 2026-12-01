import type { Context } from 'hono'
import { raw } from 'hono/html'
import { z } from 'zod'

export const siteStyles = `
  body { margin: 0; font: 1rem/1.55 system-ui, sans-serif; }
  main { max-inline-size: 38rem; margin-inline: auto; padding: clamp(1.25rem, 6vw, 4rem) 1.25rem; }
  h1, h2 { line-height: 1.2; }
  section { margin-block-start: 2rem; }
  .site-footer { margin-block-start: 2rem; }
  .site-footer nav { display: flex; flex-wrap: wrap; gap: 0 .8rem; }
  .site-footer a { display: inline-flex; align-items: center; min-block-size: 44px; }
`

const policyTitles = {
  terms: 'Terms of Service',
  privacy: 'Privacy Policy',
  refunds: 'Refund Policy',
}

export function policyContact() {
  const seller = process.env.POLICY_SELLER_NAME?.trim()
  const email = z.email().safeParse(process.env.POLICY_SUPPORT_EMAIL?.trim())
  if (seller && email.success) return { seller, support: `mailto:${email.data}` }
}

export function PolicyFooter({ current }: { current?: keyof typeof policyTitles }) {
  const contact = policyContact()
  if (!contact) return null
  return <footer class="site-footer">
    <nav aria-label="Policies and support">
      {Object.entries(policyTitles).map(([path, title]) =>
        <a href={'/' + path} aria-current={path === current ? 'page' : undefined}>{title}</a>)}
      <a href={contact.support}>Email support</a>
    </nav>
  </footer>
}

export function renderPolicy(c: Context, policy: keyof typeof policyTitles) {
  const contact = policyContact()
  if (!contact) return c.notFound()
  const { seller, support } = contact
  const title = policyTitles[policy]
  return c.html(<>{raw('<!doctype html>')}
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title} | Personal Assistant Pro</title>
        <style>{raw(siteStyles)}</style>
      </head>
      <body>
        <main>
          <a href="/">Personal Assistant Pro</a>
          <h1>{title}</h1>
          {policy === 'terms' && <>
            <p>{seller} provides Personal Assistant Pro, an AI assistant for research, questions, and file tasks over iMessage or Telegram.</p>
            <h2>Your account and use of the service</h2>
            <p>Keep your sign-in and messaging accounts secure. Send only content you have permission to share and use the service lawfully. AI responses can contain errors. Check important results before relying on them.</p>
            <h2>Subscription and cancellation</h2>
            <p>Pro costs $20 USD per month before any applicable tax shown at checkout. The subscription renews monthly until canceled. Paddle is the merchant of record and handles payments, receipts, billing support, and refunds.</p>
            <p>You can cancel through the link in your Paddle receipt or through <a href="https://paddle.net/">Paddle Buyer Support</a>. Cancellation stops future renewals and takes effect at the end of the current billing period. See the <a href="/refunds">Refund Policy</a> and <a href="https://www.paddle.com/legal/buyer-terms">Paddle Buyer Terms</a>.</p>
            <h2>Support</h2>
            <p><a href={support}>Email {seller}</a> for help with the assistant or your account. These terms preserve your mandatory consumer rights.</p>
          </>}
          {policy === 'privacy' && <>
            <p>This policy describes how {seller} handles personal data for Personal Assistant Pro.</p>
            <h2>What we use and why</h2>
            <ul>
              <li>Sign-in details, account identifiers and messaging identifiers are used to authenticate you, link your chosen channel, and route replies. If you choose iMessage, we use the phone number you enter to set up the link and store a keyed proof of the number for verification.</li>
              <li>Messages, files and conversation history are used to answer requests, carry context between messages, and return results.</li>
              <li>Subscription identifiers and status are used to determine access to Pro. Paddle handles payment information and sends subscription updates. See <a href="https://www.paddle.com/legal/privacy">Paddle’s Privacy Policy</a>.</li>
              <li>Request and error metadata helps us operate, secure, and troubleshoot the service.</li>
            </ul>
            <h2>Service providers</h2>
            <p>We use Clerk for authentication, Railway and Cloudflare to run the service, and Neon for database storage and model access. Telegram and Linq handle messages on their respective channels. Depending on the task, relevant content may be sent to an AI model provider, Firecrawl for web research, or Daytona for file and computer tasks. Sentry receives operational diagnostics. These providers may process data in other countries.</p>
            <h2>Retention and requests</h2>
            <p>We keep account and subscription records for service operation, billing, and any legal recordkeeping obligations. Conversation history may persist between chats to keep context. Messaging and payment providers retain information under their own policies.</p>
            <p><a href={support}>Email us about privacy</a> to request access, correction, or deletion of your data, or to ask about your choices. We may need to verify that the account is yours before acting on a request.</p>
          </>}
          {policy === 'refunds' && <>
            <p>Paddle is the merchant of record for Personal Assistant Pro. It processes refund requests under its <a href="https://www.paddle.com/legal/refund-policy">Refund Policy</a> and applicable consumer law.</p>
            <h2>Request a refund</h2>
            <p>Open the support link in your Paddle receipt or visit <a href="https://paddle.net/">Paddle Buyer Support</a>. Use the email you paid with and include the order number if you have it.</p>
            <h2>Stop future renewals</h2>
            <p>Cancel through your Paddle receipt or Buyer Support. Your subscription stays active until the end of the current billing period. To request money back for a payment already made, submit a refund request separately. Your statutory refund and withdrawal rights still apply.</p>
            <p><a href={support}>Email product support</a> if you need help with access or a problem with the assistant.</p>
          </>}
          <PolicyFooter current={policy} />
        </main>
      </body>
    </html>
  </>)
}
