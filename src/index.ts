import { serve } from '@hono/node-server'
import { logger } from '@sentry/node'
import app from './app.js'

serve({
  fetch: app.fetch,
  port: Number(process.env.PORT ?? 3000)
}, (info) => {
  console.log(`Server is running on http://localhost:${info.port}`)
  logger.info('Webhook server started', { port: info.port })
})

export default app
