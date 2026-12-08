// ChatGPT (assinatura): login oficial "Sign in with ChatGPT" para apps locais — por APARELHO (os
// tokens nunca sincronizam; o refresh token gira a cada renovação). Fluxo da documentação
// (developers.openai.com/siwc/token-sharing-open-source, 2026-12-01):
//   - autorização no navegador do sistema, callback em http://127.0.0.1:<porta>/auth/callback
//     (nunca `localhost`), PKCE S256, `state` e `nonce` novos a cada tentativa;
//   - 1º login: `client_id=dynamic_agent_client` + `agent_name_hint` + `ext_agent_host_id` (estável
//     por aparelho, `urn:uuid:`); o callback devolve o `client_id` emitido, usado dali em diante;
//   - troca do código (form, sem segredo) e conferência do `id_token` (assinatura pelo JWKS do
//     emissor, `iss`, `aud` = cliente emitido, `exp`, `nonce`) e do escopo `chatgpt.tokens.use.direct`;
//   - renovação pelo refresh token perto do vencimento (serializada); erro terminal → entrar de novo;
//   - sair: revoga o refresh token e apaga os tokens, mantendo o cliente e o host id.
// Tudo cifrado com o safeStorage do sistema quando disponível (setting LOCAL `chatgptAuth`).
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import {
  CHATGPT_AGENT_NAME,
  CHATGPT_AUTHORIZE_PATH,
  CHATGPT_CALLBACK_PATH,
  CHATGPT_DIRECT_SCOPE,
  CHATGPT_DYNAMIC_CLIENT,
  CHATGPT_ISSUER,
  CHATGPT_RESOURCE,
  CHATGPT_SCOPES,
  CHATGPT_TOKEN_PATH,
  type ChatgptLoginStatus
} from '@shared/chatgpt'
import { getDb } from '../db'

export const CHATGPT_AUTH_SETTING = 'chatgptAuth'
export const CHATGPT_HOST_SETTING = 'chatgptHostId'
const LOGIN_TIMEOUT_MS = 5 * 60_000
/** Porta preferida do callback (a do exemplo da documentação); ocupada → uma livre. */
const PREFERRED_PORT = 1455
/** Renova quando faltar menos que isso para o access token vencer (ele dura 1 h). */
const REFRESH_MARGIN_MS = 2 * 60_000
const HTTP_TIMEOUT_MS = 20_000

interface AuthRecord {
  /** `client_id` emitido no 1º login (`oaiapp_…`) — preso à conta e ao workspace escolhidos. */
  clientId?: string
  email?: string
  /** `sub` do id_token: a identidade da conta. */
  subject?: string
  idToken?: string
  accessToken?: string
  refreshToken?: string
  expiresAt?: number
  scopes?: string[]
  savedAt?: number
  /** A renovação falhou de vez: precisa entrar de novo. */
  expired?: boolean
}

// ---------------- plataforma (Electron liga) ----------------

interface Crypto {
  encrypt: (plain: string) => string | null
  decrypt: (stored: string) => string | null
}
let crypto: Crypto = { encrypt: () => null, decrypt: () => null }
let openUrl: (url: string) => void | Promise<void> = () => {}
let onAuthChange: () => void = () => {}

export function configureChatgptAuth(o: {
  crypto?: Crypto
  openUrl?: (url: string) => void | Promise<void>
  onChange?: () => void
}): void {
  if (o.crypto) crypto = o.crypto
  if (o.openUrl) openUrl = o.openUrl
  if (o.onChange) onAuthChange = o.onChange
}

/** Emissor (só os testes trocam, pelo ambiente — servidor falso em 127.0.0.1). */
const issuer = (): string => process.env.CLEARCHAT_CHATGPT_ISSUER?.trim() || CHATGPT_ISSUER

// ---------------- armazenamento (cifrado, local) ----------------

function readSetting<T>(key: string): T | null {
  const r = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    { value: string | null } | undefined
  try {
    return r?.value ? (JSON.parse(r.value) as T) : null
  } catch {
    return null
  }
}

function writeSetting(key: string, value: unknown): void {
  getDb()
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run(key, JSON.stringify(value))
}

function readAll(): Record<string, string> {
  const v = readSetting<Record<string, string>>(CHATGPT_AUTH_SETTING)
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

function readRecord(providerId: string): AuthRecord {
  const raw = readAll()[providerId]
  if (!raw) return {}
  // "enc:<base64>" = cifrado pelo sistema; "plain:<json>" = sem cofre disponível
  const json = raw.startsWith('enc:')
    ? crypto.decrypt(raw.slice(4))
    : raw.startsWith('plain:')
      ? raw.slice(6)
      : null
  try {
    return json ? (JSON.parse(json) as AuthRecord) : {}
  } catch {
    return {}
  }
}

function writeRecord(providerId: string, rec: AuthRecord | null): void {
  const all = readAll()
  if (!rec || !Object.keys(rec).length) delete all[providerId]
  else {
    const json = JSON.stringify(rec)
    const enc = crypto.encrypt(json)
    all[providerId] = enc ? `enc:${enc}` : `plain:${json}`
  }
  writeSetting(CHATGPT_AUTH_SETTING, all)
  onAuthChange()
}

/** Host id estável deste aparelho (`urn:uuid:` — criado uma vez, antes do 1º login). */
export function chatgptHostId(): string {
  const cur = readSetting<string>(CHATGPT_HOST_SETTING)
  if (typeof cur === 'string' && cur.startsWith('urn:uuid:')) return cur
  const id = `urn:uuid:${randomUUID()}`
  writeSetting(CHATGPT_HOST_SETTING, id)
  return id
}

export function chatgptStatus(providerId: string): ChatgptLoginStatus {
  const r = readRecord(providerId)
  return {
    loggedIn: !!r.accessToken && !r.expired,
    ...(r.email ? { email: r.email } : {}),
    ...(r.expired ? { expired: true } : {})
  }
}

/** Provedor apagado: esquece o login deste aparelho (sem revogar — use `chatgptLogout` antes). */
export function forgetChatgpt(providerId: string): void {
  if (readAll()[providerId]) writeRecord(providerId, null)
}

// ---------------- HTTP ----------------

async function postForm(url: string, form: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  })
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  id_token?: string
  token_type?: string
  expires_in?: number
  scope?: string
  error?: string
  error_description?: string
}

async function tokenJson(res: Response): Promise<TokenResponse> {
  const text = await res.text()
  try {
    return JSON.parse(text) as TokenResponse
  } catch {
    return { error: `http_${res.status}`, error_description: text.slice(0, 300) }
  }
}

interface Discovery {
  jwks_uri?: string
  revocation_endpoint?: string
}
let discovery: { at: number; iss: string; doc: Discovery } | null = null
async function discover(): Promise<Discovery> {
  const iss = issuer()
  if (discovery && discovery.iss === iss && Date.now() - discovery.at < 3_600_000)
    return discovery.doc
  const res = await fetch(`${iss}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`descoberta do emissor falhou (HTTP ${res.status})`)
  const doc = (await res.json()) as Discovery
  discovery = { at: Date.now(), iss, doc }
  return doc
}

// ---------------- id_token (JWKS) ----------------

type Jwk = { kid?: string; kty?: string; alg?: string } & Record<string, unknown>
let jwks: { at: number; uri: string; keys: Jwk[] } | null = null
async function jwkFor(kid: string | undefined): Promise<Jwk | undefined> {
  const uri = (await discover()).jwks_uri
  if (!uri) throw new Error('o emissor não publica as chaves (jwks_uri)')
  const pick = (keys: Jwk[]): Jwk | undefined =>
    kid ? keys.find((k) => k.kid === kid) : keys.length === 1 ? keys[0] : undefined
  if (jwks && jwks.uri === uri && Date.now() - jwks.at < 3_600_000) {
    const k = pick(jwks.keys)
    if (k) return k
  }
  const res = await fetch(uri, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`chaves do emissor indisponíveis (HTTP ${res.status})`)
  const keys = (((await res.json()) as { keys?: Jwk[] }).keys ?? []).filter(Boolean)
  jwks = { at: Date.now(), uri, keys }
  return pick(keys)
}

const b64url = (s: string): Buffer => Buffer.from(s, 'base64url')

/** Confere o id_token e devolve as claims. Lança com o motivo em pt-BR. */
export async function verifyIdToken(
  token: string,
  expect: { clientId: string; nonce: string }
): Promise<Record<string, unknown>> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('id_token malformado')
  const header = JSON.parse(b64url(parts[0]).toString('utf8')) as { alg?: string; kid?: string }
  const claims = JSON.parse(b64url(parts[1]).toString('utf8')) as Record<string, unknown>
  const jwk = await jwkFor(header.kid)
  if (!jwk) throw new Error('chave do id_token não encontrada no JWKS')
  const key = createPublicKey({ key: jwk as never, format: 'jwk' })
  const data = Buffer.from(`${parts[0]}.${parts[1]}`)
  const sig = b64url(parts[2])
  const ok =
    header.alg === 'RS256'
      ? verify('RSA-SHA256', data, key, sig)
      : header.alg === 'ES256'
        ? verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig)
        : false
  if (!ok) throw new Error(`assinatura do id_token inválida (${header.alg ?? 'sem alg'})`)
  if (claims.iss !== issuer()) throw new Error('id_token de outro emissor')
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!aud.includes(expect.clientId)) throw new Error('id_token de outro cliente')
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < Date.now() - 60_000)
    throw new Error('id_token vencido')
  if (claims.nonce !== expect.nonce) throw new Error('id_token com nonce diferente')
  if (typeof claims.sub !== 'string' || !claims.sub)
    throw new Error('id_token sem identidade (sub)')
  return claims
}

// ---------------- login ----------------

const DONE_HTML = (ok: boolean, msg: string): string =>
  `<!doctype html><meta charset="utf-8"><title>ClearChat</title><body style="font:16px system-ui;margin:3em;text-align:center"><h2>${ok ? '✓ Pronto' : 'Não deu certo'}</h2><p>${msg}</p></body>`

interface Loopback {
  port: number
  result: Promise<URLSearchParams>
  close: () => void
}

function listen(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(port, '127.0.0.1', () => resolve(srv))
  })
}

async function startLoopback(): Promise<Loopback> {
  let srv: Server
  try {
    srv = await listen(PREFERRED_PORT)
  } catch {
    srv = await listen(0)
  }
  const port = (srv.address() as { port: number }).port
  let settle: (p: URLSearchParams) => void = () => {}
  const result = new Promise<URLSearchParams>((r) => (settle = r))
  srv.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    if (url.pathname !== CHATGPT_CALLBACK_PATH) {
      res.writeHead(404)
      res.end()
      return
    }
    const err = url.searchParams.get('error')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
    res.end(
      DONE_HTML(
        !err,
        err
          ? 'O login não foi concluído. Volte ao ClearChat e tente de novo.'
          : 'Login concluído. Pode fechar esta aba e voltar ao ClearChat.'
      )
    )
    settle(url.searchParams)
  })
  return {
    port,
    result,
    close: () => {
      srv.close()
      srv.closeAllConnections()
    }
  }
}

const logins = new Map<string, AbortController>()
/** Ids de formulários descartados (`discardChatgptLogin`): um login que termine depois é apagado. */
const discarded = new Set<string>()

/**
 * "Continue with ChatGPT": abre a autorização no navegador e espera o callback (até 5 min ou
 * `cancelChatgptLogin`). Reentrar na mesma conta reaproveita o cliente emitido.
 */
export async function chatgptLogin(
  providerId: string
): Promise<{ ok: true; email?: string } | { ok: false; error: string }> {
  cancelChatgptLogin(providerId)
  const ctl = new AbortController()
  logins.set(providerId, ctl)
  const rec = readRecord(providerId)
  const hostId = chatgptHostId()
  const loop = await startLoopback()
  const redirectUri = `http://127.0.0.1:${loop.port}${CHATGPT_CALLBACK_PATH}`
  const state = randomBytes(24).toString('base64url')
  const nonce = randomBytes(24).toString('base64url')
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = new URLSearchParams({
    client_id: rec.clientId ?? CHATGPT_DYNAMIC_CLIENT,
    ...(rec.clientId ? {} : { agent_name_hint: CHATGPT_AGENT_NAME }),
    ext_agent_host_id: hostId,
    ...(rec.clientId && rec.idToken ? { id_token_hint: rec.idToken } : {}),
    ...(rec.clientId && rec.email ? { login_hint: rec.email } : {}),
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: CHATGPT_SCOPES,
    resource: CHATGPT_RESOURCE,
    state,
    nonce,
    code_challenge_method: 'S256',
    code_challenge: challenge
  })
  try {
    await openUrl(`${issuer()}${CHATGPT_AUTHORIZE_PATH}?${params.toString()}`)
    const timeout = new Promise<never>((_r, rej) => {
      const t = setTimeout(
        () => rej(new Error('tempo esgotado esperando o login (5 min)')),
        LOGIN_TIMEOUT_MS
      )
      t.unref?.()
      // cancelado enquanto o navegador abria: o evento 'abort' já passou
      if (ctl.signal.aborted) {
        clearTimeout(t)
        rej(new Error('login cancelado'))
      }
      ctl.signal.addEventListener('abort', () => {
        clearTimeout(t)
        rej(new Error('login cancelado'))
      })
    })
    const cb = await Promise.race([loop.result, timeout])
    if (cb.get('state') !== state) throw new Error('resposta de login inválida (state não confere)')
    const err = cb.get('error')
    if (err)
      throw new Error(
        err === 'access_denied'
          ? 'login recusado na página do ChatGPT'
          : `o ChatGPT recusou (${err}${cb.get('error_description') ? `: ${cb.get('error_description')}` : ''})`
      )
    const code = cb.get('code')
    if (!code) throw new Error('resposta de login sem código')
    const issued = cb.get('client_id') || rec.clientId
    if (!issued || issued === CHATGPT_DYNAMIC_CLIENT)
      throw new Error('o registro do app no ChatGPT não foi concluído (sem client_id emitido)')
    if (rec.clientId && issued !== rec.clientId)
      throw new Error('o ChatGPT devolveu outro cliente para esta conta — tente de novo')
    const res = await postForm(`${issuer()}${CHATGPT_TOKEN_PATH}`, {
      grant_type: 'authorization_code',
      client_id: issued,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: CHATGPT_RESOURCE
    })
    const tok = await tokenJson(res)
    if (!res.ok || !tok.access_token)
      throw new Error(
        `troca do código falhou (${tok.error ?? `HTTP ${res.status}`}${tok.error_description ? `: ${tok.error_description}` : ''})`
      )
    if (!tok.id_token) throw new Error('o ChatGPT não devolveu o id_token')
    const claims = await verifyIdToken(tok.id_token, { clientId: issued, nonce })
    const scopes = (tok.scope ?? cb.get('scope') ?? '').split(/[\s+]+/).filter(Boolean)
    if (!scopes.includes(CHATGPT_DIRECT_SCOPE))
      throw new Error(
        'o login não concedeu o uso do plano (escopo chatgpt.tokens.use.direct) — confira o plano da conta'
      )
    const subject = claims.sub as string
    if (rec.subject && rec.subject !== subject)
      throw new Error(
        'esta é outra conta do ChatGPT — para usar as duas, crie outro provedor ChatGPT'
      )
    const email = typeof claims.email === 'string' ? claims.email : rec.email
    writeRecord(providerId, {
      clientId: issued,
      ...(email ? { email } : {}),
      subject,
      idToken: tok.id_token,
      accessToken: tok.access_token,
      ...(tok.refresh_token ? { refreshToken: tok.refresh_token } : {}),
      expiresAt: Date.now() + (tok.expires_in ?? 3600) * 1000,
      scopes,
      savedAt: Date.now()
    })
    // cancelado (ou o formulário descartado) com a troca do código já em voo: os tokens emitidos
    // não ficam — revoga; descartado, esquece também o resto
    if (ctl.signal.aborted) {
      await chatgptLogout(providerId).catch(() => undefined)
      if (discarded.delete(providerId)) forgetChatgpt(providerId)
      throw new Error('login cancelado')
    }
    return { ok: true, ...(email ? { email } : {}) }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  } finally {
    loop.close()
    if (logins.get(providerId) === ctl) logins.delete(providerId)
    discarded.delete(providerId)
  }
}

export function cancelChatgptLogin(providerId: string): void {
  logins.get(providerId)?.abort()
  logins.delete(providerId)
}

// ---------------- token para as chamadas ----------------

/** Erros de renovação que exigem entrar de novo (página "Errors and recovery"). */
const REFRESH_FATAL = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused'
])

export class ChatgptLoginError extends Error {}

const refreshing = new Map<string, Promise<AuthRecord>>()

async function refresh(providerId: string, rec: AuthRecord): Promise<AuthRecord> {
  if (!rec.refreshToken || !rec.clientId) {
    writeRecord(providerId, { ...rec, accessToken: undefined, expired: true })
    throw new ChatgptLoginError(
      'O login do ChatGPT venceu — entre de novo em Configurações → Provedores.'
    )
  }
  let res: Response
  try {
    res = await postForm(`${issuer()}${CHATGPT_TOKEN_PATH}`, {
      grant_type: 'refresh_token',
      client_id: rec.clientId,
      refresh_token: rec.refreshToken,
      resource: CHATGPT_RESOURCE
    })
  } catch (e) {
    // rede: mantém o login (tenta de novo na próxima chamada)
    throw new Error(`Não deu para renovar o login do ChatGPT (rede): ${(e as Error).message}`, {
      cause: e
    })
  }
  const tok = await tokenJson(res)
  if (!res.ok || !tok.access_token) {
    if (tok.error && REFRESH_FATAL.has(tok.error)) {
      const { accessToken: _a, refreshToken: _r, ...keep } = rec
      void _a
      void _r
      writeRecord(providerId, { ...keep, expired: true })
      throw new ChatgptLoginError(
        'O login do ChatGPT venceu — entre de novo em Configurações → Provedores.'
      )
    }
    throw new Error(
      `Não deu para renovar o login do ChatGPT (${tok.error ?? `HTTP ${res.status}`}) — tente de novo.`
    )
  }
  const next: AuthRecord = {
    ...rec,
    accessToken: tok.access_token,
    refreshToken: tok.refresh_token ?? rec.refreshToken,
    expiresAt: Date.now() + (tok.expires_in ?? 3600) * 1000,
    ...(tok.scope ? { scopes: tok.scope.split(/\s+/).filter(Boolean) } : {}),
    ...(tok.id_token ? { idToken: tok.id_token } : {}),
    savedAt: Date.now()
  }
  delete next.expired
  writeRecord(providerId, next)
  return next
}

/**
 * Access token válido do provedor (renova perto do vencimento, uma renovação por vez). `force`:
 * renova mesmo sem vencer (o servidor recusou o atual). Sem login → `ChatgptLoginError`.
 */
export async function chatgptAccessToken(
  providerId: string,
  opts: { force?: boolean } = {}
): Promise<string> {
  const pending = refreshing.get(providerId)
  if (pending) return (await pending).accessToken!
  const rec = readRecord(providerId)
  if (!rec.accessToken || rec.expired)
    throw new ChatgptLoginError(
      rec.expired
        ? 'O login do ChatGPT venceu — entre de novo em Configurações → Provedores.'
        : 'Entre com a sua conta do ChatGPT em Configurações → Provedores ("Continue with ChatGPT").'
    )
  if (!opts.force && (rec.expiresAt ?? 0) - Date.now() > REFRESH_MARGIN_MS) return rec.accessToken
  const p = refresh(providerId, rec)
  refreshing.set(providerId, p)
  try {
    return (await p).accessToken!
  } finally {
    refreshing.delete(providerId)
  }
}

/**
 * Sair: revoga o refresh token (se der) e apaga os tokens; o cliente emitido, a conta e o host id
 * ficam para o próximo login. `revoked: false` = a revogação remota não foi confirmada.
 */
export async function chatgptLogout(providerId: string): Promise<{ revoked: boolean }> {
  cancelChatgptLogin(providerId)
  const rec = readRecord(providerId)
  let revoked = !rec.refreshToken
  if (rec.refreshToken && rec.clientId) {
    try {
      const endpoint = (await discover()).revocation_endpoint
      if (endpoint) {
        const res = await postForm(endpoint, {
          token: rec.refreshToken,
          token_type_hint: 'refresh_token',
          client_id: rec.clientId
        })
        revoked = res.ok
      }
    } catch {
      revoked = false
    }
  }
  const keep: AuthRecord = {
    ...(rec.clientId ? { clientId: rec.clientId } : {}),
    ...(rec.email ? { email: rec.email } : {}),
    ...(rec.subject ? { subject: rec.subject } : {})
  }
  writeRecord(providerId, Object.keys(keep).length ? keep : null)
  return { revoked }
}

/**
 * Formulário de provedor novo fechado sem salvar (o ChatGPT entra antes de salvar, num id gerado
 * pelo formulário): cancela o login em andamento, revoga o refresh token e apaga tudo do id — nem
 * o cliente emitido fica (o provedor nunca existiu). Sem login nesse id, não faz nada.
 */
export async function discardChatgptLogin(providerId: string): Promise<void> {
  // login ainda em voo: quando terminar, apaga (ver o fim de `chatgptLogin`)
  if (logins.has(providerId)) discarded.add(providerId)
  cancelChatgptLogin(providerId)
  if (!readAll()[providerId]) return
  await chatgptLogout(providerId).catch(() => undefined)
  forgetChatgpt(providerId)
}

/**
 * Ids de provedor NOVO com login feito no formulário e ainda não salvos (setting LOCAL): se o app
 * fechar antes de salvar, o próximo início revoga e esquece (`sweepOrphanChatgptLogins`). Só estes
 * ids são varridos — nunca o login de um provedor salvo.
 */
export const CHATGPT_PENDING_SETTING = 'chatgptPendingProviders'

const readPending = (): string[] => {
  const v = readSetting<unknown>(CHATGPT_PENDING_SETTING)
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

export function markChatgptPending(providerId: string, pending: boolean): void {
  const cur = readPending().filter((x) => x !== providerId)
  const next = pending ? [...cur, providerId] : cur
  if (next.length) writeSetting(CHATGPT_PENDING_SETTING, next)
  else getDb().prepare('DELETE FROM settings WHERE key = ?').run(CHATGPT_PENDING_SETTING)
}

/** Ao subir: login de formulário novo que ficou sem provedor (app fechado antes de salvar). */
export async function sweepOrphanChatgptLogins(
  exists: (providerId: string) => boolean
): Promise<void> {
  for (const id of readPending()) {
    if (!exists(id) && !logins.has(id)) await discardChatgptLogin(id)
    markChatgptPending(id, false)
  }
}
