import assert from 'node:assert/strict'
import test from 'node:test'
import app from '../src/app.js'

test('Hono serves the root and leaves demo endpoints unregistered', async () => {
  const page = await app.request('/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Your personal assistant in your messages/)
  const pricing = await app.request('/pricing')
  assert.equal(pricing.status, 200)
  assert.match(await pricing.text(), /\$20 USD per month/)
  assert.equal((await app.request('/marco')).status, 404)
  assert.equal((await app.request('/test/ai')).status, 404)
})

test('Public policy links use the configured seller and support address', async (t) => {
  const original = process.env
  process.env = { ...original, POLICY_SELLER_NAME: 'Example & Co', POLICY_SUPPORT_EMAIL: 'support@example.com' }
  t.after(() => { process.env = original })

  const home = await (await app.request('/')).text()
  assert.match(home, /<h1>Example &amp; Co, your personal assistant<\/h1>/)
  for (const [path, title] of [['/terms', 'Terms of Service'], ['/privacy', 'Privacy Policy'], ['/refunds', 'Refund Policy']]) {
    assert.ok(home.includes(`href="${path}"`))
    const response = await app.request(path)
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.ok(html.includes(`<h1>${title}</h1>`))
    assert.ok(html.includes('mailto:support@example.com'))
  }
  assert.match(await (await app.request('/terms')).text(), /Example &amp; Co/)
  delete process.env.POLICY_SUPPORT_EMAIL
  assert.equal((await app.request('/terms')).status, 404)
  assert.doesNotMatch(await (await app.request('/')).text(), /Policies and support/)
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
