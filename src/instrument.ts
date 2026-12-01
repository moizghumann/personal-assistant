import * as Sentry from '@sentry/node'
import { sentryOptions } from './sentry-options.js'

const { SENTRY_DSN, SENTRY_ENVIRONMENT, SENTRY_RELEASE, RAILWAY_GIT_COMMIT_SHA, RAILWAY_ENVIRONMENT_NAME, AGENT_WORKER_URL } = process.env
const environment = SENTRY_ENVIRONMENT ?? RAILWAY_ENVIRONMENT_NAME ?? 'development'

if (SENTRY_DSN) {
  Sentry.init({
    ...sentryOptions,
    dsn: SENTRY_DSN,
    environment,
    release: SENTRY_RELEASE ?? RAILWAY_GIT_COMMIT_SHA,
    tracePropagationTargets: AGENT_WORKER_URL ? [AGENT_WORKER_URL.replace(/\/$/, '') + '/'] : [],
  })
}
