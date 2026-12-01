import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { receiveLinqWebhook } from './linq.js'
import { receiveTelegramWebhook } from './telegram.js'

const app = new Hono()

app.get('/', (c) => {
  return c.text('Hello Railway!')
})

app.post('/telegram/webhook', receiveTelegramWebhook)
app.post('/linq/webhook', bodyLimit({ maxSize: 256 * 1024 }), receiveLinqWebhook)

export default app
