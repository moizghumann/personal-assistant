import type { ClientOptions } from '@sentry/core'

// Telegram puts its bot token in the URL path. Query and header filtering cannot remove it.
function scrubTelegramToken(value: string) {
  return value.replace(/\/bot\d+(?::|%3a)[a-z0-9_-]+/gi, '/bot[Filtered]')
}

export const sentryOptions = {
  sampleRate: 1,
  tracesSampler: ({ name, attributes, inheritOrSampleWith }) => {
    const route = attributes?.['http.route'] ?? attributes?.['url.path'] ?? name
    if (route === '/' || route === 'GET /' || route === '/health' || route === 'GET /health') return 0
    return inheritOrSampleWith(1)
  },
  maxBreadcrumbs: 0,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    genAI: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
  },
  beforeSend(event) {
    for (const exception of event.exception?.values ?? []) {
      if (exception.value) exception.value = scrubTelegramToken(exception.value)
    }
    return event
  },
  beforeSendLog(log) {
    log.message = scrubTelegramToken(log.message)
    if (log.attributes) {
      for (const [key, value] of Object.entries(log.attributes)) {
        if (typeof value === 'string') log.attributes[key] = scrubTelegramToken(value)
      }
    }
    return log
  },
  beforeSendSpan(span) {
    span.name = scrubTelegramToken(span.name)
    // Provider errors may echo input. The span still records failure status.
    delete span.attributes['sentry.status.message']
    delete span.attributes['error.message']
    for (const [key, value] of Object.entries(span.attributes)) {
      if (typeof value === 'string') span.attributes[key] = scrubTelegramToken(value)
    }
    return span
  },
} satisfies Partial<ClientOptions>
