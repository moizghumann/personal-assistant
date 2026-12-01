import { sql } from 'drizzle-orm'
import { boolean, check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'

export type Channel = 'telegram' | 'linq'

export const channelIdentifiers = pgTable('channel_identifiers', {
  id: uuid('id').defaultRandom().primaryKey(),
  platform: text('platform', { enum: ['telegram', 'linq'] }).notNull(),
  externalUserId: text('external_user_id').notNull(),
  clerkUserId: text('clerk_user_id').notNull(),
  linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('channel_identifiers_allowed_platform_check', sql`${table.platform} in ('telegram', 'linq')`),
  uniqueIndex('channel_identifiers_platform_external_user_idx').on(table.platform, table.externalUserId),
])

export const paddleSubscriptions = pgTable('paddle_subscriptions', {
  id: text('id').primaryKey(),
  clerkUserId: text('clerk_user_id').notNull(),
  grantsPro: boolean('grants_pro').notNull(),
  lastEventAt: timestamp('last_event_at', { withTimezone: true, mode: 'string' }).notNull(),
}, (table) => [
  index('paddle_subscriptions_active_user_idx').on(table.clerkUserId).where(sql`${table.grantsPro} = true`),
])

export const channelOnboarding = pgTable('channel_onboarding', {
  code: uuid('code').defaultRandom().primaryKey(),
  platform: text('platform', { enum: ['telegram', 'linq'] }).notNull(),
  clerkUserId: text('clerk_user_id').notNull(),
  phoneProof: text('phone_proof'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  claimedUpdateId: text('claimed_update_id'),
}, (table) => [
  uniqueIndex('channel_onboarding_user_platform_idx').on(table.clerkUserId, table.platform),
])
