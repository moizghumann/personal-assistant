import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import app from '../src/app.js'
import { channelConversation, channelRunId, isChannelMessage } from '../src/channel-message.js'
import { sendLinqReply } from '../src/linq-api.js'

const signingKey = Buffer.alloc(32, 7)
const attachment = {
  type: 'media', id: 'file-123', filename: 'report.pdf', mime_type: 'application/pdf', size_bytes: 512,
  url: 'https://cdn.linqapp.com/attachments/report.pdf',
}
const event = {
  event_id: 'evt-123',
  event_type: 'message.received',
  webhook_version: '2026-02-03',
  data: {
    id: 'msg-123', direction: 'inbound', service: 'iMessage',
    chat: { id: 'chat-123', is_group: false },
    sender_handle: { id: 'handle-123', is_me: false },
    parts: [{ type: 'text', value: 'Summarize this' }, attachment],
  },
}

function deliverEvent(payload: object, tamper = false) {
  const body = JSON.stringify(payload)
  const timestamp = String(Math.floor(Date.now() / 1_000))
  const id = 'evt-123'
  const signature = createHmac('sha256', signingKey).update(id + '.' + timestamp + '.' + body).digest('base64')
  return app.request('/linq/webhook?version=2026-02-03', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': timestamp,
      'webhook-signature': 'v1,' + signature,
    },
    body: tamper ? body + ' ' : body,
  })
}

test('Linq onboarding verifies the signed sender phone and replies before agent handoff', async (t) => {
  const original = process.env
  process.env = {
    ...original, LINQ_API_V3_API_KEY: 'linq-test', LINQ_WEBHOOK_SECRET: 'whsec_' + signingKey.toString('base64'),
    DATABASE_URL: 'postgresql://user:password@db.test/db', PADDLE_PRICE_ID: 'pri_test',
    PADDLE_NOTIFICATION_WEBHOOK_SECRET: 'onboarding-proof-secret',
  }
  t.after(() => { process.env = original })
  const code = '32aad939-5165-4abf-9b77-ba1949b21954'
  const phone = '+14155550101'
  const proof = createHmac('sha256', 'onboarding-proof-secret').update('assistant:onboarding:' + phone).digest('hex')
  const calls = t.mock.method(globalThis, 'fetch', async (destination: string | URL, init: RequestInit) => {
    if (String(destination) === 'https://api.test/sql') {
      const { query, params } = JSON.parse(String(init.body))
      assert.match(query, /with claim as/)
      assert.deepEqual(params, ['msg-123', code, 'linq', proof, 'msg-123', 'linq', 'handle-123'])
      return Response.json({ rows: [['1']], fields: [{ name: '?column?', dataTypeID: 23 }] })
    }
    assert.equal(String(destination), 'https://api.linqapp.com/api/partner/v3/chats/chat-123/messages')
    const { message } = JSON.parse(String(init.body))
    assert.match(message.parts[0].value, /Your account is connected/)
    assert.equal(message.idempotency_key, 'assistant-msg-123-onboarding')
    return Response.json({ message: { id: 'first-reply' } })
  })
  const onboarding = { ...event, data: { ...event.data,
    sender_handle: { ...event.data.sender_handle, handle: phone },
    parts: [{ type: 'text', value: 'connect_' + code }],
  } }
  assert.equal((await deliverEvent(onboarding, true)).status, 401)
  assert.equal(calls.mock.callCount(), 0)
  assert.equal((await deliverEvent(onboarding)).status, 204)
  assert.equal(calls.mock.callCount(), 2)
})

test('Signed Linq iMessages use Clerk linking and the Pro gate before agent handoff', async (t) => {
  Object.assign(process.env, {
    LINQ_API_V3_API_KEY: 'linq-test',
    LINQ_WEBHOOK_SECRET: 'whsec_' + signingKey.toString('base64'),
    DATABASE_URL: 'postgresql://user:password@db.test/db',
    AGENT_WORKER_URL: 'https://worker.test',
    AGENT_WORKER_TOKEN: 'worker-secret',
    CLERK_SECRET_KEY: 'clerk-secret',
    CLERK_ISSUER_URL: 'https://clerk.test',
    CLERK_OAUTH_CLIENT_ID: 'client',
    CLERK_OAUTH_CLIENT_SECRET: 'secret',
  })

  let linked = false
  let slug = 'free_user'
  const calls = t.mock.method(globalThis, 'fetch', async (destination: string | URL | Request, init: RequestInit) => {
    const url = destination instanceof Request ? destination.url : String(destination)
    if (url === 'https://api.test/sql') {
      assert.deepEqual(JSON.parse(String(init.body)).params.slice(0, 2), ['linq', 'handle-123'])
      return Response.json({ rows: linked ? [['user_linked']] : [], fields: [{ name: 'clerk_user_id', dataTypeID: 25 }] })
    }
    if (url === 'https://clerk.test/.well-known/openid-configuration') return Response.json({
      issuer: 'https://clerk.test',
      device_authorization_endpoint: 'https://clerk.test/oauth/device',
      token_endpoint: 'https://clerk.test/oauth/token',
      jwks_uri: 'https://clerk.test/jwks',
      grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'],
    })
    if (url === 'https://clerk.test/oauth/device') return Response.json({
      device_code: 'private-code', user_code: 'ABCD-EFGH', verification_uri: 'https://accounts.clerk.test/device',
      expires_in: 600, interval: 5,
    })
    if (url === 'https://api.clerk.com/v1/users/user_linked/billing/subscription') {
      return Response.json({ subscription_items: [{ status: 'active', plan: { slug } }] })
    }
    if (url === 'https://clerk.test/v1/environment') {
      return Response.json({ display_config: { user_profile_url: 'https://accounts.clerk.test/user' } })
    }
    if (url === 'https://api.linqapp.com/api/partner/v3/chats/chat-123/messages') {
      const body = JSON.parse(String(init.body))
      assert.match(body.message.parts[0].value, /https:\/\/accounts\.clerk\.test\/user\/billing/)
      assert.equal(body.message.idempotency_key, 'assistant-msg-123-upgrade')
      return Response.json({ message: { id: 'outbound-123' } })
    }

    const body = JSON.parse(String(init.body))
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer worker-secret')
    if (url === 'https://worker.test/linq/link') {
      assert.equal(body.channel, 'linq')
      assert.equal(body.externalUserId, 'handle-123')
      assert.equal(body.userCode, 'ABCD-EFGH')
      assert.equal(body.deviceCode, 'private-code')
      assert.equal(body.text, undefined)
    } else {
      assert.equal(url, 'https://worker.test/linq')
      assert.ok(isChannelMessage(body))
      assert.equal(body.text, 'Summarize this')
      assert.equal(body.attachment?.fileId, 'file-123')
      assert.equal(channelRunId(body), 'linq-msg-123')
      assert.equal(channelConversation(body), 'clerk:user_linked:linq:chat-123:handle-123')
    }
    return new Response(null, { status: 202 })
  })

  assert.equal((await deliverEvent(event, true)).status, 401)
  for (const data of [
    { ...event.data, chat: { ...event.data.chat, is_group: true } },
    { ...event.data, chat: { ...event.data.chat, health_status: { status: 'OPTED_OUT' } } },
    { ...event.data, service: 'SMS' },
    { ...event.data, direction: 'outbound' },
    { ...event.data, reconciled_at: '2026-12-01T00:00:00Z' },
    { ...event.data, parts: [{ type: 'text', value: 'STOP' }] },
  ]) assert.equal((await deliverEvent({ ...event, data })).status, 204)
  assert.equal(calls.mock.callCount(), 0)

  const destinations = () => calls.mock.calls.map(({ arguments: [url] }) => String(url))
  assert.equal((await deliverEvent(event)).status, 204)
  assert.deepEqual(destinations(), [
    'https://api.test/sql', 'https://clerk.test/.well-known/openid-configuration',
    'https://clerk.test/oauth/device', 'https://worker.test/linq/link',
  ])

  linked = true
  calls.mock.resetCalls()
  assert.equal((await deliverEvent(event)).status, 204)
  assert.deepEqual(destinations(), [
    'https://api.test/sql', 'https://api.clerk.com/v1/users/user_linked/billing/subscription',
    'https://clerk.test/v1/environment', 'https://api.linqapp.com/api/partner/v3/chats/chat-123/messages',
  ])

  slug = 'pro'
  calls.mock.resetCalls()
  assert.equal((await deliverEvent(event)).status, 204)
  assert.deepEqual(destinations(), [
    'https://api.test/sql', 'https://api.clerk.com/v1/users/user_linked/billing/subscription', 'https://worker.test/linq',
  ])
})

test('Linq uploads the reply file and sends it with an idempotency key to the originating chat', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async (destination: string | URL, init: RequestInit) => {
    const url = String(destination)
    if (url === 'https://api.linqapp.com/api/partner/v3/attachments') {
      assert.equal(JSON.parse(String(init.body)).content_type, 'application/pdf')
      return Response.json({ attachment_id: 'uploaded-123', upload_url: 'https://uploads.example.test/file', required_headers: { 'Content-Type': 'application/pdf' } })
    }
    if (url === 'https://uploads.example.test/file') {
      assert.equal(init.method, 'PUT')
      assert.equal(new Headers(init.headers).has('Authorization'), false)
      return new Response(null, { status: 200 })
    }
    assert.equal(url, 'https://api.linqapp.com/api/partner/v3/chats/chat-123/messages')
    assert.deepEqual(JSON.parse(String(init.body)).message, {
      parts: [{ type: 'text', value: 'Here is your file' }, { type: 'media', attachment_id: 'uploaded-123' }],
      idempotency_key: 'assistant-msg-123-answer',
    })
    return Response.json({ message: { id: 'sent-123' } })
  })
  const id = await sendLinqReply('linq-test', {
    channel: 'linq', updateId: 'msg-123', chatId: 'chat-123', externalUserId: 'handle-123',
  }, 'Here is your file', 'answer', { name: 'report.pdf', bytes: new Uint8Array([1]).buffer })
  assert.equal(id, 'sent-123')
  assert.equal(calls.mock.callCount(), 3)
})
