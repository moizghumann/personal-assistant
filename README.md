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

## Paddle payments

Start in the [Paddle sandbox](https://sandbox-login.paddle.com/signup). Create a Pro SaaS product with one recurring **USD $20 monthly** price and no trial. Apply the schema to the sandbox Neon branch with `npm run db:push` using `DATABASE_URL_UNPOOLED`.

Set the following on the Hono service only.

| Variable | Value |
| --- | --- |
| `PADDLE_ENV` | `sandbox` for testing or `production` for live |
| `PADDLE_API_KEY` | Server key with transaction write access |
| `PADDLE_PRICE_ID` | Pro price ID from the corresponding catalog. Setting it switches the Hono Pro gate to Paddle. |
| `PADDLE_CLIENT_TOKEN` | Client-side Paddle.js token from the same environment |
| `PADDLE_CHECKOUT_ORIGIN` | Exact origin hosting the Paddle payment page, with no trailing slash |
| `APP_ORIGIN` | Optional landing page origin when it differs from the payment page origin, such as a localhost preview with a Paddle sandbox tunnel |
| `PADDLE_NOTIFICATION_WEBHOOK_SECRET` | Signing secret for this app's notification destination |

Set Paddle's default payment link to `<PADDLE_CHECKOUT_ORIGIN>/billing/pay`. Register `POST /paddle/webhook` for `subscription.created`, `subscription.updated`, `subscription.activated`, `subscription.past_due`, `subscription.canceled`, `subscription.paused`, `subscription.resumed`, and `subscription.trialing`. Use the destination's secret from the same Paddle environment.

The landing page can call `POST /billing/checkout` with the signed-in customer's Clerk session token in the Authorization header, then navigate to the returned `checkoutUrl`. Only a verified subscription event can grant access. Active subscribers keep access through scheduled cancellation and during Paddle's payment recovery for past-due renewals. The gate removes access when the subscription is canceled or paused. Configure both channels to reach the signed Hono webhooks and disable the direct Cloudflare Telegram webhook before accepting live payments.

Verify a sandbox checkout, subscription activation, and cancellation before configuring production. Use a separate Paddle catalog and notification destination for live payments, and have Paddle approve the product site and checkout domain first.

## Landing page and onboarding

Set `POLICY_SELLER_NAME` and `POLICY_SUPPORT_EMAIL` on the Hono service to publish the Terms of Service, Privacy Policy, and Refund Policy. Both values appear publicly. The homepage links to all three policies and the support email.

The Hono root page starts the setup flow. Users sign in with Clerk, subscribe to Pro, return to check their subscription, then open a chat and link it using the same Google account.

Set `CLERK_PUBLISHABLE_KEY` for the same instance as `CLERK_ISSUER_URL`. The landing page uses `APP_ORIGIN` when set and `PADDLE_CHECKOUT_ORIGIN` otherwise. Configure `TELEGRAM_BOT_USERNAME` for the Telegram Start link and `LINQ_ONBOARDING_NUMBER` in international format as the fallback iMessage line. The page shows the configured channels after the signed Paddle subscription webhook grants Pro.

Onboarding runs in Hono on Railway. Telegram and Linq webhooks must reach that service so it can consume setup codes and write the existing Clerk channel links in Neon. Telegram users tap Start. iMessage users enter their own phone number and send the setup code from that number. Hono stores a keyed proof of the number, and setup codes expire after 15 minutes. Apply the schema with `npm run db:push` using the target Neon branch's direct connection before deploying Hono.

On a paid dedicated Linq line that supports outbound-first messaging, set `LINQ_ONBOARDING_SEND_FIRST=true` on Railway to let the user request a welcome iMessage and reply with their setup code. Shared and sandbox lines use the default inbound-first flow. Both flows send a welcome reply when the channel is connected. Existing Cloudflare agent handoffs run after linking as usual.
