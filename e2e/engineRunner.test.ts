/* eslint-disable @typescript-eslint/no-explicit-any */
// Motor Claude Code no runner real (plano-assinaturas.md §2), com o `claude` FALSO
// (e2e/fakes/fakeClaude.mjs) — HOME e PATH apontam para uma pasta temporária: o `claude` de verdade
// nunca roda. Cobre: 1º turno (sessão nova, cursor gravado), retomada (só a mensagem nova vai),
// tool pela ponte com o executeTool de sempre (mensagem do assistente + resultado no histórico),
// importação quando outro provedor respondeu no meio, conta sem assinatura bloqueada e o "Ver
// request" com as notas do motor.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/engineRunner.test.ts
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const TMP = mkdtempSync(join(tmpdir(), 'cc-runner-'))
const BIN = join(TMP, 'bin')
mkdirSync(BIN)
symlinkSync(resolve('e2e/fakes/fakeClaude.mjs'), join(BIN, 'claude'))
symlinkSync(resolve('e2e/fakes/fakeAgy.mjs'), join(BIN, 'agy'))
process.env.HOME = TMP
process.env.PATH = [BIN, dirname(process.execPath), '/usr/bin', '/bin'].join(':')
process.env.CLEARCHAT_TEST_USERDATA = TMP
process.env.CLEARCHAT_SKIP_SHELL_ENV = '1'
delete process.env.ANTHROPIC_API_KEY
const LOG = join(TMP, 'claude.log')
const scenario = (s: string, extra: Record<string, unknown> = {}): void =>
  writeFileSync(join(TMP, '.fake-claude.json'), JSON.stringify({ log: LOG, scenario: s, ...extra }))
const runs = (): any[] =>
  existsSync(LOG)
    ? readFileSync(LOG, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((l) => l.args)
    : []
const arg = (r: any, f: string): string | undefined =>
  r.args.includes(f) ? r.args[r.args.indexOf(f) + 1] : undefined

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

interface Mods {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  cursors: typeof import('../src/main/engines/cursorRepo.ts')
  bridge: typeof import('../src/main/engines/bridge.ts')
}
let mods: Mods | null = null
async function load(): Promise<Mods> {
  if (mods) return mods
  ;(await import('../src/main/attachments.ts')).setAttachmentsDir(join(TMP, 'attachments'))
  const llm = await import('../src/main/agent/llm.ts')
  const complete = await import('../src/main/engines/complete.ts')
  llm.setEngineStreamer(complete.engineComplete)
  mods = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    cursors: await import('../src/main/engines/cursorRepo.ts'),
    bridge: await import('../src/main/engines/bridge.ts')
  }
  return mods
}
after(async () => {
  if (mods) {
    ;(await import('../src/main/engines/antigravity.ts')).closeAgyHosts()
    await mods.bridge.mcpBridge.close()
  }
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(
  fn: () => T | null | undefined | false,
  what: string,
  ms = 10_000
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(25)
  }
}

async function newChat(cfg: Record<string, unknown> = {}): Promise<string> {
  const { repo } = await load()
  const p = repo.providersRepo.create({
    name: 'Claude Code',
    kind: 'claude-code',
    baseUrl: 'claude-code://local',
    apiKey: '',
    headers: {}
  } as any)
  const { session } = repo.chatsRepo.create({
    config: {
      providerId: p.id,
      model: 'haiku',
      cwd: TMP,
      enabledTools: ['read_file'],
      ...cfg
    } as any
  })
  return session.id
}
async function turn(sid: string, text: string): Promise<any[]> {
  const { repo, runner } = await load()
  runner.send(sid, text)
  await waitFor(
    () =>
      !runner.isRunning(sid) &&
      ['idle', 'error'].includes(repo.sessionsRepo.get(sid)!.status) &&
      repo.sessionsRepo.get(sid),
    `fim do turno (${text})`
  )
  return repo.messagesRepo.path(sid)
}

test('motor no runner: 1º turno abre sessão nova e grava o cursor; o 2º retoma mandando só a mensagem nova', async () => {
  scenario('text')
  const { cursors } = await load()
  const sid = await newChat({ enabledTools: ['read_file', 'list_dir'] })
  const n0 = runs().length
  const msgs = await turn(sid, 'oi')
  const r1 = runs()[n0]
  assert.ok(r1, 'o claude falso rodou')
  const native = arg(r1, '--session-id')
  assert.ok(native, '1º turno: --session-id')
  assert.equal(arg(r1, '--tools'), 'Read', 'read_file ligada → a Read nativa no lugar dela')
  const rulesAt = r1.args.lastIndexOf('--allowedTools')
  assert.equal(r1.args[rulesAt + 1], `Read(/${TMP}/**)`, 'a raiz do chat')
  assert.ok(
    r1.args.slice(rulesAt).some((a: string) => /tool-outputs\//.test(a)),
    'as saídas grandes'
  )
  assert.ok(
    r1.args.slice(rulesAt).some((a: string) => /\/\*\/tool-results\/\*\*\)$/.test(a)),
    'os resultados salvos'
  )
  assert.equal(arg(r1, '--model'), 'haiku')
  assert.ok(arg(r1, '--mcp-config'), 'tools pela ponte')
  assert.ok(!r1.env.includes('ANTHROPIC_API_KEY'))
  const last = msgs[msgs.length - 1]
  assert.equal(last.message.role, 'assistant')
  assert.equal(last.message.content, 'olá do fake')
  assert.equal(last.meta.model, 'claude-haiku')
  assert.equal(last.meta.usage?.cost, undefined, 'assinatura: sem custo')
  const c = cursors.engineCursors.get(sid)
  assert.deepEqual(c, { engine: 'claude-code', nativeSessionId: native, lastMessageId: last.id })

  await turn(sid, 'de novo')
  const r2 = runs()[n0 + 1]
  assert.equal(arg(r2, '--resume'), native, 'retoma a sessão nativa')
  assert.deepEqual(
    r2.stdin.message.content.map((b: any) => b.text),
    ['de novo'],
    'só a mensagem nova'
  )
})

test('motor no runner: nome do modelo (1.21.0) — lista fria: sem nome e a lista do motor em segundo plano; depois o nome do apelido pedido', async () => {
  scenario('text')
  const { repo } = await load()
  const providers = await import('../src/main/providers.ts')
  const sid = await newChat()
  const pid = repo.chatsRepo.get(repo.sessionsRepo.get(sid)!.chatId)!.config.providerId
  let last = (await turn(sid, 'oi')).at(-1)
  assert.equal(last.meta.model, 'claude-haiku', 'o id que o CLI respondeu')
  assert.equal(last.meta.modelName, undefined, 'lista do motor ainda não buscada: sem o nome')
  // a busca (initialize do `claude`, sem gastar cota) foi em segundo plano
  await waitFor(() => providers.cachedModelName(pid, 'haiku'), 'lista do Claude Code em cache')
  last = (await turn(sid, 'de novo')).at(-1)
  assert.equal(last.meta.model, 'claude-haiku')
  assert.equal(last.meta.modelName, 'Haiku', 'id resolvido fora da lista → o nome do pedido')
  assert.equal(repo.messagesRepo.get(last.id)!.meta.modelName, 'Haiku', 'gravado no banco')
})

test('motor no runner: tool pela ponte roda no executeTool — chamada e resultado no histórico do ClearChat', async () => {
  scenario('tool', { toolName: 'list_dir', toolArgs: { path: '.' } })
  writeFileSync(join(TMP, 'a.txt'), 'conteúdo do arquivo A')
  const sid = await newChat({ enabledTools: ['list_dir', 'read_file'] })
  const msgs = await turn(sid, 'liste a pasta')
  const a = msgs.find((m) => m.message.role === 'assistant' && m.message.tool_calls)
  assert.ok(a, 'assistente com a tool call')
  assert.equal(a.message.tool_calls[0].id, 'toolu_A')
  assert.equal(a.message.tool_calls[0].function.name, 'list_dir')
  const t = msgs.find((m) => m.message.role === 'tool')
  assert.equal(t.message.tool_call_id, 'toolu_A')
  assert.match(String(t.message.content), /a\.txt/)
  const fin = msgs[msgs.length - 1]
  assert.equal(fin.message.role, 'assistant')
  assert.match(fin.message.content, /^li: .*a\.txt/s)
  const order = msgs.map((m) => m.message.role)
  assert.deepEqual(order.slice(-4), ['user', 'assistant', 'tool', 'assistant'])
  const bridge = runs().length
    ? readFileSync(LOG, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .find((l) => l.bridgeTools)
    : null
  assert.ok(
    bridge && !bridge.bridgeTools.includes('read_file'),
    'a read_file não vai pela ponte (a Read nativa a substitui)'
  )
  assert.ok(bridge.bridgeTools.includes('list_dir'))
})

/**
 * Turno com uma tool que demora (o fake espera `toolDelayMs` depois de gravar a chamada): a
 * mensagem é enviada enquanto ela "roda" e cai na fila do ClearChat.
 */
async function turnWithQueued(extra: Record<string, unknown>): Promise<{
  sid: string
  msgs: any[]
  logged: any[]
}> {
  scenario('tool', { toolName: 'list_dir', toolArgs: { path: '.' }, toolDelayMs: 400, ...extra })
  const { repo, runner } = await load()
  const sid = await newChat({ enabledTools: ['list_dir', 'read_file'] })
  const n0 = runs().length
  runner.send(sid, 'liste a pasta')
  await waitFor(
    () => repo.messagesRepo.path(sid).some((m) => m.message.tool_calls?.length),
    'a chamada da tool gravada'
  )
  assert.deepEqual(runner.send(sid, 'e conte os arquivos'), { queued: true })
  await waitFor(
    () =>
      !runner.isRunning(sid) &&
      ['idle', 'error'].includes(repo.sessionsRepo.get(sid)!.status) &&
      repo.sessionsRepo.get(sid),
    'fim do turno'
  )
  return { sid, msgs: repo.messagesRepo.path(sid), logged: runs().slice(n0) }
}

test('motor no runner: mensagem enviada durante a tool vai ao CLI no fim dela e entra no MESMO turno (não espera o turno inteiro)', async () => {
  const { runner } = await load()
  const { sid, msgs, logged } = await turnWithQueued({})
  assert.deepEqual(
    msgs.map((m) => m.message.role).slice(-5),
    ['user', 'assistant', 'tool', 'user', 'assistant'],
    'a mensagem entra depois do resultado da tool, antes da próxima resposta'
  )
  const q = msgs[msgs.length - 2]
  assert.equal(q.meta.kind, 'queued')
  assert.match(JSON.stringify(q.message.content), /e conte os arquivos/)
  assert.match(msgs[msgs.length - 1].message.content, /absorvi: e conte os arquivos/)
  assert.equal(logged.length, 1, 'um turno só do CLI (ela não abriu outro)')
  assert.deepEqual(runner.getQueue(sid), [], 'a fila esvaziou')
})

test('motor no runner: CLI que não absorve no meio do turno → ele abre o turno seguinte no MESMO processo e a mensagem entra antes da resposta dele', async () => {
  const { runner, cursors } = await load()
  const { sid, msgs, logged } = await turnWithQueued({ absorb: false })
  assert.deepEqual(msgs.map((m) => m.message.role).slice(-6), [
    'user',
    'assistant',
    'tool',
    'assistant',
    'user',
    'assistant'
  ])
  assert.doesNotMatch(msgs[msgs.length - 3].message.content, /absorvi/)
  assert.equal(msgs[msgs.length - 2].meta.kind, 'queued')
  assert.equal(msgs[msgs.length - 1].message.content, 'recebi: e conte os arquivos')
  assert.equal(logged.length, 2, 'dois turnos do CLI')
  assert.equal(logged[0].pid, logged[1].pid, 'no mesmo processo (o stdin ficou aberto)')
  assert.ok(logged[1].stdin.uuid, 'a mensagem foi com uuid (command_lifecycle)')
  assert.deepEqual(runner.getQueue(sid), [])
  assert.equal(
    cursors.engineCursors.get(sid)?.lastMessageId,
    msgs[msgs.length - 1].id,
    'o cursor aponta para a última resposta (o próximo turno retoma)'
  )
})

test('motor no runner: CLI sem command_lifecycle → a mensagem entra no histórico na próxima resposta do modelo', async () => {
  const { runner } = await load()
  const { sid, msgs, logged } = await turnWithQueued({ lifecycle: false })
  assert.deepEqual(msgs.map((m) => m.message.role).slice(-5), [
    'user',
    'assistant',
    'tool',
    'user',
    'assistant'
  ])
  assert.equal(msgs[msgs.length - 2].meta.kind, 'queued')
  assert.match(msgs[msgs.length - 1].message.content, /absorvi: e conte os arquivos/)
  assert.equal(logged.length, 1)
  assert.deepEqual(runner.getQueue(sid), [])
})

test('motor no runner: turno do CLI com erro antes de tomar a mensagem → ela VOLTA para a fila (nada some) e o turno seguinte dele é ignorado', async () => {
  const { repo, runner } = await load()
  const { sid, msgs } = await turnWithQueued({ absorb: false, toolError: true })
  assert.equal(repo.sessionsRepo.get(sid)!.status, 'error')
  assert.deepEqual(
    runner.getQueue(sid).map((q) => q.text),
    ['e conte os arquivos'],
    'de volta na fila (⚡ ou a próxima mensagem a entrega)'
  )
  assert.ok(!msgs.some((m) => m.meta?.kind === 'queued'), 'não entrou no histórico')
  assert.ok(
    !msgs.some((m) => /recebi:/.test(String(m.message.content ?? ''))),
    'o turno que o CLI começou com ela depois do erro não entra no histórico'
  )
  runner.removeQueued(runner.getQueue(sid)[0].id)
})

test('motor no runner: com a Read nativa, descrições e avisos dos resultados falam da Read (nunca da read_file)', async () => {
  scenario('tool', { toolName: 'shell', toolArgs: { command: 'seq 1 40000' } })
  const sid = await newChat({
    enabledTools: ['shell', 'read_file', 'browse_url', 'search_files'],
    toolsCompact: false,
    // a raiz do teste é a pasta de dados do app (protegida): o comando não conta como leitura
    approvalModes: { commands: 'always' }
  })
  const msgs = await turn(sid, 'liste muitos números')
  const t = msgs.find((m) => m.message.role === 'tool')
  assert.ok(t, 'resultado da tool')
  const out = String(t.message.content)
  assert.match(out, /saída longa/, 'a saída grande foi para arquivo')
  assert.match(out, /Leia em partes com Read \(esse path/)
  assert.doesNotMatch(out, /read_file/)
  const bridge = readFileSync(LOG, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((l) => l.bridgeDescs)
    .pop()
  assert.ok(bridge, 'a ponte listou as tools')
  for (const name of ['shell', 'browse_url']) {
    const d = String(bridge.bridgeDescs[name] ?? '')
    assert.ok(d, `${name}: descrição`)
    assert.doesNotMatch(d, /read_file/, `${name}: sem read_file`)
  }
  assert.match(String(bridge.bridgeDescs.shell), /\bRead\b/)
})

test('motor no runner: a Read nativa devolve um PDF — ele entra no histórico como anexo (outros provedores o veem)', async () => {
  scenario('builtin')
  const sid = await newChat()
  const msgs = await turn(sid, 'leia o pdf')
  const t = msgs.find((m) => m.message.role === 'tool')
  assert.ok(t, 'resultado da Read no histórico')
  assert.equal(t.message.tool_call_id, 'toolu_R')
  const parts = t.message.content as any[]
  assert.ok(
    Array.isArray(parts) && parts.some((p) => p.type === 'file' && p._attachment?.kind === 'pdf'),
    'PDF guardado como anexo'
  )
})

test('motor no runner: outro provedor respondeu no meio → o histórico é importado numa sessão nova', async () => {
  scenario('text')
  const { repo, cursors } = await load()
  const sid = await newChat()
  await turn(sid, 'oi')
  const old = cursors.engineCursors.get(sid)!
  // resposta de "outro provedor" no meio (como trocar de modelo e voltar)
  const s = repo.sessionsRepo.get(sid)!
  const path = repo.messagesRepo.path(sid)
  const u = repo.messagesRepo.append(
    s.id,
    { role: 'user', content: 'pergunta pro GPT' },
    {},
    path[path.length - 1].id
  )
  repo.messagesRepo.append(
    s.id,
    { role: 'assistant', content: 'resposta do GPT' },
    { model: 'gpt-6.1', providerName: 'OpenAI' },
    u.id
  )
  const n0 = runs().length
  await turn(sid, 'e agora, Claude?')
  const r = runs()[n0]
  const id = arg(r, '--resume')
  assert.ok(id && id !== old.nativeSessionId, 'sessão nova (importada)')
  const file = join(
    TMP,
    '.claude',
    'projects',
    join(TMP, 'engines', 'claude-code').replace(/[^A-Za-z0-9]/g, '-'),
    `${id}.jsonl`
  )
  const lines = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  const texts = lines.map((l) => JSON.stringify(l.message.content))
  assert.ok(
    texts.some((t) => t.includes('resposta do GPT')),
    'a resposta do outro provedor foi importada'
  )
  // 1.23.0 (@shared/modelNotices): a troca vai ao modelo — a do GPT na mensagem importada antes da
  // resposta dele; a de volta ao Claude Code (chamada em curso) no começo do que vai pelo stdin
  assert.ok(
    texts.some((t) =>
      t.includes(
        'agora responde gpt-6.1 pelo provedor \\"OpenAI\\"; antes era haiku pelo provedor \\"Claude Code\\".]\\n\\npergunta pro GPT'
      )
    ),
    texts.join('\n')
  )
  assert.deepEqual(
    r.stdin.message.content.map((b: any) => b.text),
    [
      '[Troca de modelo: agora responde haiku pelo provedor "Claude Code"; antes era gpt-6.1 pelo provedor "OpenAI".]\n\ne agora, Claude?'
    ]
  )
  assert.equal(cursors.engineCursors.get(sid)!.nativeSessionId, id)
})

test('motor no runner: "Ver request" mostra o formato Messages API e as notas do motor', async () => {
  const { runner } = await load()
  const sid = await newChat()
  const p = runner.previewRequest(sid) as any
  const req = p.request ?? p
  assert.equal(req.url, 'claude-code://local')
  assert.equal(req.kind, 'claude-code')
  assert.ok(!('max_tokens' in req.body), 'sem max_tokens padrão')
  assert.ok(
    (req.notes ?? []).some((n: string) =>
      n.includes("You are a Claude agent, built on Anthropic's Claude Agent SDK.")
    )
  )
})

// ---------------- Antigravity ----------------

const AGY_LOG = join(TMP, 'agy.log')
const agyScenario = (s: string): void =>
  writeFileSync(join(TMP, '.fake-agy.json'), JSON.stringify({ log: AGY_LOG, scenario: s }))
const agyLogs = (): any[] =>
  existsSync(AGY_LOG)
    ? readFileSync(AGY_LOG, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : []
function onboarding(kind: 'personal' | 'business'): void {
  const dir = join(TMP, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'onboarding.json'),
    JSON.stringify(
      kind === 'business'
        ? { enterpriseOnboardingComplete: true }
        : { consumerOnboardingComplete: true }
    )
  )
}
async function newAgyChat(): Promise<string> {
  const { repo } = await load()
  const p = repo.providersRepo.create({
    name: 'Antigravity',
    kind: 'antigravity',
    baseUrl: 'antigravity://local',
    apiKey: '',
    headers: {}
  } as any)
  const { session } = repo.chatsRepo.create({
    config: {
      providerId: p.id,
      model: 'gemini-4-hydrogen-high',
      cwd: TMP,
      enabledTools: ['read_file']
    } as any
  })
  return session.id
}

test('Antigravity no runner: conta pessoal só roda com o aceite do risco (setting local)', async () => {
  agyScenario('text')
  onboarding('personal')
  const { repo } = await load()
  repo.settingsRepo.set('engineAntigravityPersonalRisk', null)
  const sid = await newAgyChat()
  const msgs = await turn(sid, 'oi')
  const last = msgs[msgs.length - 1]
  assert.equal(last.meta.kind, 'error')
  assert.match(String(last.message.content), /não é suportado|suspensão/)
  repo.settingsRepo.set('engineAntigravityPersonalRisk', true)
  const ok = await turn(sid, 'oi de novo')
  const fin = ok[ok.length - 1]
  assert.equal(fin.message.role, 'assistant')
  assert.equal(fin.message.content, 'olá do agy')
  assert.equal(fin.message.reasoning, 'pensando')
  repo.settingsRepo.set('engineAntigravityPersonalRisk', null)
})

test('Antigravity no runner: tool pela ponte no executeTool; o 2º turno retoma a conversa do agy', async () => {
  agyScenario('tool')
  onboarding('business')
  writeFileSync(join(TMP, 'a.txt'), 'conteúdo do arquivo A')
  const { cursors } = await load()
  const sid = await newAgyChat()
  const msgs = await turn(sid, 'leia a.txt')
  const a = msgs.find((m) => m.message.role === 'assistant' && m.message.tool_calls)
  assert.ok(a, 'assistente com a tool call')
  assert.equal(a.message.tool_calls[0].id, 'call_1')
  assert.equal(a.message.tool_calls[0].function.name, 'read_file')
  assert.equal(a.message.tool_calls[0].function.arguments, '{"path":"a.txt"}')
  const t = msgs.find((m) => m.message.role === 'tool')
  assert.match(String(t.message.content), /conteúdo do arquivo A/)
  const fin = msgs[msgs.length - 1]
  assert.match(fin.message.content, /^li: .*conteúdo do arquivo A/s)
  const c = cursors.engineCursors.get(sid)!
  assert.equal(c.engine, 'antigravity')
  agyScenario('text')
  await turn(sid, 'e agora?')
  assert.ok(
    agyLogs().some((l) => l.method === 'session/load' && l.params?.sessionId === c.nativeSessionId),
    'retomou a conversa nativa'
  )
})

test('Antigravity: o processo do agy (e o aquecimento) só sobe num turno com modelo do Antigravity', async () => {
  agyScenario('tool')
  onboarding('business')
  const n0 = agyLogs().filter((l) => l.warmup).length
  // chat com outro motor (Claude Code falso): o agy não roda
  scenario('text')
  const other = await newChat()
  await turn(other, 'oi')
  assert.equal(
    agyLogs().filter((l) => l.warmup).length,
    n0,
    'nenhum aquecimento fora do Antigravity'
  )
  // chat com Antigravity: aquece uma vez e reaproveita no 2º turno
  const sid = await newAgyChat()
  await turn(sid, 'leia a.txt')
  agyScenario('text')
  await turn(sid, 'de novo')
  assert.equal(
    agyLogs().filter((l) => l.warmup).length,
    n0 + 1,
    'um aquecimento para os dois turnos'
  )
})

test('motor no runner: só a read_file ligada → a Read nativa e nenhuma ponte MCP', async () => {
  scenario('text')
  const sid = await newChat({ enabledTools: ['read_file'] })
  const n0 = runs().length
  await turn(sid, 'oi')
  const r = runs()[n0]
  assert.equal(arg(r, '--tools'), 'Read')
  assert.ok(!r.args.includes('--mcp-config'), 'sem tools do ClearChat: sem ponte')
})

test('Antigravity no runner: o system prompt mudou → não retoma a conversa antiga (o agy guarda o agente nela); monta uma nova', async () => {
  agyScenario('text')
  onboarding('business')
  const { repo, cursors } = await load()
  const sid = await newAgyChat()
  await turn(sid, 'oi')
  const first = cursors.engineCursors.get(sid)!
  assert.ok(first.promptHash, 'cursor com a marca do agente')
  // mesmo prompt: retoma
  await turn(sid, 'de novo')
  assert.ok(
    agyLogs().some(
      (l) => l.method === 'session/load' && l.params?.sessionId === first.nativeSessionId
    )
  )
  // prompt novo (persona editada): conversa nova com o agente atual
  const chat = repo.chatsRepo.get(repo.sessionsRepo.get(sid)!.chatId)!
  repo.chatsRepo.update(chat.id, {
    config: { ...chat.config, systemPrompt: 'Prompt NOVO da persona.' }
  } as any)
  const n0 = agyLogs().length
  await turn(sid, 'e agora?')
  const after = agyLogs().slice(n0)
  const resumedOld = after.some(
    (l) => l.method === 'session/load' && l.params?.sessionId === first.nativeSessionId
  )
  assert.ok(!resumedOld, 'não retomou a conversa com o agente antigo')
  const imp = after.find((l) => l.imported)
  assert.ok(imp, 'montou uma conversa nova (importada)')
  assert.notEqual(cursors.engineCursors.get(sid)!.promptHash, first.promptHash)
})

// ---------------- busca de tools no motor (versão local pela ponte) ----------------

test('motor no runner: a tool_search da ponte segue o modo da request do CLI — mesmo depois de uma request de API no modo nativo na sessão', async () => {
  const { repo } = await load()
  const { setNativeTestHosts } = await import('../src/main/agent/request.ts')
  // provedor de API falso no papel da Anthropic oficial (busca nativa): responde "ok" a tudo
  const bodies: string[] = []
  const srv = createServer((req, res) => {
    let d = ''
    req.on('data', (c) => (d += c))
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [] }))
        return
      }
      bodies.push(d)
      const ev = [
        { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: {} } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' }
      ]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  setNativeTestHosts(['127.0.0.1'])
  try {
    const api = repo.providersRepo.create({
      name: 'Anthropic falsa',
      kind: 'anthropic',
      baseUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`,
      apiKey: 'sk-ant-falsa',
      headers: {}
    } as any)
    const sid = await newChat({ enabledTools: ['read_file', 'list_dir', 'datetime'] })
    const chatId = repo.sessionsRepo.get(sid)!.chatId
    const engine = repo.chatsRepo.get(chatId)!.config.providerId
    // 1) uma request de API no modo nativo (o modo da sessão fica 'native-anthropic')
    repo.chatsRepo.update(chatId, { config: { providerId: api.id, model: 'claude-sonnet-5-5' } })
    await turn(sid, 'oi')
    assert.equal(bodies.length, 1)
    assert.match(bodies[0], /"defer_loading":true/, 'a request de API foi no modo nativo')
    // 2) troca para o Claude Code: as tools vão compactas pela ponte e o modelo chama a tool_search
    repo.chatsRepo.update(chatId, { config: { providerId: engine, model: 'haiku' } })
    scenario('tool', { toolName: 'tool_search', toolArgs: { names: ['list_dir'] } })
    const n0 = runs().length
    const msgs = await turn(sid, 'liste a pasta')
    const bridge = readFileSync(LOG, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((l) => l.bridgeTools)
      .at(-1)
    assert.ok(runs().length > n0, 'o turno foi pelo CLI')
    assert.ok(bridge.bridgeTools.includes('tool_search'), 'a ponte serviu a tool_search')
    assert.equal(bridge.bridgeResult.isError, undefined, JSON.stringify(bridge.bridgeResult))
    const t = msgs.filter((m) => m.message.role === 'tool').at(-1)
    assert.equal(t.meta.toolStatus, 'ok', String(t.message.content))
    const defs = JSON.parse(String(t.message.content))
    assert.equal(defs[0].name, 'list_dir')
    assert.ok(defs[0].parameters.properties.path, 'a definição completa da compacta')
    // a resposta do motor registra o modo em que foi gerada (como as de API)
    const a = msgs.find((m) => m.message.role === 'assistant' && m.message.tool_calls)
    assert.equal(a.meta.toolSearch?.mode, 'local')
  } finally {
    setNativeTestHosts([])
    srv.close()
  }
})

test('motor no runner: chamadas de read_file de outro provedor entram na sessão importada como a Read nativa (file_path absoluto); a Read do CLI volta como read_file para a API', async () => {
  const { repo, runner } = await load()
  scenario('text')
  const sid = await newChat({ enabledTools: ['read_file', 'list_dir'] })
  const s = repo.sessionsRepo.get(sid)!
  // histórico de "outro provedor": read_file com caminho relativo + list_dir
  const u = repo.messagesRepo.append(s.id, { role: 'user', content: 'leia o a.txt' }, {})
  const a = repo.messagesRepo.append(
    s.id,
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_r',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.txt","offset":2,"limit":3}' }
        },
        { id: 'call_l', type: 'function', function: { name: 'list_dir', arguments: '{}' } }
      ]
    },
    { model: 'gpt-6.1' },
    u.id
  )
  const t1 = repo.messagesRepo.append(
    s.id,
    { role: 'tool', tool_call_id: 'call_r', content: '2\tB' },
    {},
    a.id
  )
  const t2 = repo.messagesRepo.append(
    s.id,
    { role: 'tool', tool_call_id: 'call_l', content: 'a.txt' },
    {},
    t1.id
  )
  repo.messagesRepo.append(s.id, { role: 'assistant', content: 'li' }, { model: 'gpt-6.1' }, t2.id)
  const n0 = runs().length
  await turn(sid, 'e agora?')
  const id = arg(runs()[n0], '--resume')!
  const file = join(
    TMP,
    '.claude',
    'projects',
    join(TMP, 'engines', 'claude-code').replace(/[^A-Za-z0-9]/g, '-'),
    `${id}.jsonl`
  )
  const raw = readFileSync(file, 'utf8')
  const uses = raw
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .flatMap((l) => l.message.content)
    .filter((b: any) => b.type === 'tool_use')
  assert.deepEqual(
    uses.map((b: any) => [b.name, b.input]),
    [
      ['Read', { file_path: join(TMP, 'a.txt'), offset: 2, limit: 3 }],
      ['mcp__tools__list_dir', {}]
    ]
  )
  assert.ok(
    !raw.includes('mcp__tools__read_file'),
    'nenhuma chamada a uma tool que não existe no CLI'
  )
  assert.ok(raw.includes('2\\tB'), 'o resultado vai como veio')
  // a Read que o próprio CLI rodou fica gravada como Read; a request de API a leva como read_file
  scenario('builtin')
  await turn(sid, 'abra o pdf')
  const read = repo.messagesRepo
    .path(sid)
    .flatMap((m) => m.message.tool_calls ?? [])
    .find((c: any) => c.id === 'toolu_R')
  assert.equal(read.function.name, 'Read', 'o histórico salvo não muda')
  const api = repo.providersRepo.create({
    name: 'OpenAI falsa',
    kind: 'openai',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-falsa',
    headers: {}
  } as any)
  repo.chatsRepo.update(s.chatId, { config: { providerId: api.id, model: 'gpt-6.1' } })
  const p = runner.previewRequest(sid) as any
  const req = p.request ?? p
  const sentCalls = req.body.messages.flatMap((m: any) => m.tool_calls ?? [])
  const r = sentCalls.find((c: any) => c.id === 'toolu_R')
  assert.equal(r.function.name, 'read_file')
  assert.deepEqual(JSON.parse(r.function.arguments), { path: '/x/tool-results/a.pdf' })
  assert.ok(sentCalls.some((c: any) => c.id === 'call_r' && c.function.name === 'read_file'))
  assert.ok(!sentCalls.some((c: any) => c.function.name === 'Read'))
})
