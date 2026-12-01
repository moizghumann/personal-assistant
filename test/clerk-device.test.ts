import assert from 'node:assert/strict'
import test from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { discoverClerkDeviceEndpoints, pollClerkDeviceCode } from '../src/clerk-device.js'
import { createDb, linkChannelClerkUser } from '../src/db.js'
import { telegramConversation } from '../src/telegram-api.js'

test('Device polling accepts a signed Clerk identity bound to this client and challenge', async (t) => {
  const issuer = 'https://clerk.test'
  const env = { CLERK_OAUTH_CLIENT_ID: 'telegram-test', CLERK_OAUTH_CLIENT_SECRET: 'test-secret' }
  const link = {
    chatId: 42, messageId: 1, updateId: 1, nonce: crypto.randomUUID(),
    deviceCode: 'private-code', expiresAt: Date.now() + 60_000, interval: 5,
  }
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), kid: 'test-key' }
  let state = 'slow_down'
  let nonce = link.nonce
  let audience = env.CLERK_OAUTH_CLIENT_ID
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    switch (new URL(input).pathname) {
      case '/.well-known/openid-configuration':
        return Response.json({
          issuer, device_authorization_endpoint: issuer + '/device', token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/jwks', grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'],
        })
      case '/jwks':
        return Response.json({ keys: [jwk] })
      case '/token': {
        assert.equal(new Headers(init.headers).get('Authorization'), 'Basic ' + btoa('telegram-test:test-secret'))
        assert.equal(new URLSearchParams(String(init.body)).get('device_code'), link.deviceCode)
        if (state) return Response.json({ error: state }, { status: 400 })
        const token = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
          .setIssuer(issuer).setSubject('user_verified').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey)
        return Response.json({ id_token: token })
      }
      default: throw new Error('Unexpected endpoint')
    }
  })

  const metadata = await discoverClerkDeviceEndpoints(issuer)
  const poll = () => pollClerkDeviceCode(env, link, metadata)
  assert.deepEqual(await poll(), { status: 'slow-down' })
  state = 'access_denied'
  assert.deepEqual(await poll(), { status: 'denied' })
  state = ''
  assert.deepEqual(await poll(), { status: 'approved', clerkUserId: 'user_verified' })
  audience = 'other-client'
  await assert.rejects(poll, /aud/)
  audience = env.CLERK_OAUTH_CLIENT_ID
  nonce = crypto.randomUUID()
  await assert.rejects(poll, /identity verification/)
})

test('Clerk accounts, Telegram chats and legacy history use distinct agent instances', () => {
  const message = { chatId: 42, messageId: 1, updateId: 1, text: 'hello' }
  const alice = { ...message, clerkUserId: 'user_alice' }
  assert.notEqual(telegramConversation(alice), telegramConversation(message))
  assert.notEqual(telegramConversation(alice), telegramConversation({ ...alice, clerkUserId: 'user_bob' }))
  assert.notEqual(telegramConversation(alice), telegramConversation({ ...alice, chatId: 43 }))
  assert.notEqual(telegramConversation(alice), telegramConversation({ ...alice, threadId: 1 }))
})

test('Telegram linking is idempotent and an existing link cannot be reassigned', async (t) => {
  let owner: string | undefined
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { query, params } = JSON.parse(String(init.body))
    let rows: string[][] = []
    if (query.startsWith('insert')) {
      assert.match(query, /on conflict .* do nothing/)
      assert.deepEqual(params.slice(0, 2), ['telegram', '42'])
      if (!owner) {
        owner = params[2] as string
        rows = [[owner]]
      }
    } else if (owner) {
      assert.deepEqual(params.slice(0, 2), ['telegram', '42'])
      rows = [[owner]]
    }
    return Response.json({ rows, fields: [{ name: 'clerk_user_id', dataTypeID: 25 }] })
  })

  const db = createDb('postgresql://user:password@db.test/db')
  assert.equal(await linkChannelClerkUser(db, 'telegram', '42', 'user_alice'), true)
  assert.equal(await linkChannelClerkUser(db, 'telegram', '42', 'user_alice'), true)
  assert.equal(await linkChannelClerkUser(db, 'telegram', '42', 'user_bob'), false)
  assert.equal(owner, 'user_alice')
})
