# Personal Assistant

A personal assistant for Telegram and iMessage. Linq provides the iMessage channel.

Railway runs the Hono webhooks. Cloudflare runs account-link and reply Workflows, with a Durable Object for each conversation.

## How replies move through the Worker

1. [Hono](src/app.ts) verifies each provider’s webhook. The [shared handler](src/channel-webhook.ts) looks up the sender in Neon, starts Clerk linking for new users, and forwards messages from linked Pro users.
2. The [Worker](src/worker/agent-worker.ts) authenticates the handoff. The [conversation agent](src/worker/telegram-chat.ts) deduplicates updates and orders replies within each conversation. History is scoped to the channel and Clerk user.
3. The [reply workflow](src/worker/workflows/telegram-reply.ts) generates the answer through the AI SDK and Neon AI Gateway. The [delivery adapter](src/channel-delivery.ts) sends the answer through the provider that received the message.

The Worker also has [attachment tooling](src/worker/telegram-computer.ts) for working with files in a Daytona sandbox.

## Run locally

Use Node.js 22 or later.

```sh
npm ci
npm test
npm run dev
```

The Hono server starts at `http://localhost:3000`. Configure the provider credentials, `DATABASE_URL`, `AGENT_WORKER_URL`, `AGENT_WORKER_TOKEN`, and Clerk settings in the Railway service or local Hono environment.

For the Worker, put local secrets in `src/worker/.dev.vars` and run `npm run dev:worker`. See [the Wrangler configuration](src/worker/wrangler.jsonc) for bindings and secret names. Use separate secrets for development and deployment.

`npm run build` checks the Hono code. `npm run build:worker` generates binding types and checks the Worker. `npm test` covers routing and the mocked Hono webhook.

## Sentry

Set `SENTRY_DSN` from the `personal-assistant` Sentry project in Railway and `src/.env`. Set `SENTRY_DSN` from `personal-assistant-worker` as a Worker secret and in `src/worker/.dev.vars`. For local Worker traces, run `npm run dev:worker -- --env dev`.

Set `SENTRY_AGENT_DSN` in the Worker and in `src/worker/.dev.vars` to the DSN for `personal-assistant`. In Sentry, open **Explore → Agents → Conversations** and select `personal-assistant`. The Cloudflare Agents SDK assigns a persistent opaque ID to each chat, grouping model and tool spans across turns. Conversation content stays private. Upload the Worker source maps to both Sentry projects so agent and workflow errors can resolve to source.

Sentry samples all bot traces and errors. Health checks are excluded from tracing. Railway releases use the Git commit SHA when deployed from GitHub. Cloudflare releases use the Worker version ID by default. Upload source maps for the exact Worker bundle during release so its stack traces point to TypeScript.

Filter Sentry Logs by `channel` and `operation_id` to connect webhook, account linking, generation, and delivery events. The Worker traces individual AI SDK model and tool calls, with model and token usage where provided. Prompts, replies, and tool inputs and outputs are excluded.

In **Explore → Logs**, use these queries on the Hono and Worker projects:

| What to check | Query |
| --- | --- |
| Hono started | `"Webhook server started"` |
| Follow one bot update across both services | `operation_id:"telegram-123456"` |
| Find a message delivery retry | `severity:warn channel:linq stage:send-reply` |

Keep log messages stable and pass searchable metadata as attributes. Log milestones at `info`, recoverable conditions at `warn`, and failures at `error`. Use operation IDs and status codes for diagnosis. Keep message text, credentials, account-link codes, and raw provider errors out of logs.

## Connect an iMessage line

1. Apply the schema with `npm run db:push` against the intended Neon database. The new platform value is `linq`.
2. Set `LINQ_API_V3_API_KEY` on Railway and the Cloudflare Worker. Deploy the Worker with the Linq Workflow bindings, then deploy Hono.
3. Register a Linq `message.received` webhook at `https://<railway-domain>/linq/webhook?version=2026-02-03` and set its signing secret as `LINQ_WEBHOOK_SECRET` on Railway. Use a private iMessage to the Linq line to complete Clerk linking and test a reply.

The Linq route accepts direct inbound iMessages and processes one attachment per turn. Group messages, SMS/RCS, and outbound events are ignored.
