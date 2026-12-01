#!/usr/bin/env node
// `claude` falso para os testes do motor Claude Code (e2e/engines.test.ts): fala o protocolo do
// modo headless (stream-json no stdin/stdout) sem chamar modelo nenhum.
// - FAKE_CLAUDE_LOG: arquivo onde grava {args, stdin, cwd, env} de cada execução (JSON por linha);
// - FAKE_CLAUDE_SCENARIO: 'text' (padrão) | 'tool' (chama read_file pela ponte MCP e responde com o
//   resultado) | 'error' (resultado com erro) | 'hang' (não responde — para testar o cancelamento).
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

async function turn(msg) {
  log({ args, stdin: msg, cwd: process.cwd(), env: Object.keys(process.env).sort() })
  out({ type: 'system', subtype: 'init', session_id: sessionId, model, tools: [] })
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
    const call = callBridge('a.txt')
    se({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } })
    se({ type: 'message_stop' })
    const { tools, descs, result } = await call
    log({ bridgeTools: tools, bridgeDescs: descs, bridgeResult: result })
    out({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        rateLimitType: 'five_hour',
        utilization: 0.1,
        unifiedWindows: { five_hour: { utilization: 0.1 } }
      }
    })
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
let pending = Promise.resolve()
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
  if (m.type === 'user') pending = pending.then(() => turn(m))
})
rl.on('close', () => void pending.then(() => process.exit(0)))
