// OpenAI FALSA para os testes do ChatGPT (assinatura) — e2e/chatgpt.test.ts. Um servidor em
// 127.0.0.1 faz o papel do emissor do login ("Sign in with ChatGPT": descoberta, JWKS, troca e
// renovação de token, revogação) e da API (`GET /v1/models`, `POST /v1/responses` em SSE). Nada sai
// da máquina. `authorize(url)` faz o papel do navegador: confere a URL de autorização e chama o
// callback em 127.0.0.1 como a OpenAI faria depois do consentimento.
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'

type Obj = Record<string, unknown>

export interface FakeOpenai {
  base: string
  /** Requests recebidas (rota + corpo/form + Authorization). */
  log: { path: string; body?: Obj; form?: Record<string, string>; auth?: string }[]
  /** Eventos SSE de cada `POST /v1/responses`, em ordem (sem fila → uma resposta de texto). */
  responses: Obj[][]
  cfg: {
    /** Validade (s) do access token emitido. */
    expiresIn?: number
    /** Omitir o escopo do plano na troca do código. */
    noDirectScope?: boolean
    /** Nonce errado no id_token. */
    badNonce?: boolean
    /** Próxima renovação falha com este erro OAuth. */
    refreshError?: string
    /** Próximas N chamadas à API respondem 401 mesmo com o token certo. */
    reject401?: number
    /** Erro HTTP da próxima chamada à API (status + corpo JSON ou texto cru + cabeçalhos). */
    apiError?: { status: number; body: Obj | string; headers?: Record<string, string> }
    /** O consentimento devolve este client_id (padrão: emite `oaiapp_teste`). */
    issuedClientId?: string
    /** Cabeçalhos extras das respostas de `POST /v1/responses` (ex.: cota `x-codex-…`). */
    responseHeaders?: Record<string, string>
    /** Intervalo (ms) entre os eventos SSE — o stream chega aos pedaços, como o de verdade. */
    eventDelayMs?: number
    /** Recusa `reasoning.summary: "detailed"` (400 da rota, `param: reasoning.summary`). */
    rejectDetailedSummary?: boolean
  }
  /** Quando cada evento SSE saiu (e `end` no fim do corpo) — prova que o cliente lê aos pedaços. */
  sent: { type: string; at: number }[]
  /** Access token válido agora. */
  accessToken: () => string
  authorize: (url: string, opts?: { deny?: boolean }) => Promise<void>
  close: () => Promise<void>
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let s = ''
    req.on('data', (d) => (s += d))
    req.on('end', () => resolve(s))
  })

export const textEvents = (text: string, model = 'gpt-teste'): Obj[] => [
  { type: 'response.created', response: { model } },
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'message', id: 'msg_1', role: 'assistant' }
  },
  ...text.split(/(?<= )/).map((delta) => ({
    type: 'response.output_text.delta',
    item_id: 'msg_1',
    delta
  })),
  {
    type: 'response.completed',
    response: {
      model,
      status: 'completed',
      usage: {
        input_tokens: 120,
        input_tokens_details: { cached_tokens: 40 },
        output_tokens: 9,
        output_tokens_details: { reasoning_tokens: 3 }
      }
    }
  }
]

export async function startFakeOpenai(): Promise<FakeOpenai> {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = {
    ...(publicKey as KeyObject).export({ format: 'jwk' }),
    kid: 'k1',
    alg: 'RS256',
    use: 'sig'
  }
  const codes = new Map<
    string,
    { challenge: string; nonce: string; clientId: string; redirect: string; scope: string }
  >()
  let n = 0
  let access = ''
  let refresh = ''
  const fake = {} as FakeOpenai
  const log: FakeOpenai['log'] = []
  const cfg: FakeOpenai['cfg'] = {}

  const idToken = (claims: Obj): string => {
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString(
      'base64url'
    )
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url')
    const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')
    return `${head}.${body}.${sig}`
  }
  const issue = (): { access_token: string; refresh_token: string } => {
    n++
    access = `at-${n}`
    refresh = `rt-${n}`
    return { access_token: access, refresh_token: refresh }
  }

  const srv: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', fake.base)
    const raw = req.method === 'POST' ? await readBody(req) : ''
    const auth = req.headers.authorization
    const json = (status: number, o: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(o))
    }
    if (url.pathname === '/.well-known/openid-configuration')
      return json(200, {
        issuer: fake.base,
        jwks_uri: `${fake.base}/jwks`,
        revocation_endpoint: `${fake.base}/revoke`
      })
    if (url.pathname === '/jwks') return json(200, { keys: [jwk] })
    if (url.pathname === '/api/accounts/oauth/token') {
      const form = Object.fromEntries(new URLSearchParams(raw))
      log.push({ path: url.pathname, form })
      if (form.grant_type === 'authorization_code') {
        const c = codes.get(form.code)
        codes.delete(form.code)
        if (!c) return json(400, { error: 'invalid_grant' })
        const ok =
          createHash('sha256').update(form.code_verifier).digest('base64url') === c.challenge &&
          form.redirect_uri === c.redirect &&
          form.client_id === c.clientId &&
          form.resource === 'https://api.openai.com/v1'
        if (!ok) return json(400, { error: 'invalid_grant', error_description: 'pkce/redirect' })
        const scope = cfg.noDirectScope
          ? 'openid profile email offline_access resource.invoke'
          : c.scope
        return json(200, {
          ...issue(),
          id_token: idToken({
            iss: fake.base,
            aud: c.clientId,
            sub: 'user-1',
            email: 'pessoa@exemplo.com',
            nonce: cfg.badNonce ? 'outro' : c.nonce,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 3600
          }),
          token_type: 'Bearer',
          expires_in: cfg.expiresIn ?? 3600,
          scope
        })
      }
      if (form.grant_type === 'refresh_token') {
        if (cfg.refreshError) {
          const error = cfg.refreshError
          delete cfg.refreshError
          return json(400, { error })
        }
        if (form.refresh_token !== refresh || form.resource !== 'https://api.openai.com/v1')
          return json(400, { error: 'invalid_grant' })
        return json(200, { ...issue(), token_type: 'Bearer', expires_in: cfg.expiresIn ?? 3600 })
      }
      return json(400, { error: 'unsupported_grant_type' })
    }
    if (url.pathname === '/revoke') {
      log.push({ path: url.pathname, form: Object.fromEntries(new URLSearchParams(raw)) })
      if (Object.fromEntries(new URLSearchParams(raw)).token === refresh) refresh = ''
      res.writeHead(200)
      return res.end()
    }
    if (url.pathname.startsWith('/v1/')) {
      log.push({ path: url.pathname, auth, ...(raw ? { body: JSON.parse(raw) } : {}) })
      if (cfg.reject401) {
        cfg.reject401--
        return json(401, { detail: 'token recusado' })
      }
      if (auth !== `Bearer ${access}` || !access) return json(401, { detail: 'token inválido' })
      if (cfg.apiError) {
        const e = cfg.apiError
        delete cfg.apiError
        res.writeHead(e.status, {
          'content-type': typeof e.body === 'string' ? 'text/plain' : 'application/json',
          ...(e.headers ?? {})
        })
        return res.end(typeof e.body === 'string' ? e.body : JSON.stringify(e.body))
      }
      const reasoning = log[log.length - 1].body?.reasoning as Obj | undefined
      if (cfg.rejectDetailedSummary && reasoning?.summary === 'detailed')
        return json(400, {
          error: {
            type: 'invalid_request_error',
            code: 'subscription_sharing_unsupported_capability',
            param: 'reasoning.summary',
            message: "Unsupported value: 'detailed'"
          }
        })
      if (url.pathname === '/v1/models')
        return json(200, {
          models: [
            {
              slug: 'gpt-teste',
              display_name: 'GPT Teste',
              visibility: 'list',
              context_window: 272000,
              supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
              default_reasoning_level: 'high'
            },
            { slug: 'interno', display_name: 'Interno', visibility: 'hide' }
          ]
        })
      if (url.pathname === '/v1/responses') {
        const events = fake.responses.shift() ?? textEvents('olá do ChatGPT')
        res.writeHead(200, { 'content-type': 'text/event-stream', ...(cfg.responseHeaders ?? {}) })
        for (const ev of events) {
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
          fake.sent.push({ type: String(ev.type), at: Date.now() })
          if (cfg.eventDelayMs) await new Promise((r) => setTimeout(r, cfg.eventDelayMs))
        }
        fake.sent.push({ type: 'end', at: Date.now() })
        return res.end()
      }
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as { port: number }).port
  Object.assign(fake, {
    base: `http://127.0.0.1:${port}`,
    log,
    responses: [],
    cfg,
    sent: [],
    accessToken: () => access,
    authorize: async (u: string, opts: { deny?: boolean } = {}) => {
      const url = new URL(u)
      const p = Object.fromEntries(url.searchParams)
      log.push({ path: url.pathname, form: p })
      const redirect = p.redirect_uri
      if (opts.deny) {
        await fetch(`${redirect}?error=access_denied&state=${encodeURIComponent(p.state)}`)
        return
      }
      const clientId =
        p.client_id === 'dynamic_agent_client'
          ? (cfg.issuedClientId ?? 'oaiapp_teste')
          : p.client_id
      const code = `code-${Math.random().toString(36).slice(2)}`
      codes.set(code, {
        challenge: p.code_challenge,
        nonce: p.nonce,
        clientId,
        redirect,
        scope: p.scope
      })
      const q = new URLSearchParams({ code, scope: p.scope.replace(/ /g, '+'), state: p.state })
      if (p.client_id === 'dynamic_agent_client') q.set('client_id', clientId)
      await fetch(`${redirect}?${q.toString()}`)
    },
    close: () => new Promise<void>((r) => srv.close(() => r()))
  })
  return fake
}
