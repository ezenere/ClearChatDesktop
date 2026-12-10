#!/usr/bin/env node
// `claude` falso para os testes do motor Claude Code (e2e/engines.test.ts): fala o protocolo do
// modo headless (stream-json no stdin/stdout) sem chamar modelo nenhum.
// - FAKE_CLAUDE_LOG: arquivo onde grava {args, stdin, cwd, env} de cada execução (JSON por linha);
// - FAKE_CLAUDE_SCENARIO: 'text' (padrão) | 'tool' (chama read_file pela ponte MCP e responde com o
//   resultado) | 'think-tool' (como 'tool', com um bloco de raciocínio vazio e texto antes da tool
//   na mesma resposta) | 'error' (resultado com erro) | 'hang' (não responde — para testar o
//   cancelamento).
// - Fila como a do CLI real (2.1.337): mensagem com `uuid` → `command_lifecycle` queued/started/
//   completed; no cenário 'tool', o que chegou durante a tool é absorvido depois do resultado dela
//   (`absorb: false` = não absorve: vira um turno seguinte); `toolDelayMs` atrasa a chamada da tool;
//   `toolError: true` = o turno termina com erro depois da tool.
// - 'tools' (compactação no meio do turno): `rounds` respostas com uma tool da ponte cada
//   (`toolu_T1`, `toolu_T2`…; `tokens[k]` = input_tokens da resposta k) e depois o texto final; se
//   a conversa (stdin ou sessão importada) já tem um `<conversation_summary>`, `roundsAfterSummary`
//   (padrão 1, ids `toolu_S…`) e "terminei depois do resumo". `textDelayMs` (cenário 'text') atrasa
//   a resposta.
// - Pedido de resumo (o prompt de compactação no stdin, chamada avulsa): responde `summary` (padrão
//   "resumo do fake"); `compactDelayMs` atrasa, `compactHang: true` não responde, `compactError:
//   true` termina com erro.
// - Cada execução registra também a sessão importada (`--resume`): `transcript` = [{role, types,
//   text}] das linhas do JSONL.
/* eslint-disable */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const args = process.argv.slice(2)
if (args[0] === '--version') {
  process.stdout.write('9.9.9 (Claude Code)\n')
  process.exit(0)
}
const flag = (f) => {
  const i = args.indexOf(f)
  return i >= 0 ? args[i + 1] : undefined
}
// o motor monta o ambiente por lista (sem FAKE_*): o teste do runner deixa a config em $HOME
let fileCfg = {}
try {
  fileCfg = JSON.parse(readFileSync(join(process.env.HOME || '', '.fake-claude.json'), 'utf8'))
} catch {}
const logFile = process.env.FAKE_CLAUDE_LOG || fileCfg.log
const scenario = process.env.FAKE_CLAUDE_SCENARIO || fileCfg.scenario || 'text'
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const log = (o) => logFile && appendFileSync(logFile, JSON.stringify(o) + '\n')
const sessionId = flag('--resume') || flag('--session-id') || 'nova'
const model = flag('--model') || 'default'
const se = (event) => out({ type: 'stream_event', event, session_id: sessionId })
const lifecycle = (uuid, state) =>
  uuid &&
  fileCfg.lifecycle !== false &&
  out({ type: 'command_lifecycle', command_uuid: uuid, state })
const textOf = (m) =>
  (m.message?.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
/** Fila do CLI: mensagens do stdin esperando a vez (ou a absorção no meio do turno). */
const queue = []
let running = false
/** Absorvidas no turno em andamento: concluídas no fim dele. */
let absorbed = []

function textMessage(text, id) {
  se({
    type: 'message_start',
    message: { id, model: `claude-${model}`, usage: { input_tokens: 10, output_tokens: 0 } }
  })
  se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  for (const part of [text.slice(0, 3), text.slice(3)])
    se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } })
  se({ type: 'content_block_stop', index: 0 })
  se({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })
  se({ type: 'message_stop' })
}

async function callBridge(path, toolUseId = 'toolu_A') {
  const cfg = JSON.parse(flag('--mcp-config'))
  const s = cfg.mcpServers.tools
  const client = new Client({ name: 'claude-code', version: '0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: s.headers } })
  )
  const tools = await client.listTools()
  const r = await client.callTool({
    name: fileCfg.toolName || 'read_file',
    arguments: fileCfg.toolArgs || { path },
    _meta: { 'claudecode/toolUseId': toolUseId }
  })
  await client.close()
  return {
    tools: tools.tools.map((t) => t.name),
    descs: Object.fromEntries(tools.tools.map((t) => [t.name, t.description])),
    result: r
  }
}

/** Sessão importada (`--resume`): as linhas do JSONL que o ClearChat escreveu, resumidas. */
function readTranscript() {
  const id = flag('--resume')
  if (!id) return null
  const config = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || '', '.claude')
  const file = join(config, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)
  if (!existsSync(file)) return null
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l).message)
    .map((m) => ({
      role: m.role,
      types: (m.content ?? []).map((b) => b.type),
      text: (m.content ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
    }))
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Resposta com UMA tool da ponte (input_tokens = `tokens`): grava e espera o resultado. */
async function toolRound(id, toolUseId, tokens) {
  se({
    type: 'message_start',
    message: { id, model: `claude-${model}`, usage: { input_tokens: tokens } }
  })
  se({
    type: 'content_block_start',
    index: 0,
    content_block: {
      type: 'tool_use',
      id: toolUseId,
      name: `mcp__tools__${fileCfg.toolName || 'read_file'}`,
      input: {}
    }
  })
  se({
    type: 'content_block_delta',
    index: 0,
    delta: {
      type: 'input_json_delta',
      partial_json: JSON.stringify(fileCfg.toolArgs || { path: 'a.txt' })
    }
  })
  se({ type: 'content_block_stop', index: 0 })
  se({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })
  se({ type: 'message_stop' })
  if (fileCfg.toolDelayMs) await sleep(fileCfg.toolDelayMs)
  const { result } = await callBridge('a.txt', toolUseId)
  log({ bridgeResult: result, toolUseId })
}

async function turn(msg, followUp) {
  const transcript = readTranscript()
  log({
    args,
    stdin: msg,
    transcript,
    cwd: process.cwd(),
    env: Object.keys(process.env).sort(),
    pid: process.pid
  })
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, tools: [] })
  if (textOf(msg).includes('RESUMO DENSO')) {
    // chamada avulsa de compactação
    if (fileCfg.compactHang) return new Promise(() => {})
    if (fileCfg.compactDelayMs) await sleep(fileCfg.compactDelayMs)
    if (fileCfg.compactError) {
      out({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'o resumo falhou',
        session_id: sessionId
      })
      return
    }
    const summary = fileCfg.summary || 'resumo do fake'
    textMessage(summary, 'mc')
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: summary,
      session_id: sessionId,
      usage: {}
    })
    return
  }
  if (followUp) {
    // turno seguinte com uma mensagem da fila: responde ecoando
    textMessage(`recebi: ${textOf(msg)}`, `mf-${msg.uuid}`)
    lifecycle(msg.uuid, 'completed')
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: `recebi: ${textOf(msg)}`,
      session_id: sessionId,
      usage: {}
    })
    return
  }
  if (scenario === 'hang') return new Promise(() => {})
  if (scenario === 'error') {
    out({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      // `errorResult` (config): o texto do erro (ex.: o limite de 5 h do CLI 2.1.x com o horário)
      result: fileCfg.errorResult || 'Claude AI usage limit reached|1796544000',
      session_id: sessionId
    })
    return
  }
  const resumed = [textOf(msg), ...(transcript ?? []).map((t) => t.text)].some((t) =>
    t.includes('<conversation_summary>')
  )
  if (scenario === 'tools') {
    const rounds = resumed ? (fileCfg.roundsAfterSummary ?? 1) : (fileCfg.rounds ?? 3)
    const tokens = (resumed ? fileCfg.tokensAfterSummary : fileCfg.tokens) ?? []
    for (let k = 1; k <= rounds; k++) {
      await toolRound(`m${k}`, `toolu_${resumed ? 'S' : 'T'}${k}`, tokens[k - 1] ?? 10)
      // como o real: o que chegou durante a tool entra antes da próxima chamada ao modelo
      if (queue.length) {
        const got = queue.splice(0)
        for (const q of got) lifecycle(q.uuid, 'started')
        absorbed.push(...got)
        log({ absorbed: got.map(textOf) })
      }
    }
    const extra = absorbed.length ? ` | absorvi: ${absorbed.map(textOf).join(' / ')}` : ''
    const final = `terminei${resumed ? ' depois do resumo' : ''}${extra}`
    textMessage(final, 'mf')
    for (const q of absorbed.splice(0)) lifecycle(q.uuid, 'completed')
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: final,
      session_id: sessionId,
      usage: {}
    })
    return
  }
  if (scenario === 'builtin' && resumed) {
    // depois da compactação no meio do turno: só termina
    textMessage('terminei depois do resumo', 'mf')
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'terminei depois do resumo',
      session_id: sessionId,
      usage: {}
    })
    return
  }
  if (scenario === 'builtin') {
    // o próprio Claude Code roda o Read (PDF salvo de um resultado de tool) e emite o resultado
    se({
      type: 'message_start',
      message: {
        id: 'm1',
        model: `claude-${model}`,
        usage: { input_tokens: fileCfg.tokens?.[0] ?? 10 }
      }
    })
    se({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_R', name: 'Read', input: {} }
    })
    se({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"file_path":"/x/tool-results/a.pdf"}' }
    })
    se({ type: 'content_block_stop', index: 0 })
    // como o real: a tool nativa roda e o resultado sai ANTES do fim da mensagem
    out({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_R',
            content: [
              {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }
              }
            ]
          }
        ]
      }
    })
    se({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })
    se({ type: 'message_stop' })
    textMessage('o código é X', 'm2')
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'o código é X',
      session_id: sessionId,
      usage: {}
    })
    return
  }
  if (scenario === 'think-tool') {
    // como o Opus com raciocínio omitido: bloco de raciocínio VAZIO, texto e uma tool da ponte na
    // mesma resposta; depois do resultado, a resposta final
    se({
      type: 'message_start',
      message: { id: 'm1', model: `claude-${model}`, usage: { input_tokens: 10 } }
    })
    se({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })
    se({ type: 'content_block_stop', index: 0 })
    se({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
    for (const part of ['Achei o PR. ', 'Vejo o que entrou nele:'])
      se({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: part } })
    se({ type: 'content_block_stop', index: 1 })
    se({
      type: 'content_block_start',
      index: 2,
      content_block: {
        type: 'tool_use',
        id: 'toolu_A',
        name: `mcp__tools__${fileCfg.toolName || 'read_file'}`,
        input: {}
      }
    })
    for (const part of ['{"path":', '"a.txt"}'])
      se({
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: part }
      })
    se({ type: 'content_block_stop', index: 2 })
    se({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })
    se({ type: 'message_stop' })
    const { result } = await callBridge('a.txt')
    textMessage(`li: ${result.content[0].text}`, 'm2')
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: `li: ${result.content[0].text}`,
      session_id: sessionId,
      usage: {}
    })
    return
  }
  if (scenario === 'tool') {
    se({
      type: 'message_start',
      message: { id: 'm1', model: `claude-${model}`, usage: { input_tokens: 10 } }
    })
    se({
      type: 'content_block_start',
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'toolu_A',
        name: `mcp__tools__${fileCfg.toolName || 'read_file'}`,
        input: {}
      }
    })
    se({
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify(fileCfg.toolArgs || { path: 'a.txt' }).slice(0, 8)
      }
    })
    se({
      type: 'content_block_delta',
      index: 0,
      delta: {
        type: 'input_json_delta',
        partial_json: JSON.stringify(fileCfg.toolArgs || { path: 'a.txt' }).slice(8)
      }
    })
    se({ type: 'content_block_stop', index: 0 })
    // como o real: a tool começa assim que o bloco fecha, antes do fim da mensagem
    let call = fileCfg.toolDelayMs ? null : callBridge('a.txt')
    se({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })
    se({ type: 'message_stop' })
    // `toolDelayMs`: a tool só começa depois (o teste manda mensagem enquanto ela "roda")
    if (!call) {
      await new Promise((r) => setTimeout(r, fileCfg.toolDelayMs))
      call = callBridge('a.txt')
    }
    const { tools, descs, result } = await call
    log({ bridgeTools: tools, bridgeDescs: descs, bridgeResult: result })
    // como o real: o que chegou durante a tool entra antes da próxima chamada ao modelo
    if (fileCfg.absorb !== false && queue.length) {
      absorbed = queue.splice(0)
      for (const q of absorbed) lifecycle(q.uuid, 'started')
      log({ absorbed: absorbed.map(textOf) })
    }
    if (fileCfg.toolError) {
      out({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'falhou depois da tool',
        session_id: sessionId
      })
      return
    }
    out({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        utilization: 0.1,
        unifiedWindows: { five_hour: { utilization: 0.1 } }
      }
    })
    const extra = absorbed.length ? ` | absorvi: ${absorbed.map(textOf).join(' / ')}` : ''
    textMessage(`li: ${result.content[0].text}${extra}`, 'm2')
    for (const q of absorbed.splice(0)) lifecycle(q.uuid, 'completed')
    out({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: `li: ${result.content[0].text}${extra}`,
      session_id: sessionId,
      usage: {}
    })
    return
  }
  if (fileCfg.textDelayMs) await sleep(fileCfg.textDelayMs)
  textMessage('olá do fake', 'm1')
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'olá do fake',
    session_id: sessionId,
    usage: {}
  })
}

const rl = createInterface({ input: process.stdin })
let turns = 0
let closed = false
async function pump() {
  if (running) return
  const next = queue.shift()
  if (!next) {
    if (closed) process.exit(0)
    return
  }
  running = true
  const followUp = turns++ > 0
  lifecycle(next.uuid, 'started')
  await turn(next, followUp)
  running = false
  void pump()
}
rl.on('line', (line) => {
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  if (m.type === 'control_request' && m.request?.subtype === 'initialize') {
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: m.request_id,
        response: {
          claude_code_version: '9.9.9',
          models: [
            { value: 'default', displayName: 'Default (recommended)', description: 'Opus' },
            { value: 'haiku', displayName: 'Haiku', supportedEffortLevels: ['low', 'high'] }
          ],
          account: { apiProvider: 'firstParty', subscriptionType: 'max', email: 'nao@deve.sair' }
        }
      }
    })
    return
  }
  // leitura de uso (sem modelo): como o CLI 2.1.337 — com CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC o
  // GET /api/oauth/usage não sai e, sem retrato recente em ~/.claude.json, `rate_limits: null`
  // (`usage: {fiveHour, sevenDay}` no .fake-claude.json troca os percentuais)
  if (m.type === 'control_request' && m.request?.subtype === 'get_usage') {
    log({ getUsage: true, nonessentialOff: !!process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC })
    const u = fileCfg.usage ?? {}
    const at = (h) => new Date(Date.now() + h * 3600_000).toISOString()
    out({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: m.request_id,
        response: {
          session: { total_cost_usd: 0 },
          subscription_type: 'max',
          rate_limits_available: true,
          rate_limits: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
            ? null
            : {
                five_hour: { utilization: u.fiveHour ?? 100, resets_at: at(1.5) },
                seven_day: { utilization: u.sevenDay ?? 9, resets_at: at(100) },
                seven_day_opus: null
              }
        }
      }
    })
    return
  }
  if (m.type === 'user') {
    queue.push(m)
    lifecycle(m.uuid, 'queued')
    void pump()
  }
})
rl.on('close', () => {
  closed = true
  if (!running && !queue.length) process.exit(0)
})
