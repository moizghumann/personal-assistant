import { z } from 'zod'

const subscriptionSchema = z.object({
  subscription_items: z.array(z.object({
    plan: z.object({ slug: z.string() }).nullish(),
    status: z.string(),
    period_end: z.number().nullish(),
  })),
})

const portalSchema = z.object({
  display_config: z.object({ user_profile_url: z.url() }),
})

export async function hasClerkPro(userId: string, secretKey: string | undefined) {
  if (!secretKey) throw new Error('Clerk billing is not configured')
  const response = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}/billing/subscription`, {
    headers: { Authorization: 'Bearer ' + secretKey },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  })
  if (response.status === 404) return false
  if (!response.ok) throw new Error('Clerk subscription lookup failed')

  const subscription = subscriptionSchema.parse(await response.json())
  const now = Date.now()
  return subscription.subscription_items.some(({ plan, status, period_end }) =>
    plan?.slug === 'pro' &&
    (status === 'active' || (status === 'canceled' && period_end != null && period_end > now)),
  )
}

export async function clerkBillingUrl(issuerUrl: string | undefined) {
  if (!issuerUrl) throw new Error('Clerk Account Portal is not configured')
  const response = await fetch(new URL('/v1/environment', issuerUrl), {
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new Error('Clerk Account Portal lookup failed')

  const { display_config } = portalSchema.parse(await response.json())
  const url = new URL(display_config.user_profile_url)
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid Clerk Account Portal URL')
  url.pathname = url.pathname.replace(/\/$/, '') + '/billing'
  url.search = ''
  url.hash = ''
  return url.href
}
