import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import app from '../src/app.js'

const secret = 'test-webhook-secret'
const user = 'user_linked'
const priceId = 'pri_pro'
const transactionId = 'txn_pro'
const checkoutOrigin = 'https://assistant.test'
const appOrigin = 'http://localhost:39575'
const clerkIssuer = 'https://clerk.test'
const setupCode = '32aad939-5165-4abf-9b77-ba1949b21954'

function configure(t: TestContext) {
  const vars = {
    APP_ORIGIN: appOrigin,
    DATABASE_URL: 'postgresql://test:test@api.test/test',
    CLERK_ISSUER_URL: clerkIssuer,
    TELEGRAM_BOT_USERNAME: 'assistant_test_bot',
    TELEGRAM_BOT_TOKEN: 'test-bot',
    TELEGRAM_WEBHOOK_SECRET: 'test-telegram-webhook',
    LINQ_ONBOARDING_NUMBER: '+12025550101',
    LINQ_ONBOARDING_SEND_FIRST: 'false',
    LINQ_API_V3_API_KEY: 'linq-test',
    PADDLE_CHECKOUT_ORIGIN: checkoutOrigin,
    PADDLE_API_KEY: 'test-api-key',
    PADDLE_PRICE_ID: priceId,
    PADDLE_ENV: 'sandbox',
    PADDLE_NOTIFICATION_WEBHOOK_SECRET: secret,
  }
  const previous = Object.entries(vars).map(([name, value]) => {
    const original = process.env[name]
    process.env[name] = value
    return [name, original] as const
  })
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
}

function ownershipProof(userId: string) {
  return createHmac('sha256', secret).update('assistant:checkout:' + userId).digest('hex')
}

test('Paddle checkout uses the verified Clerk session, fixed price and server-signed ownership', async (t) => {
  configure(t)
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const signedSession = (azp: string) => new SignJWT({ azp, sid: 'sess_123' })
    .setProtectedHeader({ alg: 'RS256', kid: 'checkout' })
    .setIssuer(clerkIssuer).setSubject(user).setIssuedAt().setNotBefore('0s').setExpirationTime('5m')
    .sign(privateKey)
  const jwk = await exportJWK(publicKey)
  const checkoutUrl = checkoutOrigin + '/billing/pay?_ptxn=' + transactionId
  let transactionRequests = 0
  let firstMessages = 0
  let subscribed = false
  let telegramLinked = false
  let welcomes = 0
  t.mock.method(globalThis, 'fetch', async (destination: string | URL, init: RequestInit) => {
    const url = new URL(destination)
    switch (url.origin + url.pathname) {
      case clerkIssuer + '/.well-known/jwks.json':
        return Response.json({ keys: [{ ...jwk, kid: 'checkout', alg: 'RS256', use: 'sig' }] })
      case 'https://api.test/sql': {
        const { query, params } = JSON.parse(String(init.body))
        if (query.includes('insert into "channel_onboarding"')) {
          assert.ok(params.includes(user))
          assert.ok(!params.includes('+14155550101'))
          return Response.json({ rows: [[setupCode]], fields: [{ name: 'code', dataTypeID: 2950 }] })
        }
        if (query.includes('with claim as')) {
          assert.deepEqual(params.slice(0, 4), ['10', setupCode, 'telegram', null])
          telegramLinked = true
          return Response.json({ rows: [['1']], fields: [{ name: '?column?', dataTypeID: 23 }] })
        }
        return Response.json(query.includes('channel_identifiers')
          ? { rows: telegramLinked ? [['telegram']] : [], fields: [{ name: 'platform', dataTypeID: 25 }] }
          : { rows: subscribed ? [[transactionId]] : [], fields: [{ name: 'id', dataTypeID: 25 }] })
      }
      case 'https://api.telegram.org/bottest-bot/sendMessage':
        welcomes++
        assert.match(JSON.parse(String(init.body)).text, /Your account is connected/)
        return Response.json({ ok: true, result: { message_id: 123 } })
      case 'https://api.linqapp.com/api/partner/v3/available_number':
        assert.match(url.search, /type=iMessage/)
        return Response.json({ phone_number: '+12025550102' })
      case 'https://api.linqapp.com/api/partner/v3/capability/check_imessage':
        assert.deepEqual(JSON.parse(String(init.body)), { address: '+14155550101' })
        return Response.json({ available: true })
      case 'https://api.linqapp.com/api/partner/v3/messages': {
        firstMessages++
        const body = JSON.parse(String(init.body))
        assert.deepEqual(body.to, ['+14155550101'])
        assert.equal(body.message.idempotency_key, 'assistant-onboarding-' + setupCode)
        assert.doesNotMatch(body.message.parts[0].value, /https?:|32aad939/)
        return Response.json({ service: 'iMessage' })
      }
      case 'https://sandbox-api.paddle.com/transactions': {
        transactionRequests += 1
        const transaction = JSON.parse(String(init.body))
        assert.deepEqual(transaction.items, [{ price_id: priceId, quantity: 1 }])
        assert.deepEqual(transaction.custom_data, { clerk_user_id: user, checkout_proof: ownershipProof(user) })
        assert.equal(transaction.checkout, undefined)
        return Response.json({ data: { id: transactionId, items: [], payments: [], checkout: { url: checkoutUrl } } })
      }
      default:
        throw new Error('Unexpected outbound fetch: ' + url.origin + url.pathname)
    }
  })
  const checkout = (token: string) => app.request('/billing/checkout', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ clerk_user_id: 'user_someone_else', price_id: 'pri_wrong' }),
  })
  assert.equal((await checkout(await signedSession('https://another.test'))).status, 401)
  assert.equal((await checkout(await signedSession(checkoutOrigin))).status, 401)
  assert.equal(transactionRequests, 0)
  const response = await checkout(await signedSession(appOrigin))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { checkoutUrl })
  assert.equal(transactionRequests, 1)

  assert.equal((await app.request('/billing/status')).status, 401)
  const status = await app.request('/billing/status', {
    headers: { Authorization: 'Bearer ' + await signedSession(appOrigin) },
  })
  assert.equal(status.status, 200)
  assert.equal(status.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await status.json(), { hasPro: false })
  const pendingSetup = await app.request('/billing/onboarding', {
    method: 'POST', headers: { Authorization: 'Bearer ' + await signedSession(appOrigin), 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'telegram' }),
  })
  assert.equal(pendingSetup.status, 403)
  subscribed = true
  const startTelegram = await app.request('/billing/onboarding', {
    method: 'POST', headers: { Authorization: 'Bearer ' + await signedSession(appOrigin), 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'telegram' }),
  })
  assert.deepEqual(await startTelegram.json(), { url: 'https://t.me/assistant_test_bot?start=connect_' + setupCode })
  const tapStart = (secret: string) => app.request('/telegram/webhook', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ update_id: 10, message: {
      message_id: 12, text: '/start connect_' + setupCode,
      chat: { id: 400, type: 'private' }, from: { id: 400, is_bot: false },
    } }),
  })
  assert.equal((await tapStart('wrong')).status, 401)
  assert.equal(welcomes, 0)
  assert.equal((await tapStart('test-telegram-webhook')).status, 204)
  assert.equal(welcomes, 1)
  const beginIMessage = async (phone: string) => app.request('/billing/onboarding', {
    method: 'POST', headers: { Authorization: 'Bearer ' + await signedSession(appOrigin), 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: 'linq', phone }),
  })
  assert.equal((await beginIMessage('4155550101')).status, 400)
  assert.deepEqual(await (await beginIMessage('+1 (415) 555-0101')).json(), {
    url: 'sms:+12025550102', command: 'connect_' + setupCode, sent: false,
  })
  assert.equal(firstMessages, 0)
  process.env.LINQ_ONBOARDING_SEND_FIRST = 'true'
  assert.deepEqual(await (await beginIMessage('+14155550101')).json(), {
    url: 'sms:+12025550101', command: 'connect_' + setupCode, sent: true,
  })
  assert.equal(firstMessages, 1)
  const active = await app.request('/billing/status', {
    headers: { Authorization: 'Bearer ' + await signedSession(appOrigin) },
  })
  assert.deepEqual(await active.json(), { hasPro: true, linkedChannels: ['telegram'] })
  assert.equal((await checkout(await signedSession(appOrigin))).status, 409)
  assert.equal(transactionRequests, 1)
})

test('Paddle webhook rejects tampering and uses guarded upserts to grant or revoke Pro', async (t) => {
  configure(t)
  const writes: unknown[][] = []
  t.mock.method(globalThis, 'fetch', async (destination: string | URL, init: RequestInit) => {
    assert.equal(String(destination), 'https://api.test/sql')
    const query = JSON.parse(String(init.body))
    if (query.query.startsWith('insert')) {
      assert.match(query.query, /on conflict .* do update .* where /i)
      assert.match(query.query, /"paddle_subscriptions"\."last_event_at" < \$\d+/)
      assert.match(query.query, /"paddle_subscriptions"\."clerk_user_id" = \$\d+/)
      writes.push(query.params.slice(0, 4))
    }
    return Response.json({ rows: [], fields: [] })
  })
  const event = (status: 'active' | 'canceled', occurredAt: string, proof: string) => JSON.stringify({
    event_type: status === 'active' ? 'subscription.created' : 'subscription.canceled',
    event_id: 'evt_' + status,
    occurred_at: occurredAt,
    data: {
      id: 'sub_pro', status, billing_cycle: { interval: 'month', frequency: 1 },
      items: [{ status: 'active', price: { id: priceId } }],
      custom_data: { clerk_user_id: user, checkout_proof: proof },
    },
  })
  const receive = (body: string, signedBody = body) => {
    const ts = Math.floor(Date.now() / 1000)
    const hash = createHmac('sha256', secret).update(ts + ':' + signedBody).digest('hex')
    return app.request('/paddle/webhook', { method: 'POST', body, headers: { 'Paddle-Signature': `ts=${ts};h1=${hash}` } })
  }

  const paidAt = '2026-11-20T12:00:00.123456Z'
  const canceledAt = '2026-11-21T12:00:00.745678Z'
  const active = event('active', paidAt, ownershipProof(user))
  assert.equal((await receive(active, active + ' ')).status, 400)
  assert.equal((await receive(event('active', paidAt, ownershipProof('user_other')))).status, 204)
  assert.deepEqual(writes, [])
  assert.equal((await receive(active)).status, 204)
  assert.equal((await receive(event('canceled', canceledAt, ownershipProof(user)))).status, 204)
  assert.deepEqual(writes, [
    ['sub_pro', user, 'true', paidAt],
    ['sub_pro', user, 'false', canceledAt],
  ])
})
