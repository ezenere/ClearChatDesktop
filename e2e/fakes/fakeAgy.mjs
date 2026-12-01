#!/usr/bin/env node
// `agy` falso para os testes do motor Antigravity (e2e/agy.test.ts): fala o ACP (`agy acp`) e
// responde `agy models` / `agy -p /usage` — sem modelo nenhum. Config em $HOME/.fake-agy.json:
// { log, scenario: 'text' | 'tool' | 'error' | 'hang' }.
/* eslint-disable */
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

let cfg = {}
try {
  cfg = JSON.parse(readFileSync(join(process.env.HOME || '', '.fake-agy.json'), 'utf8'))
} catch {}
const log = (o) => cfg.log && appendFileSync(cfg.log, JSON.stringify(o) + '\n')
const args = process.argv.slice(2)

if (args[0] === 'models') {
  process.stdout.write(
    'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n'
  )
  process.exit(0)
}
if (args[0] === '-p' && args[1] === '/usage') {
  process.stdout.write(
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.75,
                  reset_time: '2026-12-08T05:33:04Z'
                }
              ]
            }
          ]
        }
      }
    }) + '\n'
  )
  process.exit(0)
}
if (args[0] === 'conversations') {
  log({ conversations: args.slice(1) })
  process.exit(0)
}
if (args[0] !== 'acp') process.exit(2)

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
let nextId = 1000
let sessions = 0
const waiting = new Map()
const ask = (method, params) =>
  new Promise((res) => {
    const id = ++nextId
    waiting.set(id, res)
    out({ jsonrpc: '2.0', id, method, params })
  })
const update = (sessionId, u) =>
  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
const chunk = (sid, text, kind = 'agent_message_chunk') =>
  update(sid, { sessionUpdate: kind, content: { type: 'text', text } })

async function callBridge(path) {
  const conf = JSON.parse(readFileSync(join(process.cwd(), '.agents', 'mcp_config.json'), 'utf8'))
  const s = conf.mcpServers.clearchat
  const client = new Client({ name: 'antigravity-client', version: 'v1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(s.serverUrl), { requestInit: { headers: s.headers } })
  )
  const tools = (await client.listTools()).tools
  const r = await client.callTool({
    name: 'read_file',
    arguments: { path },
    _meta: { 'antigravity.google/conversation_id': 'x' }
  })
  await client.close()
  return { tools: tools.map((t) => t.name), eager: conf.mcpServers.clearchat.tools, r }
}

async function prompt(id, p) {
  const sid = p.sessionId
  const scenario = cfg.scenario || 'text'
  // aquecimento do motor (conecta a ponte): só responde
  if (p.prompt?.[0]?.text === 'ok') {
    log({ warmup: sid })
    return out({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 417, outputTokens: 5 } }
    })
  }
  log({
    prompt: p.prompt,
    sessionId: sid,
    cwd: process.cwd(),
    agent: readFileSync(join(process.cwd(), '.agents', 'agents', 'clearchat.md'), 'utf8')
  })
  if (scenario === 'hang') return
  if (scenario === 'error')
    return out({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Rate limit exceeded' } })
  if (scenario === 'toolfail') {
    // o agy recusa a chamada antes da ponte (validação do esquema) e o modelo segue
    update(sid, {
      sessionUpdate: 'tool_call',
      status: 'in_progress',
      toolCallId: 'call_x',
      name: 'mcp_clearchat_read_file',
      rawInput: { path: 'a.txt' }
    })
    update(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_x',
      status: 'failed',
      content: [
        {
          type: 'content',
          content: { type: 'text', text: "additional properties 'path' not allowed" }
        }
      ]
    })
    chunk(sid, 'Não consegui ler.')
    return out({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 300, outputTokens: 5 } }
    })
  }
  if (scenario === 'tool') {
    chunk(sid, 'vou ler', 'agent_thought_chunk')
    chunk(sid, 'Lendo o arquivo.')
    const call = {
      toolCallId: 'call_1',
      name: 'mcp_clearchat_read_file',
      title: 'Run mcp_clearchat_read_file',
      kind: 'other',
      rawInput: { path: 'a.txt', toolSummary: 'ler a.txt' }
    }
    update(sid, { sessionUpdate: 'tool_call', status: 'in_progress', ...call })
    const perm = await ask('session/request_permission', {
      sessionId: sid,
      toolCall: { ...call, status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
      ]
    })
    log({ permission: perm })
    const { tools, eager, r } = await callBridge('a.txt')
    log({ bridgeTools: tools, eager, bridgeResult: r })
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed' })
    chunk(sid, `li: ${r.content[0].text}`)
    return out({
      jsonrpc: '2.0',
      id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 500, outputTokens: 20, thoughtTokens: 5 }
      }
    })
  }
  chunk(sid, 'pensando', 'agent_thought_chunk')
  chunk(sid, 'olá ')
  chunk(sid, 'do agy')
  out({
    jsonrpc: '2.0',
    id,
    result: { stopReason: 'end_turn', usage: { inputTokens: 400, outputTokens: 10 } }
  })
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  if (m.id != null && !m.method && waiting.has(m.id)) {
    const r = waiting.get(m.id)
    waiting.delete(m.id)
    return r(m.result)
  }
  log({ method: m.method, params: m.method === 'session/prompt' ? undefined : m.params, args })
  if (m.method === 'initialize')
    return out({
      jsonrpc: '2.0',
      id: m.id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
    })
  if (m.method === 'session/new')
    return out({ jsonrpc: '2.0', id: m.id, result: { sessionId: `agy-sessao-${++sessions}` } })
  if (m.method === 'session/close') return out({ jsonrpc: '2.0', id: m.id, result: {} })
  if (m.method === 'session/load') {
    // reprodução do histórico (o cliente ignora)
    update(m.params.sessionId, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'antigo' }
    })
    chunk(m.params.sessionId, 'resposta antiga')
    return out({ jsonrpc: '2.0', id: m.id, result: {} })
  }
  if (m.method === 'session/set_model' || m.method === 'session/set_config_option')
    return out({ jsonrpc: '2.0', id: m.id, result: {} })
  if (m.method === 'session/prompt') return void prompt(m.id, m.params)
  if (m.method === 'session/cancel') return
  if (m.id != null) out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown' } })
})
