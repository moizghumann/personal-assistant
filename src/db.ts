import { neon } from '@neondatabase/serverless'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { channelIdentifiers } from './schema.js'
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
