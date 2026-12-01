import assert from 'node:assert/strict'
import test from 'node:test'
import { jsonSchema, tool } from 'ai'
import app from '../src/app.js'
import { generateTelegramAnswer } from '../src/ai.js'
import { isTelegramReply, parseTelegramUpdate, sendTelegramReply, sendTelegramTyping, TelegramRateLimitError } from '../src/telegram-api.js'
import { telegramWeb } from '../src/worker/telegram-web.js'

test('Telegram lookups receive the Pakistan date across UTC midnight', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-25T23:19:00Z') })
  assert.match(telegramWeb().instructions, /Current time in Pakistan: 26 November 2026 at 04:19/)
})

test('Telegram contains printed tool syntax in the initial reply and recovery', async (t) => {
  const source = 'https://example.com/events/lahore'
  const answer = 'Here is a verified listing.'
  const cases = [
    { name: 'a successful search', recovered: answer, results: [{ url: source }], callsTool: true },
    { name: 'printed syntax again', recovered: 'Trying again <function', results: [{ url: source }], callsTool: true },
    { name: 'no search results', recovered: answer, results: [], callsTool: true },
    { name: 'the model skips the required lookup', recovered: answer, results: [], callsTool: false },
  ]
  for (const example of cases) {
    await t.test(example.name, async (t) => {
      const plain = (content: string) => ({
        id: 'msg_1', type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: content, annotations: [] }],
      })
      const search = {
        id: 'fc_1', type: 'function_call', call_id: 'search-1',
        name: 'webSearch', arguments: '{"query":"Lahore comedy"}',
      }
      const replies = [
        plain('Let me try <function=findDataSource>{"query":"Lahore comedy"}</function>'),
        ...(example.callsTool ? [search] : []),
        plain(example.recovered),
      ]
      const fetchMock = t.mock.method(globalThis, 'fetch', async (destination: string | URL) => {
        assert.equal(String(destination), 'https://neon.test/openai/v1/responses')
        return Response.json({ id: 'resp_1', model: 'gpt-6-luna', output: [replies.shift()] })
      })
      const webSearch = tool({
        inputSchema: jsonSchema({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }),
        execute: () => example.results,
      })
      const reply = await generateTelegramAnswer({
        NEON_AI_GATEWAY_BASE_URL: 'https://neon.test',
        NEON_AI_GATEWAY_TOKEN: 'fake-token',
      }, 'Any upcoming comedy in Lahore?', { instructions: 'Use live sources.', links: new Set(), tools: { webSearch } })
      assert.equal(reply, example === cases[0] ? answer : 'I couldn’t verify that with a web search.')
      assert.equal(fetchMock.mock.callCount(), example.callsTool ? 3 : 2)
      assert.equal(JSON.parse(fetchMock.mock.calls[0].arguments[1].body).model, 'gpt-6-luna')
      assert.equal(JSON.parse(fetchMock.mock.calls[1].arguments[1].body).tool_choice, 'required')
      if (example.callsTool) assert.equal(JSON.parse(fetchMock.mock.calls[2].arguments[1].body).tool_choice, 'none')
    })
  }
})

test('Neon receives a desktop screenshot as an image tool result', async (t) => {
  let step = 0
  t.mock.method(globalThis, 'fetch', async (_destination: string | URL, options: RequestInit) => {
    const request = JSON.parse(String(options.body))
    if (step++ === 0) {
      assert.equal(request.parallel_tool_calls, false)
      return Response.json({ id: 'resp_1', model: 'gpt-6-luna', output: [{
        id: 'fc_1', type: 'function_call', call_id: 'screenshot-1', name: 'desktop', arguments: '{}',
      }] })
    }
    const result = request.input.find((item: { type: string }) => item.type === 'function_call_output')
    assert.deepEqual(result.output, [{ type: 'input_image', image_url: 'data:image/jpeg;base64,/9j/' }])
    return Response.json({ id: 'resp_2', model: 'gpt-6-luna', output: [{
      id: 'msg_1', type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'Screenshot received.', annotations: [] }],
    }] })
  })
  const desktop = tool({
    inputSchema: jsonSchema({ type: 'object', properties: {} }),
    execute: () => '/9j/',
    toModelOutput: ({ output }) => ({
      type: 'content',
      value: [{ type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: output } }],
    }),
  })
  assert.equal(await generateTelegramAnswer({
    NEON_AI_GATEWAY_BASE_URL: 'https://neon.test',
    NEON_AI_GATEWAY_TOKEN: 'fake-token',
  }, 'Take a screenshot', { instructions: '', links: new Set(), tools: { desktop } }), 'Screenshot received.')
  assert.equal(step, 2)
})

test('Hono links Telegram first and forwards only users with Pro access', async (t) => {
  Object.assign(process.env, {
    TELEGRAM_WEBHOOK_SECRET: 'test-secret',
    TELEGRAM_BOT_TOKEN: 'fake-bot-token',
    DATABASE_URL: 'postgresql://user:password@db.test/db',
    AGENT_WORKER_URL: 'https://worker.test',
    AGENT_WORKER_TOKEN: 'worker-token',
    CLERK_ISSUER_URL: 'https://clerk.test',
    CLERK_SECRET_KEY: 'billing-secret',
    CLERK_OAUTH_CLIENT_ID: 'client',
    CLERK_OAUTH_CLIENT_SECRET: 'secret',
  })
  let clerkUserId = 'user_linked'
  let billingStatus = 200
  let plan = { status: 'active', plan: { slug: 'pro' }, period_end: null as number | null }
  const subscriptionUrl = 'https://api.clerk.com/v1/users/user_linked/billing/subscription'
  const portalConfigUrl = 'https://clerk.test/v1/environment'
  const sendUrl = 'https://api.telegram.org/botfake-bot-token/sendMessage'
  const fetchMock = t.mock.method(globalThis, 'fetch', async (destination: string | URL, init: RequestInit) => {
    const url = String(destination)
    if (url === 'https://api.test/sql') {
      const query = JSON.parse(String(init.body))
      assert.deepEqual(query.params.slice(0, 2), ['telegram', '42'])
      return Response.json({ rows: clerkUserId ? [[clerkUserId]] : [], fields: [{ name: 'clerk_user_id', dataTypeID: 25 }] })
    }
    if (url === subscriptionUrl) {
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer billing-secret')
      return Response.json({ subscription_items: [plan] }, { status: billingStatus })
    }
    if (url === portalConfigUrl) {
      assert.equal(new Headers(init.headers).has('Authorization'), false)
      return Response.json({ display_config: { user_profile_url: 'https://accounts.clerk.test/user' } })
    }
    if (url === 'https://clerk.test/.well-known/openid-configuration') {
      return Response.json({
        issuer: 'https://clerk.test',
        device_authorization_endpoint: 'https://clerk.test/oauth/device',
        token_endpoint: 'https://clerk.test/oauth/token',
        jwks_uri: 'https://clerk.test/jwks',
        grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'],
      })
    }
    if (url === 'https://clerk.test/oauth/device') {
      return Response.json({
        device_code: 'private-code', user_code: 'ABCD-EFGH', verification_uri: 'https://accounts.clerk.test/device',
        expires_in: 600, interval: 5,
      })
    }
    if (url === sendUrl) {
      const body = JSON.parse(String(init.body))
      if (clerkUserId) {
        assert.match(body.text, /Upgrade to Pro/)
        assert.match(body.text, /https:\/\/accounts\.clerk\.test\/user\/billing$/)
      } else {
        assert.match(body.text, /Connect your account/)
        assert.match(body.text, /ABCD-EFGH/)
        assert.doesNotMatch(body.text, /private-code/)
      }
      return Response.json({ ok: true, result: { message_id: 8 } })
    }

    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer worker-token')
    const body = JSON.parse(String(init.body))
    if (url === 'https://worker.test/telegram/link') {
      assert.equal(body.deviceCode, 'private-code')
      assert.equal(body.chatId, 42)
      assert.equal(body.text, undefined)
    } else {
      assert.equal(url, 'https://worker.test/telegram')
      assert.equal(body.clerkUserId, 'user_linked')
      assert.equal(body.text, 'read this')
      assert.equal(body.attachment.fileId, 'file42')
    }
    return new Response(null, { status: 202 })
  })

  const post = (update: object, secret = 'test-secret') => app.request('/telegram/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify(update),
  })
  const message = {
    chat: { type: 'private', id: 42 }, from: { id: 42, is_bot: false }, message_id: 7,
    caption: 'read this', document: { file_id: 'file42', file_name: 'document.pdf' },
  }
  assert.equal((await post({ update_id: 1, message }, 'wrong-secret')).status, 401)
  assert.equal((await post({ update_id: 2, message: {} })).status, 400)
  assert.equal((await post({ update_id: 3 })).status, 204)
  assert.equal((await post({ update_id: 4, message: { ...message, chat: { type: 'group', id: 42 } } })).status, 204)
  assert.equal((await post({ update_id: 5, message: { ...message, from: { id: 43, is_bot: false } } })).status, 400)
  assert.equal(fetchMock.mock.callCount(), 0)

  assert.equal((await post({ update_id: 6, message })).status, 204)
  assert.deepEqual(fetchMock.mock.calls.map((call) => String(call.arguments[0])), [
    'https://api.test/sql', subscriptionUrl, 'https://worker.test/telegram',
  ])

  const destinations = () => fetchMock.mock.calls.map((call) => String(call.arguments[0]))
  plan = { status: 'canceled', plan: { slug: 'pro' }, period_end: Date.now() + 60_000 }
  fetchMock.mock.resetCalls()
  assert.equal((await post({ update_id: 8, message })).status, 204)
  assert.deepEqual(destinations(), ['https://api.test/sql', subscriptionUrl, 'https://worker.test/telegram'])

  for (const blocked of [
    { status: 'active', plan: { slug: 'free_user' }, period_end: null },
    { status: 'past_due', plan: { slug: 'pro' }, period_end: null },
    { status: 'canceled', plan: { slug: 'pro' }, period_end: Date.now() - 60_000 },
  ]) {
    plan = blocked
    fetchMock.mock.resetCalls()
    assert.equal((await post({ update_id: 9, message })).status, 204)
    assert.deepEqual(destinations(), ['https://api.test/sql', subscriptionUrl, portalConfigUrl, sendUrl])
  }

  billingStatus = 503
  fetchMock.mock.resetCalls()
  assert.equal((await post({ update_id: 10, message })).status, 503)
  assert.deepEqual(destinations(), ['https://api.test/sql', subscriptionUrl])

  clerkUserId = ''
  fetchMock.mock.resetCalls()
  assert.equal((await post({ update_id: 7, message })).status, 204)
  assert.deepEqual(fetchMock.mock.calls.map((call) => String(call.arguments[0])), [
    'https://api.test/sql', 'https://clerk.test/.well-known/openid-configuration', 'https://clerk.test/oauth/device',
    'https://worker.test/telegram/link', 'https://api.telegram.org/botfake-bot-token/sendMessage',
  ])
})

test('The agent sends the reply to the original chat and thread', async (t) => {
  let telegramStatus = 200
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok: telegramStatus === 200, result: { message_id: 8 } }, { status: telegramStatus }),
  )
  const message = { updateId: 1, chatId: -123, messageId: 7, threadId: 5, text: 'hello' }

  assert.equal(await sendTelegramReply('fake-token', message, 'Hello! How can I help?'), 8)
  const [destination, options] = fetchMock.mock.calls[0].arguments
  assert.equal(destination, 'https://api.telegram.org/botfake-token/sendMessage')
  assert.equal(options.redirect, 'manual')
  assert.deepEqual(JSON.parse(options.body), {
    chat_id: -123,
    text: 'Hello! How can I help?',
    message_thread_id: 5,
    reply_parameters: { message_id: 7, allow_sending_without_reply: true },
  })
  telegramStatus = 429
  await assert.rejects(sendTelegramReply('fake-token', message, 'Hello'), /HTTP 429/)
  telegramStatus = 302
  await assert.rejects(sendTelegramReply('fake-token', message, 'Hello'), /HTTP 302/)
})

test('Telegram replies distinguish a confirmed flood limit from an ambiguous failure', async (t) => {
  const message = { updateId: 1, chatId: 42, messageId: 7, text: 'hello' }
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok: false, error_code: 429, parameters: { retry_after: 3 } }, { status: 429 }),
  )
  await assert.rejects(sendTelegramReply('fake-token', message, 'Hello'),
    (error) => error instanceof TelegramRateLimitError && error.retryAfterSeconds === 3)

  fetchMock.mock.mockImplementation(async () => Response.json({ error: 'Gateway timeout' }, { status: 504 }))
  await assert.rejects(sendTelegramReply('fake-token', message, 'Hello'),
    (error) => error instanceof Error && !(error instanceof TelegramRateLimitError) && /HTTP 504/.test(error.message))
})

test('The Worker accepts captionless documents and follows explicit photo replies', () => {
  const document = { file_id: 'abc_123', file_name: 'lease.pdf', mime_type: 'application/pdf', file_size: 42 }
  const message = { chat: { id: 42 }, message_id: 10, document }
  const update = { update_id: 1, message }
  assert.equal(parseTelegramUpdate(update), null)
  const upload = parseTelegramUpdate(update, true)
  assert.ok(isTelegramReply(upload))
  assert.equal(upload.text, 'I uploaded a file.')
  assert.equal(upload.attachment?.name, 'lease.pdf')
  assert.equal(upload.attachment?.fileId, 'abc_123')
  const reply = parseTelegramUpdate({
    update_id: 2,
    message: {
      chat: message.chat,
      message_id: 11,
      text: 'Use this photo',
      reply_to_message: { photo: [{ file_id: 'small' }, { file_id: 'large' }] },
    },
  }, true)
  assert.ok(isTelegramReply(reply))
  assert.equal(reply.repliedAttachment?.fileId, 'large')
  assert.equal(isTelegramReply({ ...reply, attachment: { fileId: '../unsafe', name: 'test' } }), false)
})

test('Telegram document and photo captions arrive with the attached file in the same turn', () => {
  const cases = [
    [{ document: { file_id: 'new_lease', file_name: 'lease.pdf' } }, 'new_lease', 'Add two blank signature lines'],
    [{ photo: [{ file_id: 'small' }, { file_id: 'large' }] }, 'large', 'Describe this photo'],
  ] as const
  for (const [media, fileId, caption] of cases) {
    const reply = parseTelegramUpdate({
      update_id: 9,
      message: {
        chat: { id: 42 }, message_id: 10, caption, ...media,
        reply_to_message: { document: { file_id: 'old_lease', file_name: 'old.pdf' } },
      },
    }, true)
    assert.ok(isTelegramReply(reply))
    assert.equal(reply.text, caption)
    assert.equal(reply.attachment?.fileId, fileId)
    assert.equal(reply.repliedAttachment?.fileId, 'old_lease')
  }
})

test('A generated document uses Telegram multipart delivery in the original topic', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok: true, result: { message_id: 9 } }),
  )
  const message = { updateId: 1, chatId: -123, messageId: 7, threadId: 5, text: 'Edit the lease' }
  const bytes = new TextEncoder().encode('%PDF-fixture').buffer
  assert.equal(await sendTelegramReply('fake-token', message, 'Here is the edited copy.', { name: 'lease.pdf', bytes }), 9)
  const [destination, options] = fetchMock.mock.calls[0].arguments
  assert.equal(destination, 'https://api.telegram.org/botfake-token/sendDocument')
  const body = options.body as FormData
  assert.equal(body.get('chat_id'), '-123')
  assert.equal(body.get('message_thread_id'), '5')
  assert.deepEqual(JSON.parse(String(body.get('reply_parameters'))), { message_id: 7, allow_sending_without_reply: true })
  const file = body.get('document')
  assert.ok(file instanceof File)
  assert.equal(file.name, 'lease.pdf')
  assert.equal(await file.text(), '%PDF-fixture')
})

test('Typing targets the original chat and forum topic', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Mock network failure') })
  const message = { updateId: 1, chatId: -123, messageId: 7, threadId: 5, text: 'hello' }
  await sendTelegramTyping('fake-token', message)

  const [destination, options] = fetchMock.mock.calls[0].arguments
  assert.equal(destination, 'https://api.telegram.org/botfake-token/sendChatAction')
  assert.deepEqual(JSON.parse(options.body), { chat_id: -123, message_thread_id: 5, action: 'typing' })
  await sendTelegramTyping('fake-token', { ...message, directTopicId: 11 })
  assert.equal(fetchMock.mock.callCount(), 1)
})
