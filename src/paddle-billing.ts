import { createHmac, timingSafeEqual } from 'node:crypto'
import { captureException } from '@sentry/node'
import { Environment, EventName, Paddle } from '@paddle/paddle-node-sdk'
import type { Context } from 'hono'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { createDb, findPaddleSubscriptionOwner, hasPaddlePro, linkedChannels, savePaddleSubscription } from './db.js'
import { isClerkUserId } from './telegram-api.js'

function origin(value: string | undefined) {
  const url = value && URL.parse(value)
  if (!url || url.origin !== value || (url.protocol !== 'https:' && url.hostname !== 'localhost')) {
    throw new Error('Invalid billing origin')
  }
  return url.origin
}

export function paddleCheckoutPageUrl() {
  return new URL('/billing/pay', origin(process.env.PADDLE_CHECKOUT_ORIGIN)).href
}

const jwksByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

export async function billingUser(c: Context) {
  const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  if (!token) return
  const issuer = origin(process.env.CLERK_ISSUER_URL)
  const appOrigin = origin(process.env.APP_ORIGIN ?? process.env.PADDLE_CHECKOUT_ORIGIN)
  if (!jwksByIssuer.has(issuer)) {
    jwksByIssuer.set(issuer, createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer), { timeoutDuration: 4000 }))
  }
  try {
    const { payload } = await jwtVerify(token, jwksByIssuer.get(issuer)!, {
      issuer, algorithms: ['RS256'], requiredClaims: ['exp', 'nbf', 'iat', 'sub', 'sid', 'azp'],
    })
    if (payload.azp === appOrigin && typeof payload.sid === 'string' && isClerkUserId(payload.sub) &&
      (payload.sts === undefined || payload.sts === 'active')) return payload.sub
  } catch {
    return
  }
}

function paddleClient(apiKey: string) {
  return new Paddle(apiKey, {
    environment: process.env.PADDLE_ENV === 'production' ? Environment.production : Environment.sandbox,
  })
}

function checkoutProof(secret: string, userId: string) {
  return createHmac('sha256', secret).update('assistant:checkout:' + userId).digest('hex')
}

const checkoutIdentity = z.object({
  clerk_user_id: z.custom<string>(isClerkUserId),
  checkout_proof: z.string().regex(/^[0-9a-f]{64}$/),
})

function verifiedCheckoutOwner(customData: unknown, secret: string) {
  const parsed = checkoutIdentity.safeParse(customData)
  if (!parsed.success) return
  const { clerk_user_id, checkout_proof } = parsed.data
  if (timingSafeEqual(Buffer.from(checkoutProof(secret, clerk_user_id)), Buffer.from(checkout_proof))) {
    return clerk_user_id
  }
}

export async function createPaddleCheckout(c: Context) {
  const { DATABASE_URL, PADDLE_API_KEY, PADDLE_PRICE_ID, PADDLE_NOTIFICATION_WEBHOOK_SECRET } = process.env
  if (!DATABASE_URL || !PADDLE_API_KEY || !PADDLE_PRICE_ID || !PADDLE_NOTIFICATION_WEBHOOK_SECRET) {
    return c.text('Checkout unavailable', 503)
  }
  try {
    const clerkUserId = await billingUser(c)
    if (!clerkUserId) return c.text('Unauthorized', 401)
    if (await hasPaddlePro(createDb(DATABASE_URL), clerkUserId)) return c.text('You already have Pro access', 409)

    const checkoutPage = paddleCheckoutPageUrl()
    const transaction = await paddleClient(PADDLE_API_KEY).transactions.create({
      items: [{ priceId: PADDLE_PRICE_ID, quantity: 1 }],
      customData: {
        clerk_user_id: clerkUserId,
        checkout_proof: checkoutProof(PADDLE_NOTIFICATION_WEBHOOK_SECRET, clerkUserId),
      },
    })
    const url = transaction.checkout?.url && URL.parse(transaction.checkout.url)
    if (!url || url.origin + url.pathname !== checkoutPage || url.searchParams.get('_ptxn') !== transaction.id) {
      throw new Error('Paddle returned an invalid checkout URL')
    }
    c.header('Cache-Control', 'no-store')
    return c.json({ checkoutUrl: url.href })
  } catch {
    captureException(new Error('Paddle checkout creation failed'))
    return c.text('Checkout unavailable', 503)
  }
}

export async function getPaddleStatus(c: Context) {
  c.header('Cache-Control', 'no-store')
  const { DATABASE_URL, PADDLE_PRICE_ID } = process.env
  if (!DATABASE_URL || !PADDLE_PRICE_ID) return c.text('Billing unavailable', 503)
  try {
    const clerkUserId = await billingUser(c)
    if (!clerkUserId) return c.text('Unauthorized', 401)
    const db = createDb(DATABASE_URL)
    const hasPro = await hasPaddlePro(db, clerkUserId)
    return c.json(hasPro ? { hasPro, linkedChannels: await linkedChannels(db, clerkUserId) } : { hasPro })
  } catch {
    captureException(new Error('Paddle subscription lookup failed'))
    return c.text('Billing unavailable', 503)
  }
}

export function renderPaddlePayment(c: Context) {
  const { APP_ORIGIN, PADDLE_CLIENT_TOKEN, PADDLE_ENV } = process.env
  const live = PADDLE_ENV === 'production'
  if (!(live ? /^live_[a-z0-9]+$/i : /^test_[a-z0-9]+$/i).test(PADDLE_CLIENT_TOKEN ?? '')) {
    return c.text('Checkout unavailable', 503)
  }
  const returnToSetup = APP_ORIGIN ? new URL('/', origin(APP_ORIGIN)).href : '/'
  c.header('Cache-Control', 'no-store')
  return c.html(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Personal Assistant Pro</title></head>
<body>
<main><h1>Personal Assistant Pro</h1><p id="status" role="status">Open checkout from your Personal Assistant account.</p>
<a id="return-to-setup" href="${returnToSetup}">Back to setup</a></main>
<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>
<script>
const status = document.getElementById('status');
if (new URL(location.href).searchParams.has('_ptxn')) {
  status.textContent = 'Loading secure checkout…';
  if (!window.Paddle) status.textContent = 'Checkout could not load. Refresh this page to try again.';
  else {
    ${live ? '' : "Paddle.Environment.set('sandbox');"}
    Paddle.Initialize({ token: ${JSON.stringify(PADDLE_CLIENT_TOKEN)}, eventCallback(event) {
      if (event.name === 'checkout.completed') {
        status.textContent = 'Payment submitted. Continue to chat setup.';
        const returnLink = document.getElementById('return-to-setup');
        const returnUrl = new URL(returnLink.href);
        returnUrl.searchParams.set('checkout', 'submitted');
        returnLink.href = returnUrl.href;
        location.replace(returnUrl.href);
      }
      if (event.name === 'checkout.closed' && status.textContent === 'Loading secure checkout…') {
        status.textContent = 'Checkout closed. Refresh this page to reopen it.';
      }
    }});
  }
}
</script></body></html>`)
}

export async function receivePaddleWebhook(c: Context) {
  const { DATABASE_URL, PADDLE_API_KEY, PADDLE_PRICE_ID, PADDLE_NOTIFICATION_WEBHOOK_SECRET } = process.env
  if (!DATABASE_URL || !PADDLE_PRICE_ID || !PADDLE_NOTIFICATION_WEBHOOK_SECRET) {
    return c.text('Billing webhook unavailable', 503)
  }
  const signature = c.req.header('Paddle-Signature')
  if (!signature) return c.text('Unauthorized', 401)
  const body = await c.req.text()
  let event: Awaited<ReturnType<Paddle['webhooks']['unmarshal']>>
  try {
    event = await paddleClient(PADDLE_API_KEY ?? '').webhooks.unmarshal(body, PADDLE_NOTIFICATION_WEBHOOK_SECRET, signature)
  } catch {
    return c.text('Invalid Paddle webhook', 400)
  }
  if (event.eventType !== EventName.SubscriptionCreated && event.eventType !== EventName.SubscriptionUpdated &&
    event.eventType !== EventName.SubscriptionActivated && event.eventType !== EventName.SubscriptionPastDue &&
    event.eventType !== EventName.SubscriptionCanceled && event.eventType !== EventName.SubscriptionPaused &&
    event.eventType !== EventName.SubscriptionResumed && event.eventType !== EventName.SubscriptionTrialing) {
    return c.body(null, 204)
  }

  try {
    const subscription = event.data
    const db = createDb(DATABASE_URL)
    const clerkUserId = verifiedCheckoutOwner(subscription.customData, PADDLE_NOTIFICATION_WEBHOOK_SECRET) ??
      await findPaddleSubscriptionOwner(db, subscription.id)
    if (!clerkUserId) return c.body(null, 204)

    await savePaddleSubscription(db, {
      id: subscription.id,
      clerkUserId,
      grantsPro: (subscription.status === 'active' || subscription.status === 'past_due') &&
        subscription.items.some(({ price, status }) => price?.id === PADDLE_PRICE_ID && status === 'active'),
      lastEventAt: event.occurredAt,
    })
    return c.body(null, 204)
  } catch {
    captureException(new Error('Paddle subscription sync failed'), { tags: { eventType: event.eventType } })
    return c.text('Billing webhook unavailable', 503)
  }
}
