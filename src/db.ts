import { neon } from '@neondatabase/serverless'
import { and, eq, lt, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { channelIdentifiers, channelOnboarding, paddleSubscriptions } from './schema.js'
import type { Channel } from './schema.js'

export function createDb(databaseUrl: string) {
  return drizzle(neon(databaseUrl), { schema: { channelIdentifiers } })
}

export async function findChannelClerkUser(db: ReturnType<typeof createDb>, platform: Channel, externalUserId: string) {
  const [link] = await db.select({ clerkUserId: channelIdentifiers.clerkUserId }).from(channelIdentifiers)
    .where(and(eq(channelIdentifiers.platform, platform), eq(channelIdentifiers.externalUserId, externalUserId))).limit(1)
  return link?.clerkUserId
}

export async function linkChannelClerkUser(db: ReturnType<typeof createDb>, platform: Channel, externalUserId: string, clerkUserId: string) {
  const [inserted] = await db.insert(channelIdentifiers).values({ platform, externalUserId, clerkUserId })
    .onConflictDoNothing({ target: [channelIdentifiers.platform, channelIdentifiers.externalUserId] })
    .returning({ clerkUserId: channelIdentifiers.clerkUserId })
  return Boolean(inserted) || await findChannelClerkUser(db, platform, externalUserId) === clerkUserId
}

export async function hasPaddlePro(db: ReturnType<typeof createDb>, clerkUserId: string) {
  const [subscription] = await db.select({ id: paddleSubscriptions.id }).from(paddleSubscriptions)
    .where(and(eq(paddleSubscriptions.clerkUserId, clerkUserId), eq(paddleSubscriptions.grantsPro, true))).limit(1)
  return Boolean(subscription)
}

export async function linkedChannels(db: ReturnType<typeof createDb>, clerkUserId: string) {
  const links = await db.selectDistinct({ platform: channelIdentifiers.platform }).from(channelIdentifiers)
    .where(eq(channelIdentifiers.clerkUserId, clerkUserId))
  return links.map(({ platform }) => platform)
}

export async function startChannelOnboarding(
  db: ReturnType<typeof createDb>, clerkUserId: string, platform: Channel, phoneProof: string | null,
) {
  const expiresAt = sql`now() + interval '15 minutes'`
  const [attempt] = await db.insert(channelOnboarding).values({ clerkUserId, platform, phoneProof, expiresAt })
    .onConflictDoUpdate({
      target: [channelOnboarding.clerkUserId, channelOnboarding.platform],
      set: {
        code: sql`case when ${channelOnboarding.expiresAt} <= now() then gen_random_uuid() else ${channelOnboarding.code} end`,
        expiresAt: sql`case when ${channelOnboarding.expiresAt} <= now() then ${expiresAt} else ${channelOnboarding.expiresAt} end`,
        phoneProof,
        claimedUpdateId: null,
      },
      setWhere: sql`${channelOnboarding.expiresAt} <= now() or
        (${channelOnboarding.phoneProof} is not distinct from ${phoneProof} and ${channelOnboarding.claimedUpdateId} is null)`,
    }).returning({ code: channelOnboarding.code })
  return attempt?.code
}

export async function claimChannelOnboarding(
  db: ReturnType<typeof createDb>, platform: Channel, externalUserId: string, updateId: string, code: string, phoneProof: string | null,
) {
  // Claim and link in one statement so simultaneous replies cannot reuse the code.
  const { rows } = await db.execute(sql`
    with claim as (
      update ${channelOnboarding} as attempt set claimed_update_id = ${updateId}
      where attempt.code = ${code} and attempt.platform = ${platform}
        and attempt.expires_at > now() and attempt.phone_proof is not distinct from ${phoneProof}
        and (attempt.claimed_update_id is null or attempt.claimed_update_id = ${updateId})
        and exists (select 1 from ${paddleSubscriptions}
          where clerk_user_id = attempt.clerk_user_id and grants_pro)
      returning clerk_user_id
    ), linked as (
      insert into ${channelIdentifiers} (platform, external_user_id, clerk_user_id)
      select ${platform}, ${externalUserId}, clerk_user_id from claim
      on conflict (platform, external_user_id) do update set clerk_user_id = excluded.clerk_user_id
      where channel_identifiers.clerk_user_id = excluded.clerk_user_id
      returning clerk_user_id
    )
    select 1 from linked`)
  return rows.length > 0
}

export async function findPaddleSubscriptionOwner(db: ReturnType<typeof createDb>, id: string) {
  const [subscription] = await db.select({ clerkUserId: paddleSubscriptions.clerkUserId }).from(paddleSubscriptions)
    .where(eq(paddleSubscriptions.id, id))
  return subscription?.clerkUserId
}

export async function savePaddleSubscription(db: ReturnType<typeof createDb>, subscription: typeof paddleSubscriptions.$inferInsert) {
  await db.insert(paddleSubscriptions).values(subscription).onConflictDoUpdate({
    target: paddleSubscriptions.id,
    set: { grantsPro: subscription.grantsPro, lastEventAt: subscription.lastEventAt },
    setWhere: and(
      eq(paddleSubscriptions.clerkUserId, subscription.clerkUserId),
      lt(paddleSubscriptions.lastEventAt, subscription.lastEventAt),
    ),
  })
}
