import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { honoMiddleware } from '@sentry/node'
import { renderLanding } from './landing.js'
import { receiveLinqWebhook } from './linq.js'
import { beginOnboarding } from './onboarding.js'
import { createPaddleCheckout, getPaddleStatus, receivePaddleWebhook, renderPaddlePayment } from './paddle-billing.js'
import { receiveTelegramWebhook } from './telegram.js'

const app = new Hono()
if (process.env.SENTRY_DSN) app.use(honoMiddleware(app))

app.get('/', renderLanding)

app.post('/telegram/webhook', receiveTelegramWebhook)
app.post('/linq/webhook', bodyLimit({ maxSize: 256 * 1024 }), receiveLinqWebhook)
app.post('/billing/checkout', createPaddleCheckout)
app.get('/billing/status', getPaddleStatus)
app.post('/billing/onboarding', bodyLimit({ maxSize: 1024 }), beginOnboarding)
app.get('/billing/pay', renderPaddlePayment)
app.post('/paddle/webhook', bodyLimit({ maxSize: 256 * 1024 }), receivePaddleWebhook)

export default app
