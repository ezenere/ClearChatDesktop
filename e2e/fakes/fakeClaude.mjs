#!/usr/bin/env node
// `claude` falso para os testes do motor Claude Code (e2e/engines.test.ts): fala o protocolo do
// modo headless (stream-json no stdin/stdout) sem chamar modelo nenhum.
// - FAKE_CLAUDE_LOG: arquivo onde grava {args, stdin, cwd, env} de cada execução (JSON por linha);
// - FAKE_CLAUDE_SCENARIO: 'text' (padrão) | 'tool' (chama read_file pela ponte MCP e responde com o
//   resultado) | 'error' (resultado com erro) | 'hang' (não responde — para testar o cancelamento).
// - Fila como a do CLI real (2.1.337): mensagem com `uuid` → `command_lifecycle` queued/started/
//   completed; no cenário 'tool', o que chegou durante a tool é absorvido depois do resultado dela
//   (`absorb: false` = não absorve: vira um turno seguinte); `toolDelayMs` atrasa a chamada da tool;
//   `toolError: true` = o turno termina com erro depois da tool.
/* eslint-disable */
import { appendFileSync, readFileSync } from 'node:fs'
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

async function callBridge(path) {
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
    _meta: { 'claudecode/toolUseId': 'toolu_A' }
  })
  await client.close()
  return {
    tools: tools.tools.map((t) => t.name),
    descs: Object.fromEntries(tools.tools.map((t) => [t.name, t.description])),
    result: r
  }
}

async function turn(msg, followUp) {
  log({
    args,
    stdin: msg,
    cwd: process.cwd(),
    env: Object.keys(process.env).sort(),
    pid: process.pid
  })
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, tools: [] })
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
      result: 'Claude AI usage limit reached|1796544000',
      session_id: sessionId
    })
    return
  }
  if (scenario === 'builtin') {
    // o próprio Claude Code roda o Read (PDF salvo de um resultado de tool) e emite o resultado
    se({
      type: 'message_start',
      message: { id: 'm1', model: `claude-${model}`, usage: { input_tokens: 10 } }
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
