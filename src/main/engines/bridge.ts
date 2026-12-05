// Ponte MCP dos motores (plano-assinaturas.md): um servidor MCP HTTP em 127.0.0.1 que expõe as
// tools do ClearChat a um motor (Claude Code, Antigravity). Cada turno de motor registra um
// cliente com um token próprio (header `Authorization: Bearer …`); a chamada vai para o `call`
// dele — no runner, o mesmo `executeTool` do chat (aprovação, Smart-Approve, cards). O motor libera
// as tools da ponte; quem decide é o ClearChat.
//
// Servidor de baixo nível (`Server`): a lista e as chamadas passam como estão — o schema de cada
// tool é o JSON Schema do ClearChat e os argumentos não são validados aqui (o executeTool já
// responde ao modelo com o erro de argumentos ruins). `createMcpHandler` atende as duas eras do
// protocolo (2026-07-28, do Claude Code; 2025, stateless).
//
// Chamadas longas (a tool pode esperar o usuário — aprovação, ask_user — ou um subagente): a
// resposta abre já como SSE (cabeçalhos na hora; keepalive a cada 15 s), para o cliente não tomar a
// espera por servidor travado; e se o cliente desiste (fecha a conexão), a tool é cancelada (o
// `signal` do `call`) — o questionário/aprovação fecha em vez de esperar uma resposta que o motor
// não vai mais ler.
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse
} from 'http'
import { randomBytes } from 'crypto'
import { Readable } from 'stream'
import {
  Server,
  createMcpHandler,
  type CallToolResult,
  type McpHttpHandler
} from '@modelcontextprotocol/server'

export interface BridgeTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** `_meta` da tool na lista (ex.: `antigravity/alwaysLoad`). */
  meta?: Record<string, unknown>
}

export interface BridgeCall {
  name: string
  args: Record<string, unknown>
  /** `_meta` da requisição (Claude Code: `claudecode/toolUseId`). */
  meta: Record<string, unknown>
}

export interface BridgeClient {
  tools: () => BridgeTool[]
  call: (c: BridgeCall, signal: AbortSignal) => Promise<CallToolResult>
}

export interface BridgeRegistration {
  url: string
  headers: Record<string, string>
  dispose: () => void
}

const PATH = '/mcp'

export class McpBridge {
  #http: HttpServer | null = null
  #port = 0
  #starting: Promise<number> | null = null
  readonly #clients = new Map<string, BridgeClient>()
  readonly #handler: McpHttpHandler

  constructor() {
    this.#handler = createMcpHandler(
      (ctx) => {
        const client = ctx.authInfo ? this.#clients.get(ctx.authInfo.clientId) : undefined
        const server = new Server({ name: 'tools', version: '1' }, { capabilities: { tools: {} } })
        server.setRequestHandler('tools/list', async () => ({
          tools: (client?.tools() ?? []).map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema as { type: 'object' },
            ...(t.meta ? { _meta: t.meta } : {})
          }))
        }))
        server.setRequestHandler('tools/call', async (req, c) => {
          if (!client)
            return {
              content: [{ type: 'text', text: 'Erro: sessão encerrada.' }],
              isError: true
            }
          const p = req.params
          const args =
            p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments)
              ? (p.arguments as Record<string, unknown>)
              : {}
          const meta = { ...((p._meta as Record<string, unknown> | undefined) ?? {}) }
          return client.call({ name: p.name, args, meta }, c.mcpReq.signal)
        })
        return server
      },
      { responseMode: 'sse' }
    )
  }

  /** Porta em uso (0 = parado). */
  get port(): number {
    return this.#port
  }

  /** Sobe o servidor (uma vez; chamadas concorrentes compartilham). */
  start(): Promise<number> {
    if (this.#port) return Promise.resolve(this.#port)
    if (this.#starting) return this.#starting
    this.#starting = new Promise<number>((resolve, reject) => {
      const http = createServer((req, res) => void this.#serve(req, res))
      http.on('error', reject)
      http.listen(0, '127.0.0.1', () => {
        const a = http.address()
        this.#port = a && typeof a === 'object' ? a.port : 0
        this.#http = http
        resolve(this.#port)
      })
    }).finally(() => {
      this.#starting = null
    })
    return this.#starting
  }

  /** Registra um cliente (um turno de motor): URL + headers para a config MCP do motor. */
  async register(client: BridgeClient): Promise<BridgeRegistration> {
    const port = await this.start()
    const token = randomBytes(24).toString('base64url')
    this.#clients.set(token, client)
    return {
      url: `http://127.0.0.1:${port}${PATH}`,
      headers: { Authorization: `Bearer ${token}` },
      dispose: () => {
        this.#clients.delete(token)
      }
    }
  }

  async close(): Promise<void> {
    this.#clients.clear()
    await this.#handler.close()
    const http = this.#http
    this.#http = null
    this.#port = 0
    if (http) await new Promise<void>((r) => http.close(() => r()))
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.#port}`)
      // só o próprio computador: Host 127.0.0.1/localhost (contra DNS rebinding) e sem Origin de
      // página web
      const host = (req.headers.host ?? '').replace(/:\d+$/, '')
      if (
        url.pathname !== PATH ||
        !['127.0.0.1', 'localhost'].includes(host) ||
        req.headers.origin
      ) {
        res.writeHead(404).end()
        return
      }
      const auth = req.headers.authorization ?? ''
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (!token || !this.#clients.has(token)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'token inválido' }))
        return
      }
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (v == null) continue
        if (Array.isArray(v)) for (const x of v) headers.append(k, x)
        else headers.set(k, v)
      }
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
      // o cliente fechou a conexão antes do fim da resposta (desistiu da chamada): aborta o pedido —
      // o SDK fecha a troca e o `signal` da tool em andamento
      const gone = new AbortController()
      res.on('close', () => {
        if (!res.writableFinished) gone.abort()
      })
      const request = new Request(url, {
        method: req.method,
        headers,
        signal: gone.signal,
        ...(hasBody
          ? { body: Readable.toWeb(req) as unknown as ReadableStream, duplex: 'half' }
          : {})
      } as RequestInit)
      const response = await this.#handler.fetch(request, {
        authInfo: { token, clientId: token, scopes: [] }
      })
      const out: Record<string, string> = {}
      response.headers.forEach((v, k) => (out[k] = v))
      res.writeHead(response.status, out)
      if (response.body) {
        // SSE: cabeçalhos já (o resto vem quando a tool terminar)
        res.flushHeaders()
        const reader = response.body.getReader()
        gone.signal.addEventListener('abort', () => void reader.cancel().catch(() => {}))
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(value)
        }
      }
      res.end()
    } catch (e) {
      if (!res.headersSent) res.writeHead(500)
      res.end(String((e as Error)?.message ?? e))
    }
  }
}

/** A ponte do app (uma só; sobe no primeiro turno de motor). */
export const mcpBridge = new McpBridge()
