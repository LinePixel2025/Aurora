import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AuthStore } from './auth.js'
import { LINEWEB_PATH } from './lineweb-auth.js'
import { createCenterServer } from './server.js'

const origin = 'https://center.example'
const publicBaseUrl = origin + '/center'
const clientId = 'test-center'
const clientSecret = 'test-secret'
const password = 'test-password'
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

it('binds existing accounts through login and settings, with one-time browser-bound results', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aurora-lineweb-'))
  let issuer = ''
  let tokenRequests = 0
  let badUserInfo = false
  const codes = new Map<string, { nonce: string; challenge: string; subject: string }>()
  const provider = createServer(async (req, res) => {
    const response = (value: object) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.url === '/oidc/.well-known/openid-configuration') {
      response({
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks',
        userinfo_endpoint: issuer + '/userinfo',
        code_challenge_methods_supported: ['S256'],
        id_token_signing_alg_values_supported: ['RS256'],
      })
    } else if (req.url === '/oidc/jwks') {
      response({
        keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256' }],
      })
    } else if (req.url === '/oidc/userinfo') {
      response({ sub: badUserInfo ? 'different-subject' : req.headers.authorization?.slice(7) })
    } else if (req.url === '/oidc/token') {
      tokenRequests++
      let form = ''
      for await (const chunk of req) form += String(chunk)
      const fields = new URLSearchParams(form)
      const code = fields.get('code') ?? ''
      const data = codes.get(code)
      codes.delete(code)
      const challenge = createHash('sha256')
        .update(fields.get('code_verifier') ?? '')
        .digest('base64url')
      const credentials = Buffer.from(req.headers.authorization?.slice(6) ?? '', 'base64')
        .toString()
        .split(':')
        .map(decodeURIComponent)
      if (
        !data ||
        data.challenge !== challenge ||
        fields.get('redirect_uri') !== publicBaseUrl + LINEWEB_PATH + '/callback' ||
        credentials[0] !== clientId ||
        credentials[1] !== clientSecret
      ) {
        res.writeHead(400)
        res.end()
        return
      }
      const now = Math.floor(Date.now() / 1000)
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
      const header = encode({ alg: 'RS256', kid: 'test-key' })
      const payload = encode({
        iss: issuer,
        sub: data.subject,
        aud: clientId,
        iat: now,
        exp: now + 300,
        nonce: data.nonce,
      })
      const signature = sign('RSA-SHA256', Buffer.from(header + '.' + payload), privateKey)
      response({
        token_type: 'Bearer',
        access_token: data.subject,
        id_token: header + '.' + payload + '.' + signature.toString('base64url'),
      })
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve))
  const address = provider.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address')
  issuer = 'http://127.0.0.1:' + address.port + '/oidc'

  const auth = new AuthStore({ dataDir })
  const options = { dataDir, publicBaseUrl, lineWeb: { issuer, clientId, clientSecret } }
  let center = createCenterServer(options)
  try {
    await auth.init()
    const admin = await auth.createUser({ username: 'existing-admin', role: 'admin', password })
    const other = await auth.createUser({ username: 'existing-user', role: 'user', password })
    const quick = await auth.createUser({ username: 'quick-user', role: 'user', password })
    let base = 'http://127.0.0.1:' + (await center.listen(0, '127.0.0.1')).port
    const post = (path: string, body: object, token = '', cookie = '', source = origin) =>
      fetch(base + path, {
        method: 'POST',
        headers: {
          Origin: source,
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          Cookie: cookie,
        },
        body: JSON.stringify(body),
      })
    const login = async (username: string) =>
      (await (await post('/api/auth/login', { username, password })).json()).token as string
    const adminToken = await login(admin.username)
    const otherToken = await login(other.username)
    const bind = { kind: 'bind', password }
    const loginAction = { kind: 'login' }
    const start = LINEWEB_PATH + '/start'
    const complete = LINEWEB_PATH + '/complete'
    const quickBind = LINEWEB_PATH + '/bind'

    async function authorize(
      body: object,
      token = '',
      subject = 'lineweb-user',
      probeState = false,
    ) {
      const request = await post(start, body, token)
      expect(request.status).toBe(200)
      const setCookie = request.headers.get('set-cookie') ?? ''
      expect(setCookie).toMatch(/^__Host-aurora-lineweb-[a-f0-9]{12}=.+; Path=\/;/)
      expect(setCookie).toContain('HttpOnly; SameSite=Lax; Secure')
      const cookie = setCookie.split(';')[0] ?? ''
      const authorizeUrl = new URL((await request.json()).url)
      expect(authorizeUrl.pathname).toBe('/oidc/authorize')
      expect(authorizeUrl.searchParams.get('scope')).toBe('openid')
      expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256')
      const code = 'test-code-' + tokenRequests
      codes.set(code, {
        subject,
        nonce: authorizeUrl.searchParams.get('nonce') ?? '',
        challenge: authorizeUrl.searchParams.get('code_challenge') ?? '',
      })
      const state = authorizeUrl.searchParams.get('state')
      const callback = (useCookie: string, useState: string | null) =>
        fetch(base + LINEWEB_PATH + '/callback?code=' + code + '&state=' + useState, {
          redirect: 'manual',
          headers: { Cookie: useCookie },
        })

      if (probeState) {
        const count = tokenRequests
        expect((await callback('', state)).headers.get('set-cookie')).toBeNull()
        expect((await callback(cookie, 'wrong')).headers.get('set-cookie')).toBeNull()
        expect(tokenRequests).toBe(count)
      }
      const response = await callback(cookie, state)
      expect(response.status).toBe(303)
      expect((await callback(cookie, state)).headers.get('set-cookie')).toBeNull()
      return {
        location: response.headers.get('location'),
        cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '',
      }
    }

    expect((await post(start, bind, adminToken, '', 'https://foreign.example')).status).toBe(403)
    expect((await post(start, bind)).status).toBe(401)
    expect((await post(start, { ...bind, password: 'wrong' }, adminToken)).status).toBe(401)
    const unlinked = await authorize(loginAction, '', 'quick-lineweb-user', true)
    const unlinkedResponse = await post(complete, {}, '', unlinked.cookie)
    expect(unlinkedResponse.status).toBe(403)
    expect(unlinkedResponse.headers.get('set-cookie')).toBeNull()
    expect(await unlinkedResponse.json()).toMatchObject({ error: 'E_LINEWEB_UNBOUND' })
    expect((await post(quickBind, { username: quick.username, password })).status).toBe(403)
    expect(
      (
        await post(
          quickBind,
          { username: quick.username, password },
          '',
          unlinked.cookie,
          'https://foreign.example',
        )
      ).status,
    ).toBe(403)
    const wrongBind = await post(
      quickBind,
      { username: quick.username, password: 'wrong-password' },
      '',
      unlinked.cookie,
    )
    expect(wrongBind.status).toBe(401)
    expect(await wrongBind.json()).toMatchObject({ error: 'E_LINEWEB_BAD_CREDENTIALS' })
    expect(auth.listUsers()).toHaveLength(3)

    const bound = await post(quickBind, { username: quick.username, password }, '', unlinked.cookie)
    expect(bound.status).toBe(200)
    expect(bound.headers.get('set-cookie')).toContain('Max-Age=0')
    const quickSession = (await bound.json()) as {
      token: string
      user: { id: string; username: string; role: string }
    }
    expect(quickSession.user).toEqual({ id: quick.id, username: quick.username, role: 'user' })
    expect(
      (
        await fetch(base + '/api/me', {
          headers: { Authorization: 'Bearer ' + quickSession.token },
        })
      ).status,
    ).toBe(200)
    expect(
      (await post(quickBind, { username: quick.username, password }, '', unlinked.cookie)).status,
    ).toBe(403)
    await post('/api/auth/logout', {}, quickSession.token)
    expect(
      (
        await fetch(base + '/api/me', {
          headers: { Authorization: 'Bearer ' + quickSession.token },
        })
      ).status,
    ).toBe(401)

    const sameIdentity = await authorize(loginAction, '', 'quick-lineweb-user')
    expect(
      (await post(quickBind, { username: other.username, password }, '', sameIdentity.cookie))
        .status,
    ).toBe(409)
    const sameAccount = await authorize(loginAction, '', 'second-quick-lineweb-user')
    const accountConflict = await post(
      quickBind,
      { username: quick.username, password },
      '',
      sameAccount.cookie,
    )
    expect(accountConflict.status).toBe(409)
    expect(await accountConflict.json()).toMatchObject({ error: 'E_LINEWEB_CONFLICT' })

    const switched = await authorize(bind, adminToken)
    expect((await post(complete, {}, otherToken, switched.cookie)).status).toBe(403)
    const verified = await authorize(bind, adminToken)
    expect(verified.location).toBe(publicBaseUrl + '/#/account?lineweb=complete')
    expect((await post(complete, {}, adminToken, verified.cookie)).status).toBe(200)
    expect((await post(complete, {}, adminToken, verified.cookie)).status).toBe(403)

    const conflictingIdentity = await authorize(bind, adminToken, 'another-lineweb-user')
    expect((await post(complete, {}, adminToken, conflictingIdentity.cookie)).status).toBe(409)
    const conflictingAccount = await authorize(bind, otherToken)
    expect((await post(complete, {}, otherToken, conflictingAccount.cookie)).status).toBe(409)

    await center.close()
    center = createCenterServer(options)
    base = 'http://127.0.0.1:' + (await center.listen(0, '127.0.0.1')).port
    badUserInfo = true
    const rejected = await authorize(loginAction)
    expect((await post(complete, {}, '', rejected.cookie)).status).toBe(403)
    badUserInfo = false
    const linked = await authorize({ ...loginAction, deviceCode: 'ABCD-1234' })
    expect(linked.location).toBe(publicBaseUrl + '/#/device?lineweb=complete&code=ABCD-1234')
    const response = await post(complete, {}, '', linked.cookie)
    expect(response.status).toBe(200)
    const signedIn = await response.json()
    expect(signedIn.user).toEqual({ id: admin.id, username: admin.username, role: 'admin' })
    expect(
      (await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + signedIn.token } }))
        .status,
    ).toBe(200)
    await post('/api/auth/logout', {}, signedIn.token)
    expect(
      (await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + signedIn.token } }))
        .status,
    ).toBe(401)
  } finally {
    await center.close()
    await new Promise<void>((resolve) => provider.close(() => resolve()))
    await rm(dataDir, { recursive: true, force: true })
  }
}, 15_000)
