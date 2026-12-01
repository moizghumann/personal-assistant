import assert from 'node:assert/strict'
import test from 'node:test'
import app from '../src/app.js'

test('Hono serves the root and leaves demo endpoints unregistered', async () => {
  const page = await app.request('/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Your personal assistant in your messages/)
  assert.equal((await app.request('/marco')).status, 404)
  assert.equal((await app.request('/test/ai')).status, 404)
})

test('The landing page uses configured channel links and exposes only the Clerk publishable key', async (t) => {
  const original = process.env
  process.env = {
    ...original, CLERK_PUBLISHABLE_KEY: 'pk_test_example', CLERK_ISSUER_URL: 'https://clerk.example.com',
    CLERK_SECRET_KEY: 'server-only-key', TELEGRAM_BOT_USERNAME: '@example_bot', LINQ_ONBOARDING_NUMBER: '+15550100100',
    PADDLE_API_KEY: 'paddle-server-only-key', PADDLE_PRICE_ID: 'pri_test',
    PADDLE_NOTIFICATION_WEBHOOK_SECRET: 'paddle-server-only-secret', PADDLE_CLIENT_TOKEN: 'test_fake',
    PADDLE_CHECKOUT_ORIGIN: 'https://example.com',
  }
  t.after(() => { process.env = original })
  const html = await (await app.request('/')).text()
  assert.match(html, /https:\/\/t\.me\/example_bot/)
  assert.match(html, /sms:\+15550100100/)
  assert.match(html, /data-clerk-publishable-key="pk_test_example"/)
  assert.doesNotMatch(html, /server-only-key/)
  delete process.env.PADDLE_API_KEY
  const unavailable = await (await app.request('/')).text()
  assert.match(unavailable, /Subscriptions aren’t available yet/)
  assert.doesNotMatch(unavailable, /data-clerk-publishable-key/)
})
