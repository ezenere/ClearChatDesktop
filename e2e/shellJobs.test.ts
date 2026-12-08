/* eslint-disable @typescript-eslint/no-explicit-any */
// Shell em segundo plano (protocolo 1.24.0 — SYNC §4.3.6 "Shell em segundo plano" e §4.3.8
// "Comando em segundo plano terminado"):
// 1. contrato puro (@shared/shellJobs): conversão das chamadas antigas, texto e trecho do aviso;
// 2. cópia enviada ao modelo (request.ts): process_* antigos convertidos só na cópia (também no
//    corpo Messages API, o do motor Claude Code), sem regravar o histórico;
// 3. runner REAL com provedor OpenAI-compatible FALSO (127.0.0.1, "CALL {json}"): o aviso
//    `shell-done` acorda a sessão ociosa e entra no próximo passo de um turno em andamento;
//    shell_stop do agente não avisa; app fechado → aviso no início seguinte, sem acordar;
//    `process_start` vindo do modelo roda como `shell` com background.
// Sem rede externa, sem custo. Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/shellJobs.test.ts
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  fmtJobDuration,
  legacyShellCall,
  shellDoneHeader,
  shellDoneOutput,
  shellDoneText
} from '../src/shared/shellJobs.ts'
import { TOOL_ALIASES } from '../src/shared/types.ts'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-shelljobs-'))
process.env.CLEARCHAT_TEST_USERDATA = TMP
process.env.CLEARCHAT_SKIP_SHELL_ENV = '1'
const ELECTRON_STUB =
  'data:text/javascript,' +
  encodeURIComponent(`
export const app = { getPath: () => process.env.CLEARCHAT_TEST_USERDATA, getVersion: () => '0.0.0', isPackaged: false }
export class BrowserWindow { static getAllWindows() { return [] } }
export const session = { fromPartition: () => ({}) }
export const dialog = {}
export const ipcMain = { handle() {} }
export const nativeImage = {}
export default { app, BrowserWindow, session, dialog, ipcMain, nativeImage }
`)
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'electron') return { url: ELECTRON_STUB, shortCircuit: true }
    return next(spec, ctx)
  }
})

// ---------------- 1. contrato puro ----------------

test('legacyShellCall: process_start → shell com background; os outros só pelo nome', () => {
  assert.deepEqual(
    legacyShellCall(
      'process_start',
      '{"command":"npm run dev","name":"vite","cwd":"web","wait_for":"ready","timeout_s":30}'
    ),
    {
      name: 'shell',
      arguments: '{"command":"npm run dev","background":true,"name":"vite","wait_for":"ready"}'
    }
  )
  assert.deepEqual(legacyShellCall('process_start', '{"command":"x"}'), {
    name: 'shell',
    arguments: '{"command":"x","background":true}'
  })
  // argumentos que não são um objeto JSON vão como estavam
  assert.deepEqual(legacyShellCall('process_start', '{oops'), { name: 'shell', arguments: '{oops' })
  assert.deepEqual(legacyShellCall('process_logs', '{"id":"p1","tail":5}'), {
    name: 'shell_logs',
    arguments: '{"id":"p1","tail":5}'
  })
  assert.equal(legacyShellCall('process_list', '{}')!.name, 'shell_list')
  assert.equal(legacyShellCall('process_stop', '{"id":"p2"}')!.name, 'shell_stop')
  assert.equal(legacyShellCall('shell', '{}'), null)
  assert.equal(legacyShellCall('constructor', '{}'), null)
  // alias de leitura (configs, modelos)
  assert.equal(TOOL_ALIASES.process_start, 'shell')
  assert.equal(TOOL_ALIASES.process_logs, 'shell_logs')
})

test('aviso shell-done: começa como o contrato manda; código/sinal, duração, linhas e log', () => {
  const j = {
    id: 'p3',
    name: 'vite',
    command: 'npm run dev',
    exitCode: 1,
    durationMs: 723_000,
    endedBy: 'exit' as const,
    logPath: '/logs/c-p3-1.log'
  }
  assert.equal(
    shellDoneHeader(j),
    '[Comando em segundo plano terminou: p3 "vite" — código 1 · durou 12 min 3 s]'
  )
  const t = shellDoneText(j, '41\tok\n42\tERRO: porta', { logHint: 'shell_logs id=p3' })
  assert.ok(t.startsWith('[Comando em segundo plano terminou: p3 "vite"'))
  assert.equal(
    t,
    [
      '[Comando em segundo plano terminou: p3 "vite" — código 1 · durou 12 min 3 s]',
      '$ npm run dev',
      '--- últimas linhas da saída ---',
      '41\tok\n42\tERRO: porta',
      '--- fim da saída ---',
      'log completo: /logs/c-p3-1.log — leia com shell_logs id=p3'
    ].join('\n')
  )
  assert.equal(shellDoneOutput(t), '41\tok\n42\tERRO: porta')
  // sem nome, por sinal, pelo usuário, app fechado, sem saída/sem log
  const base = { id: 'p1', command: 'x', durationMs: 5000, exitCode: null }
  assert.equal(
    shellDoneHeader({ ...base, signal: 'SIGKILL', endedBy: 'exit' }),
    '[Comando em segundo plano terminou: p1 — sinal SIGKILL · durou 5 s]'
  )
  assert.equal(
    shellDoneHeader({ ...base, signal: 'SIGTERM', endedBy: 'user' }),
    '[Comando em segundo plano terminou: p1 — encerrado pelo usuário (sinal SIGTERM) · durou 5 s]'
  )
  assert.equal(
    shellDoneHeader({ ...base, endedBy: 'app-closed' }),
    '[Comando em segundo plano terminou: p1 — encerrado porque o app fechou · durou 5 s]'
  )
  const empty = shellDoneText({ ...base, endedBy: 'exit', exitCode: 0 }, '')
  assert.equal(shellDoneOutput(empty), '(sem saída)')
  assert.match(empty, /\[log em arquivo indisponível\]$/)
  assert.equal(shellDoneOutput('qualquer coisa'), null)
  assert.equal(fmtJobDuration(3_725_000), '1 h 2 min')
})

// ---------------- 2. cópia enviada ao modelo ----------------

test('cópia enviada: chamadas antigas convertidas (também no corpo Messages API); histórico intacto', async () => {
  const { buildRequest, sanitizeHistory } = await import('../src/main/agent/request.ts')
  const { DEFAULT_CHAT_CONFIG } = await import('../src/shared/defaults.ts')
  const call = (id: string, name: string, args: unknown): any => ({
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  })
  const assistant: any = {
    role: 'assistant',
    content: '',
    tool_calls: [
      call('a', 'process_start', {
        command: 'npm run dev',
        name: 'vite',
        wait_for: 'ready',
        timeout_s: 60
      }),
      call('b', 'process_logs', { id: 'p1' }),
      call('c', 'search_tool', { names: ['x'] })
    ],
    native: {
      v: 1,
      api: 'anthropic-messages',
      providerId: 'p',
      kind: 'anthropic',
      model: 'm',
      content: []
    }
  }
  const hist: any[] = [
    { role: 'user', content: 'sobe o servidor' },
    assistant,
    { role: 'tool', tool_call_id: 'a', content: '[processo p1 · rodando]' },
    { role: 'tool', tool_call_id: 'b', content: 'ok' },
    { role: 'tool', tool_call_id: 'c', content: '[]' }
  ]
  const before = JSON.stringify(hist)
  const out = sanitizeHistory(hist, false, true) as any[]
  assert.deepEqual(
    out[1].tool_calls.map((t: any) => [t.function.name, t.function.arguments]),
    [
      ['shell', '{"command":"npm run dev","background":true,"name":"vite","wait_for":"ready"}'],
      ['shell_logs', '{"id":"p1"}'],
      ['tool_search', '{"names":["x"]}']
    ]
  )
  assert.equal('native' in out[1], false, 'blocos nativos têm os nomes antigos: não reenvia')
  assert.equal(JSON.stringify(hist), before, 'histórico não é mutado')
  // sem nomes antigos: nada muda (mesmo objeto, native preservado no modo nativo)
  const modern: any = { ...assistant, tool_calls: [call('d', 'shell', { command: 'ls' })] }
  assert.equal(sanitizeHistory([modern], false, true)[0], modern)

  // corpo da request completo: OpenAI (chat/completions) e Messages API (formato do motor Claude Code)
  let seq = 0
  const sm = (message: any): any => ({
    id: String(++seq),
    sessionId: 's1',
    seq,
    message,
    meta: {},
    createdAt: 0
  })
  const chat: any = {
    id: 'c1',
    title: '',
    mainSessionId: 's1',
    createdAt: 0,
    updatedAt: 0,
    config: {
      ...DEFAULT_CHAT_CONFIG('/work', { providerId: 'p1', model: 'm', systemPrompt: 'SYS' }),
      toolsCompact: false
    }
  }
  const stored = hist.map((m) => sm(m))
  const provider: any = {
    id: 'p1',
    name: 'X',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    headers: {},
    createdAt: 0
  }
  const env = { os: 'Linux', shell: 'bash' }
  const oai = buildRequest(chat, { depth: 0, model: 'm' }, stored, provider, env).body as any
  const a1 = oai.messages.find((m: any) => m.role === 'assistant')
  assert.equal(a1.tool_calls[0].function.name, 'shell')
  assert.match(a1.tool_calls[0].function.arguments, /"background":true/)
  assert.ok(oai.tools.some((t: any) => t.function.name === 'shell_logs'))
  assert.ok(!oai.tools.some((t: any) => /^process_/.test(t.function.name)))
  const anth = buildRequest(
    chat,
    { depth: 0, model: 'm' },
    stored,
    { ...provider, baseUrl: 'https://api.anthropic.com/v1', kind: 'anthropic' },
    env
  ).body as any
  const uses = anth.messages
    .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
    .filter((b: any) => b.type === 'tool_use')
  assert.deepEqual(
    uses.map((u: any) => [u.name, u.input]),
    [
      ['shell', { command: 'npm run dev', background: true, name: 'vite', wait_for: 'ready' }],
      ['shell_logs', { id: 'p1' }],
      ['tool_search', { names: ['x'] }]
    ]
  )
  assert.equal(JSON.stringify(hist), before)
})

// ---------------- 3. runner real ----------------

const MODEL = 'fake/agent'
let server: Server
let base = ''
let calls = 0
const bodies: any[] = []
/** Depois do resultado de uma tool: espera `delayMs` e responde (padrão "FIM"). */
let afterTool: { delayMs: number; call?: { name: string; arguments: unknown } } | null = null
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}
const chunk = (model: string, delta: any, finish?: string): string =>
  `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }], ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 5 } } : {}) })}\n\n`
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

before(async () => {
  server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: MODEL, context_length: 64000 }] }))
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      bodies.push(body)
      calls++
      const msgs: any[] = body.messages ?? []
      const last = msgs[msgs.length - 1]
      const lastUser = textOf([...msgs].reverse().find((m) => m.role === 'user')?.content)
      const full = (t: string): void => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(chunk(body.model, { role: 'assistant', content: t }))
        res.end(chunk(body.model, {}, 'stop') + 'data: [DONE]\n\n')
      }
      const toolCall = (c: { name: string; arguments: unknown }): void => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(
          chunk(body.model, {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${calls}`,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) }
              }
            ]
          })
        )
        res.end(chunk(body.model, {}, 'tool_calls') + 'data: [DONE]\n\n')
      }
      const done = /^\[Comando em segundo plano terminou: (p\d+)/.exec(textOf(last?.content))
      if (last?.role === 'user' && done) return full(`VI ${done[1]}`)
      if (last?.role === 'tool') {
        const next = afterTool
        afterTool = null
        if (next?.delayMs) await sleep(next.delayMs)
        return next?.call ? toolCall(next.call) : full('FIM')
      }
      const call = /^CALL (.+)$/m.exec(lastUser)
      if (call) return toolCall(JSON.parse(call[1]))
      return full(`R${calls}`)
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})

type Mods = {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  procs: typeof import('../src/main/tools/processes.ts')
}
let mods: Mods | null = null
const LOGS = join(TMP, 'processes')
async function load(): Promise<Mods> {
  if (mods) return mods
  mods = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    procs: await import('../src/main/tools/processes.ts')
  }
  ;(await import('../src/main/attachments.ts')).setAttachmentsDir(join(TMP, 'attachments'))
  mods.procs.setProcessLogDir(LOGS)
  mods.runner.initRunner()
  return mods
}

after(async () => {
  if (mods) {
    mods.procs.killAllProcesses(0)
    mods.runner.shutdownRunner()
    ;(await import('../src/main/db.ts')).closeDb()
  }
  server?.close()
  rmSync(TMP, { recursive: true, force: true })
})

async function waitFor<T>(
  fn: () => T | null | undefined | false,
  ms = 10_000,
  what = ''
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(20)
  }
}

let providerId = ''
async function newChat(): Promise<{ chatId: string; sid: string }> {
  const m = await load()
  providerId ||= m.repo.providersRepo.create({
    name: 'Falso',
    baseUrl: base,
    apiKey: 'k',
    headers: {}
  } as any).id
  const { chat, session } = m.repo.chatsRepo.create({
    config: {
      providerId,
      model: MODEL,
      cwd: TMP,
      enabledTools: ['shell', 'shell_logs', 'shell_list', 'shell_stop', 'datetime'],
      approvalModes: { commands: 'always', processes: 'always' },
      toolsCompact: false
    } as any
  })
  return { chatId: chat.id, sid: session.id }
}
const path = (sid: string): any[] => mods!.repo.messagesRepo.path(sid)
const idle = (sid: string): boolean => !mods!.runner.isRunning(sid)
const say = (sid: string, name: string, args: Record<string, unknown>): void => {
  mods!.runner.send(sid, `CALL ${JSON.stringify({ name, arguments: args })}`)
}
const lastTool = (sid: string): any =>
  [...path(sid)].reverse().find((m) => m.message.role === 'tool')
const shellDone = (sid: string): any[] => path(sid).filter((m) => m.meta.kind === 'shell-done')

test('runner: comando em segundo plano termina com a sessão ociosa → shell-done acorda o agente', async () => {
  const { sid } = await newChat()
  say(sid, 'shell', {
    command: 'echo começou; sleep 1.5; echo terminou; exit 2',
    background: true,
    name: 'job'
  })
  await waitFor(() => idle(sid) && path(sid).at(-1)?.message.content === 'FIM', 8000, 'turno 1')
  const started = lastTool(sid)
  assert.equal(started.meta.toolStatus, 'ok', started.message.content)
  assert.match(started.message.content, /^\[iniciado em segundo plano como p1\]/)
  assert.deepEqual(started.meta.approval, { item: 'processes', mode: 'always' })
  assert.equal(shellDone(sid).length, 0)
  // termina sozinho → mensagem shell-done (role user, synthetic, meta.shellJob) e um turno novo
  const msg = await waitFor(() => shellDone(sid)[0], 8000, 'shell-done')
  assert.equal(msg.message.role, 'user')
  assert.equal(msg.meta.synthetic, true)
  assert.equal(msg.meta.shellJob.id, 'p1')
  assert.equal(msg.meta.shellJob.name, 'job')
  assert.equal(msg.meta.shellJob.exitCode, 2)
  assert.equal(msg.meta.shellJob.endedBy, 'exit')
  assert.match(msg.meta.shellJob.command, /^echo começou/)
  assert.ok(msg.meta.shellJob.durationMs >= 1400)
  assert.match(msg.meta.shellJob.logPath, /-p1-\d+\.log$/)
  const content = msg.message.content
  assert.match(
    content,
    /^\[Comando em segundo plano terminou: p1 "job" — código 2 · durou \d+ s\]\n\$ echo começou/
  )
  assert.match(
    content,
    /\n--- últimas linhas da saída ---\n1\tcomeçou\n2\tterminou\n--- fim da saída ---\n/
  )
  assert.match(
    content,
    /\nlog completo: .*p1-\d+\.log — leia com shell_logs id=p1 \(pattern, since_line\), read_file ou search_files$/
  )
  await waitFor(() => idle(sid) && path(sid).at(-1)?.message.content === 'VI p1', 8000, 'resposta')
  // o modelo recebeu o aviso como a última mensagem do usuário
  assert.equal(textOf(bodies.at(-1).messages.at(-1).content), content)
})

test('runner: termina no meio de um turno → entra no próximo passo (sem turno novo)', async () => {
  const { sid } = await newChat()
  // primeiro plano que passa do timeout_ms e segue em segundo plano; o modelo demora no passo seguinte
  afterTool = { delayMs: 2500, call: { name: 'datetime', arguments: { format: '%Y' } } }
  say(sid, 'shell', { command: 'echo um; sleep 1.5; echo dois', timeout_ms: 1000 })
  await waitFor(
    () => idle(sid) && path(sid).at(-1)?.message.content === 'VI p1',
    15_000,
    'fim do turno'
  )
  const roles = path(sid).map((m) => `${m.message.role}${m.meta.kind ? `:${m.meta.kind}` : ''}`)
  // user(CALL) → assistant(shell) → tool(segundo plano) → assistant(datetime) → tool → user:shell-done → assistant(VI)
  assert.deepEqual(roles.slice(-7), [
    'user',
    'assistant',
    'tool',
    'assistant',
    'tool',
    'user:shell-done',
    'assistant'
  ])
  const bgResult = path(sid).filter((m) => m.message.role === 'tool')[0]
  assert.match(
    bgResult.message.content,
    /\[passou de 1 s: continua em segundo plano como p1 — shell_logs id=p1 para acompanhar, shell_stop id=p1 para encerrar; você será avisado quando terminar\]/
  )
  assert.deepEqual(bgResult.meta.approval, { item: 'commands', mode: 'always' })
  const msg = shellDone(sid)[0]
  assert.equal(msg.meta.shellJob.exitCode, 0)
  assert.match(msg.message.content, /\n1\tum\n2\tdois\n/)
})

test('runner: shell_stop do agente não gera aviso; process_start antigo do modelo roda como shell em segundo plano', async () => {
  const { sid, chatId } = await newChat()
  say(sid, 'process_start', { command: 'echo vivo; sleep 30', name: 'antigo', timeout_s: 5 })
  await waitFor(() => idle(sid) && path(sid).at(-1)?.message.content === 'FIM', 8000, 'start')
  assert.match(
    lastTool(sid).message.content,
    /^\[iniciado em segundo plano como p1\]\n\[processo p1 "antigo"/
  )
  assert.deepEqual(lastTool(sid).meta.approval, { item: 'processes', mode: 'always' })
  say(sid, 'shell_stop', { id: 'p1' })
  await waitFor(() => idle(sid) && /parado/.test(lastTool(sid)?.message.content), 8000, 'stop')
  await sleep(800)
  assert.equal(shellDone(sid).length, 0, 'encerrado pelo agente: sem aviso')
  assert.equal(mods!.procs.listProcesses(chatId).length, 0)
})

test('runner: parado pelo usuário (UI) → aviso que acorda; app fechado → aviso no início seguinte, sem acordar', async () => {
  const { sid, chatId } = await newChat()
  say(sid, 'shell', { command: 'echo rodando; sleep 30', background: true })
  await waitFor(() => idle(sid) && path(sid).at(-1)?.message.content === 'FIM', 8000, 'start')
  await mods!.procs.stopProcess(chatId, 'p1', 'SIGTERM', 'user')
  const u = await waitFor(() => shellDone(sid)[0], 5000, 'aviso do usuário')
  assert.equal(u.meta.shellJob.endedBy, 'user')
  assert.match(
    u.message.content,
    /^\[Comando em segundo plano terminou: p1 — encerrado pelo usuário \(/
  )
  await waitFor(() => idle(sid) && path(sid).at(-1)?.message.content === 'VI p1', 8000, 'acordou')

  // app fechado com um comando rodando (registro de um fechamento abrupto) → aviso no início
  mkdirSync(LOGS, { recursive: true })
  const log = join(LOGS, `${chatId}-p7-1.log`)
  writeFileSync(log, 'linha a\nlinha b\n')
  writeFileSync(
    join(LOGS, 'shell-jobs.json'),
    JSON.stringify([
      {
        chatId,
        sessionId: sid,
        id: 'p7',
        name: 'emulador',
        command: 'emulator -avd x',
        pid: null,
        startedAt: Date.now() - 65_000,
        logFile: log,
        closedAt: Date.now() - 5000
      }
    ])
  )
  const n = calls
  assert.equal(mods!.procs.recoverShellJobs(), 1)
  const c = shellDone(sid).at(-1)
  assert.equal(c.meta.shellJob.endedBy, 'app-closed')
  assert.equal(c.meta.shellJob.id, 'p7')
  assert.equal(c.meta.shellJob.exitCode, null)
  assert.equal(c.meta.shellJob.durationMs, 60_000)
  assert.equal(
    c.message.content,
    [
      '[Comando em segundo plano terminou: p7 "emulador" — encerrado porque o app fechou · durou 1 min]',
      '$ emulator -avd x',
      '--- últimas linhas da saída ---',
      'linha a\nlinha b',
      '--- fim da saída ---',
      `log completo: ${log} — leia com read_file ou search_files`
    ].join('\n')
  )
  await sleep(500)
  assert.ok(idle(sid), 'não acorda')
  assert.equal(calls, n, 'nenhuma chamada ao modelo')
  assert.equal(path(sid).at(-1).id, c.id)
})
