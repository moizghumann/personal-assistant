import { neon } from '@neondatabase/serverless'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { channelIdentifiers } from './schema.js'

export function createDb(databaseUrl: string) {
  return drizzle(neon(databaseUrl), { schema: { channelIdentifiers } })
}

export async function findTelegramClerkUser(db: ReturnType<typeof createDb>, externalUserId: string) {
  const [link] = await db.select({ clerkUserId: channelIdentifiers.clerkUserId }).from(channelIdentifiers)
    .where(and(eq(channelIdentifiers.platform, 'telegram'), eq(channelIdentifiers.externalUserId, externalUserId))).limit(1)
  return link?.clerkUserId
}

export async function linkTelegramClerkUser(db: ReturnType<typeof createDb>, externalUserId: string, clerkUserId: string) {
  const [inserted] = await db.insert(channelIdentifiers).values({ platform: 'telegram', externalUserId, clerkUserId })
    .onConflictDoNothing({ target: [channelIdentifiers.platform, channelIdentifiers.externalUserId] })
    .returning({ clerkUserId: channelIdentifiers.clerkUserId })
  return Boolean(inserted) || await findTelegramClerkUser(db, externalUserId) === clerkUserId
}
