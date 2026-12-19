import { randomBytes } from 'node:crypto'
import * as oidc from 'openid-client'
import { hashToken, type AuthStore, type UserRecord } from './auth.js'
import type { CenterPublicUrl } from './public-url.js'
import { JsonStore } from './store.js'

export const LINEWEB_PATH = '/api/auth/lineweb'
const TRANSACTION_SECONDS = 300
const RESULT_SECONDS = 300
const MAX_TRANSACTIONS = 1024

export interface LineWebOptions {
  issuer: string
  clientId: string
  clientSecret: string
}

interface Identity {
  issuer: string
  subject: string
}

interface Link extends Identity {
  userId: string
}

export type LineWebAction =
  | { kind: 'login'; deviceCode?: string }
  | {
      kind: 'bind'
      userId: string
      sessionHash: string
      passwordHash: string
      passwordSalt: string
    }

interface Pending {
  expiresAt: number
  action: LineWebAction
  config: oidc.Configuration
  state: string
  nonce: string
  verifier: string
}

interface Result {
  expiresAt: number
  action: LineWebAction
  identity?: Identity
}

type BindOutcome = 'linked' | 'conflict' | 'expired'

function loopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

function validateUrl(url: URL): void {
  if (
    (url.protocol !== 'https:' && !loopbackHttp(url)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('LineWeb SSO 地址须使用 HTTPS 或本机 HTTP，且不含凭据、查询参数或片段')
  }
}

export async function createLineWebAuth(
  settings: LineWebOptions,
  publicUrl: CenterPublicUrl,
  dataDir: string,
  auth: AuthStore,
) {
  if (publicUrl.baseUrl === undefined) {
    throw new Error('启用 LineWeb SSO 须设置 AURORA_CENTER_PUBLIC_BASE_URL')
  }
  if (!settings.clientId || !settings.clientSecret) {
    throw new Error('启用 LineWeb SSO 须配置机密客户端 ID 与密钥')
  }
  if (globalThis.crypto === undefined) {
    throw new Error('启用 LineWeb SSO 须使用 Node.js 20 或更新版本')
  }
  const callback = new URL(publicUrl.url(LINEWEB_PATH + '/callback'))
  const issuer = new URL(settings.issuer)
  validateUrl(callback)
  validateUrl(issuer)
  if (!issuer.pathname.endsWith('/oidc') || issuer.href !== settings.issuer) {
    throw new Error('LineWeb 签发方须精确匹配发现文档的 issuer，路径以 /oidc 结尾')
  }

  const store = new JsonStore<Link[]>(dataDir + '/lineweb-links.json', () => [])
  let links = await store.load()
  let writes = Promise.resolve()
  const entries = new Map<string, Pending | Result>()
  let discovery: Promise<oidc.Configuration> | undefined
  const secure = callback.protocol === 'https:'
  const cookieSuffix = hashToken(callback.pathname).slice(0, 12)
  const cookieName = (secure ? '__Host-' : '') + 'aurora-lineweb-' + cookieSuffix
  const cookiePath = secure ? '/' : new URL(publicUrl.url(LINEWEB_PATH)).pathname

  function configuration(): Promise<oidc.Configuration> {
    const execute = [oidc.enableNonRepudiationChecks]
    if (loopbackHttp(issuer)) execute.push(oidc.allowInsecureRequests)
    discovery ??= oidc
      .discovery(
        issuer,
        settings.clientId,
        { id_token_signed_response_alg: 'RS256' },
        oidc.ClientSecretBasic(settings.clientSecret),
        { execute },
      )
      .catch((error: unknown) => {
        discovery = undefined
        throw error
      })
    return discovery
  }

  function setEntry(key: string, entry: Pending | Result): void {
    for (const [id, value] of entries) {
      if (value.expiresAt <= Date.now()) entries.delete(id)
    }
    if (!entries.has(key) && entries.size >= MAX_TRANSACTIONS) {
      const oldest = entries.keys().next()
      if (!oldest.done) entries.delete(oldest.value)
    }
    entries.set(key, entry)
  }

  function cookie(key = '', maxAge = 0): string {
    return [
      cookieName + '=' + key,
      'Path=' + cookiePath,
      'Max-Age=' + maxAge,
      'HttpOnly',
      'SameSite=Lax',
      ...(secure ? ['Secure'] : []),
    ].join('; ')
  }

  function browserKey(header = ''): string {
    for (const entry of header.split(';')) {
      const value = entry.trim().split('=')
      if (value[0] === cookieName && /^[A-Za-z0-9_-]{43}$/.test(value[1] ?? '')) {
        return value[1] ?? ''
      }
    }
    return ''
  }

  function liveResult(key: string): Result | undefined {
    const result = entries.get(key)
    if (result === undefined || 'state' in result) return undefined
    if (result.expiresAt <= Date.now()) {
      entries.delete(key)
      return undefined
    }
    return result
  }

  function enqueueBind(task: () => Promise<BindOutcome>): Promise<BindOutcome> {
    const write = writes.then(task)
    writes = write.then(
      () => undefined,
      () => undefined,
    )
    return write
  }

  async function linkVerifiedIdentity(identity: Identity, userId: string): Promise<BindOutcome> {
    if (auth.getUser(userId) === undefined) return 'expired'
    const active = links.filter((row) => auth.getUser(row.userId) !== undefined)
    const existing = active.find(
      (row) =>
        row.issuer === identity.issuer &&
        (row.subject === identity.subject || row.userId === userId),
    )
    if (existing !== undefined) {
      return existing.subject === identity.subject && existing.userId === userId
        ? 'linked'
        : 'conflict'
    }
    const next = [...active, { ...identity, userId }]
    await store.save(next)
    links = next
    return 'linked'
  }

  return {
    origin: callback.origin,
    cookie,
    browserKey,

    isLinked(userId: string): boolean {
      return links.some((link) => link.issuer === issuer.href && link.userId === userId)
    },

    userFor(identity: Identity): UserRecord | undefined {
      const link = links.find(
        (row) => row.issuer === identity.issuer && row.subject === identity.subject,
      )
      return link === undefined ? undefined : auth.getUser(link.userId)
    },

    bind(identity: Identity, action: Extract<LineWebAction, { kind: 'bind' }>, session: string) {
      return enqueueBind(async () => {
        const user = auth.verifyWebSession(session)
        if (
          user?.id !== action.userId ||
          user.passHash !== action.passwordHash ||
          user.passSalt !== action.passwordSalt
        )
          return 'expired'
        return linkVerifiedIdentity(identity, user.id)
      })
    },

    bindVerified(identity: Identity, userId: string) {
      return enqueueBind(() => linkVerifiedIdentity(identity, userId))
    },

    async start(previousKey: string, action: LineWebAction) {
      const config = await configuration()
      const key = randomBytes(32).toString('base64url')
      const verifier = oidc.randomPKCECodeVerifier()
      const state = oidc.randomState()
      const nonce = oidc.randomNonce()
      const url = oidc.buildAuthorizationUrl(config, {
        scope: 'openid',
        redirect_uri: callback.href,
        state,
        nonce,
        code_challenge_method: 'S256',
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        ...(action.kind === 'bind' ? { prompt: 'consent' } : {}),
      })
      entries.delete(previousKey)
      setEntry(key, {
        expiresAt: Date.now() + TRANSACTION_SECONDS * 1000,
        action,
        config,
        verifier,
        state,
        nonce,
      })
      return { url: url.href, cookie: cookie(key, TRANSACTION_SECONDS) }
    },

    async callback(key: string, query: URLSearchParams) {
      const pending = entries.get(key)
      if (
        pending === undefined ||
        !('state' in pending) ||
        pending.expiresAt <= Date.now() ||
        query.getAll('state').length !== 1 ||
        query.get('state') !== pending.state
      )
        return undefined
      entries.delete(key)
      const result: Result = {
        action: pending.action,
        expiresAt: 0,
      }
      try {
        const url = new URL(callback)
        url.search = query.toString()
        const tokens = await oidc.authorizationCodeGrant(pending.config, url, {
          pkceCodeVerifier: pending.verifier,
          expectedNonce: pending.nonce,
          expectedState: pending.state,
          idTokenExpected: true,
        })
        const claims = tokens.claims()
        if (!claims?.sub || claims.iss !== issuer.href) throw new Error('Invalid identity claims')
        await oidc.fetchUserInfo(pending.config, tokens.access_token, claims.sub)
        result.identity = { issuer: claims.iss, subject: claims.sub }
      } catch {
        // Never log the provider error, which can carry callback parameters or token response data.
      }
      const resultKey = randomBytes(32).toString('base64url')
      result.expiresAt = Date.now() + RESULT_SECONDS * 1000
      setEntry(resultKey, result)
      return { action: result.action, cookie: cookie(resultKey, RESULT_SECONDS) }
    },

    inspect(key: string): Result | undefined {
      return liveResult(key)
    },

    consume(key: string): Result | undefined {
      const result = liveResult(key)
      if (result === undefined) return undefined
      entries.delete(key)
      return result
    },
  }
}
