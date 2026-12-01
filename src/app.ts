import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { honoMiddleware } from '@sentry/node'
import { receiveLinqWebhook } from './linq.js'
import { receiveTelegramWebhook } from './telegram.js'

const app = new Hono()
if (process.env.SENTRY_DSN) app.use(honoMiddleware(app))

app.get('/', (c) => {
  return c.text('Hello Railway!')
})

app.post('/telegram/webhook', receiveTelegramWebhook)
app.post('/linq/webhook', bodyLimit({ maxSize: 256 * 1024 }), receiveLinqWebhook)

export default app
