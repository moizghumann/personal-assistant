import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { linqTargetSchema } from './channel-message.js'
import { isClerkUserId } from './telegram-api.js'

type ClerkDeviceEnv = {
  CLERK_ISSUER_URL?: string
  CLERK_OAUTH_CLIENT_ID?: string
  CLERK_OAUTH_CLIENT_SECRET?: string
}

const grant = 'urn:ietf:params:oauth:grant-type:device_code'

const metadataSchema = z.object({
  issuer: z.url(),
  device_authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  jwks_uri: z.url(),
  grant_types_supported: z.array(z.string()),
})

const challengeSchema = z.object({
  device_code: z.string().min(1).max(512),
  user_code: z.string().regex(/^[A-Z0-9-]{4,32}$/),
  verification_uri: z.url(),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive(),
})

const deviceCodeSchema = z.object({
  deviceCode: challengeSchema.shape.device_code,
  nonce: z.uuid(),
  expiresAt: z.number().int().positive(),
  interval: challengeSchema.shape.interval,
})
export const deviceLinkSchema = z.union([
  deviceCodeSchema.extend({
    channel: z.literal('telegram').optional(),
    updateId: z.number().int().nonnegative(),
    chatId: z.number().int().positive(),
    messageId: z.number().int().positive(),
    threadId: z.number().int().positive().optional(),
  }),
  linqTargetSchema.extend({
    ...deviceCodeSchema.shape,
    userCode: challengeSchema.shape.user_code,
    verificationUrl: z.url({ protocol: /^https$/ }),
  }),
])

export type DeviceLink = z.infer<typeof deviceLinkSchema>

export function clerkLinkMessage(verificationUrl: string, userCode: string) {
  return 'Connect your account\n\nOpen ' + verificationUrl + ', enter code ' + userCode +
    ', and sign in with Google to approve. Use this code only to connect your own account.'
}

export async function discoverClerkDeviceEndpoints(CLERK_ISSUER_URL: string) {
  const issuer = new URL(CLERK_ISSUER_URL)
  if (issuer.protocol !== 'https:' || issuer.username || issuer.password || issuer.href !== issuer.origin + '/') {
    throw new Error('Invalid Clerk issuer URL')
  }
  const response = await fetch(new URL('/.well-known/openid-configuration', issuer), {
    redirect: 'manual',
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new Error('Clerk discovery failed')
  const metadata = metadataSchema.parse(await response.json())
  if (metadata.issuer !== issuer.origin || !metadata.grant_types_supported.includes(grant) ||
    [metadata.device_authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri].some((endpoint) => {
      const url = new URL(endpoint)
      return url.origin !== issuer.origin || Boolean(url.username || url.password)
    })) {
    throw new Error('Clerk device authorization metadata is invalid')
  }
  return metadata
}

function clerkDeviceClient(env: ClerkDeviceEnv) {
  const { CLERK_OAUTH_CLIENT_ID: clientId, CLERK_OAUTH_CLIENT_SECRET } = env
  if (!clientId || !CLERK_OAUTH_CLIENT_SECRET) throw new Error('Clerk device authorization is not configured')
  const authorization = 'Basic ' + btoa(clientId + ':' + CLERK_OAUTH_CLIENT_SECRET)
  const post = (url: string, fields: Record<string, string>) => fetch(url, {
    method: 'POST',
    headers: { Authorization: authorization },
    body: new URLSearchParams(fields),
    redirect: 'manual',
    signal: AbortSignal.timeout(8_000),
  })
  return { clientId, post }
}

export async function requestClerkDeviceCode(env: ClerkDeviceEnv) {
  const { clientId, post } = clerkDeviceClient(env)
  const metadata = await discoverClerkDeviceEndpoints(env.CLERK_ISSUER_URL ?? '')
  const nonce = crypto.randomUUID()
  const response = await post(metadata.device_authorization_endpoint, { client_id: clientId, scope: 'openid', nonce })
  if (!response.ok) throw new Error('Clerk device authorization request failed')
  const code = challengeSchema.parse(await response.json())
  if (new URL(code.verification_uri).protocol !== 'https:') throw new Error('Invalid Clerk verification URL')
  return {
    userCode: code.user_code,
    verificationUrl: code.verification_uri,
    deviceCode: code.device_code,
    nonce,
    expiresAt: Date.now() + code.expires_in * 1_000,
    interval: code.interval,
  }
}

export async function pollClerkDeviceCode(env: ClerkDeviceEnv, link: DeviceLink, metadata: z.infer<typeof metadataSchema>) {
  const { clientId, post } = clerkDeviceClient(env)
  const response = await post(metadata.token_endpoint, { grant_type: grant, device_code: link.deviceCode })
  const result = await response.json() as { error?: unknown; id_token?: unknown } | null
  if (!response.ok) {
    switch (result?.error) {
      case 'authorization_pending': return { status: 'pending' } as const
      case 'slow_down': return { status: 'slow-down' } as const
      case 'access_denied': return { status: 'denied' } as const
      case 'expired_token':
      case 'invalid_grant': return { status: 'expired' } as const
      default: throw new Error('Clerk device token request failed')
    }
  }
  if (typeof result?.id_token !== 'string') throw new Error('Clerk did not return an ID token')
  const { payload } = await jwtVerify(result.id_token, createRemoteJWKSet(new URL(metadata.jwks_uri), { timeoutDuration: 5_000 }), {
    issuer: metadata.issuer,
    audience: clientId,
    algorithms: ['RS256'],
    requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
  })
  if (payload.nonce !== link.nonce || !isClerkUserId(payload.sub) ||
    (payload.azp !== undefined && payload.azp !== clientId) ||
    (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)) {
    throw new Error('Clerk device identity verification failed')
  }
  return { status: 'approved', clerkUserId: payload.sub } as const
}
