// Motores de assinatura (plano-assinaturas.md): ponte MCP (tools do ClearChat por HTTP local) e o
// núcleo do motor Claude Code (ambiente sem chaves de API, argumentos, sessão importada, processo).
// Nada aqui chama modelo: o `claude` dos testes é um falso (e2e/fakes/fakeClaude.mjs).
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/engines.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpBridge } from '../src/main/engines/bridge.ts'
import {
  CLAUDE_TOOL_PREFIX,
  claudeArgs,
  claudeEnv,
  claudeSessionLines,
  findClaudeBinary,
  fromClaudeToolName,
  parseRateLimit,
  stdinUserMessage,
  toClaudeToolName
} from '../src/main/engines/claudeCode.ts'

test('ponte MCP: lista as tools da sessão, chama com o _meta e recusa sem token', async () => {
  const bridge = new McpBridge()
  const calls: { name: string; args: unknown; meta: unknown }[] = []
  const reg = await bridge.register({
    tools: () => [
      {
        name: 'read_file',
        description: 'Lê um arquivo',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path']
        }
      }
    ],
    call: async (c) => {
      calls.push(c)
      return { content: [{ type: 'text', text: `conteúdo de ${String(c.args.path)}` }] }
    }
  })
  try {
    const client = new Client({ name: 'teste', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(reg.url), { requestInit: { headers: reg.headers } })
    )
    const { tools } = await client.listTools()
    assert.deepEqual(
      tools.map((t) => t.name),
      ['read_file']
    )
    assert.deepEqual(tools[0].inputSchema.required, ['path'])
    const r = await client.callTool({
      name: 'read_file',
      arguments: { path: 'a.txt' },
      _meta: { 'claudecode/toolUseId': 'toolu_1' }
    })
    assert.deepEqual(r.content, [{ type: 'text', text: 'conteúdo de a.txt' }])
    assert.equal(calls.length, 1)
    assert.equal((calls[0].meta as Record<string, unknown>)['claudecode/toolUseId'], 'toolu_1')
    await client.close()

    // sem token / token de outro turno: 401
    const bad = await fetch(reg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer xyz' },
      body: '{}'
    })
    assert.equal(bad.status, 401)
    // página web (Origin) nunca entra
    const web = await fetch(reg.url, {
      method: 'POST',
      headers: { ...reg.headers, 'content-type': 'application/json', origin: 'https://evil.test' },
      body: '{}'
    })
    assert.equal(web.status, 404)
    reg.dispose()
    const gone = await fetch(reg.url, { method: 'POST', headers: reg.headers, body: '{}' })
    assert.equal(gone.status, 401, 'turno encerrado: o token não vale mais')
  } finally {
    await bridge.close()
  }
})

test('claude: ambiente por lista — nunca leva chave de API; corta o que o Claude Code injetaria', () => {
  const env = claudeEnv(
    {
      HOME: '/h',
      PATH: '/bin',
      LANG: 'pt_BR.UTF-8',
      LC_ALL: 'pt_BR.UTF-8',
      ANTHROPIC_API_KEY: 'sk-ant-x',
      ANTHROPIC_AUTH_TOKEN: 't',
      CLAUDECODE: '1',
      CLAUDE_CODE_SESSION_ID: 's',
      ELECTRON_RUN_AS_NODE: '1',
      OPENAI_API_KEY: 'sk-x'
    },
    { maxOutputTokens: 9000 }
  )
  for (const k of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDECODE',
    'CLAUDE_CODE_SESSION_ID',
    'ELECTRON_RUN_AS_NODE',
    'OPENAI_API_KEY'
  ])
    assert.ok(!(k in env), k)
  assert.equal(env.HOME, '/h')
  assert.equal(env.LC_ALL, 'pt_BR.UTF-8')
  assert.equal(env.CLAUDE_CODE_DISABLE_ATTACHMENTS, '1')
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1')
  assert.equal(env.ENABLE_TOOL_SEARCH, 'false')
  assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '9000')
  assert.ok(!('CLAUDE_CODE_MAX_OUTPUT_TOKENS' in claudeEnv({ HOME: '/h' })))
})

test('claude: argumentos — zero tools nativas, prompt por arquivo, ponte liberada, retomada', () => {
  const a = claudeArgs({
    model: 'opus',
    effort: 'high',
    systemPromptFile: '/tmp/s.txt',
    resume: '/tmp/x.jsonl',
    mcp: { url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer t' } }
  })
  const after = (f: string): string => a[a.indexOf(f) + 1]
  assert.equal(after('--tools'), '')
  assert.equal(after('--setting-sources'), '')
  assert.equal(after('--system-prompt-file'), '/tmp/s.txt')
  assert.equal(after('--system-prompt-snapshot'), 'off')
  assert.equal(after('--model'), 'opus')
  assert.equal(after('--effort'), 'high')
  assert.equal(after('--resume'), '/tmp/x.jsonl')
  assert.equal(after('--allowedTools'), 'mcp__clearchat')
  assert.deepEqual(JSON.parse(after('--settings')), { autoCompactEnabled: false })
  const mcp = JSON.parse(after('--mcp-config'))
  assert.deepEqual(mcp.mcpServers.clearchat, {
    type: 'http',
    url: 'http://127.0.0.1:1/mcp',
    headers: { Authorization: 'Bearer t' }
  })
  assert.ok(a.includes('--strict-mcp-config') && a.includes('--include-partial-messages'))
  const side = claudeArgs({ model: 'haiku', systemPromptFile: '/s', persist: false })
  assert.ok(side.includes('--no-session-persistence'))
  assert.ok(
    !side.includes('--mcp-config') && !side.includes('--resume') && !side.includes('--effort')
  )
})

test('claude: sessão importada — envelope encadeado, Messages API, tools com o nome da ponte', () => {
  let n = 0
  const jsonl = claudeSessionLines({
    sessionId: 'sess',
    cwd: '/w',
    version: '2.1.333',
    now: Date.UTC(2026, 11, 1),
    uuid: () => `u${++n}`,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'oi', cache_control: { type: 'ephemeral' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }
        ]
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'lendo' },
          { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a' } }
        ]
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }]
          }
        ]
      },
      { role: 'assistant', content: [{ type: 'text', text: 'pronto' }] }
    ]
  })
  const lines = jsonl
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  assert.equal(lines.length, 4)
  assert.deepEqual(
    lines.map((l) => [l.type, l.uuid, l.parentUuid]),
    [
      ['user', 'u1', null],
      ['assistant', 'u2', 'u1'],
      ['user', 'u3', 'u2'],
      ['assistant', 'u4', 'u3']
    ]
  )
  for (const l of lines) {
    assert.equal(l.sessionId, 'sess')
    assert.equal(l.cwd, '/w')
    assert.equal(l.version, '2.1.333')
    assert.equal(l.isSidechain, false)
    assert.equal(l.userType, 'external')
  }
  assert.ok(!('cache_control' in lines[0].message.content[0]), 'sem cache_control')
  assert.ok(!('cache_control' in lines[2].message.content[0].content[0]))
  assert.equal(lines[1].message.content[1].name, 'mcp__clearchat__read_file')
  assert.equal(lines[1].message.stop_reason, 'tool_use')
  assert.equal(lines[3].message.stop_reason, 'end_turn')
  assert.equal(lines[1].message.role, 'assistant')
  assert.equal(claudeSessionLines({ sessionId: 's', cwd: '/', version: 'v', messages: [] }), '')
  const stdin = JSON.parse(stdinUserMessage([{ type: 'text', text: 'oi', cache_control: {} }]))
  assert.deepEqual(stdin, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'oi' }] }
  })
})

test('claude: nomes das tools da ponte, binário e cota', () => {
  assert.equal(toClaudeToolName('read_file'), `${CLAUDE_TOOL_PREFIX}read_file`)
  assert.equal(toClaudeToolName('mcp__clearchat__x'), 'mcp__clearchat__x')
  assert.equal(fromClaudeToolName('mcp__clearchat__read_file'), 'read_file')
  assert.equal(fromClaudeToolName('Bash'), 'Bash')
  const have = new Set(['/home/u/.local/bin/claude'])
  assert.equal(
    findClaudeBinary({ PATH: '/usr/bin', HOME: '/home/u' }, 'linux', (p) => have.has(p)),
    '/home/u/.local/bin/claude'
  )
  assert.equal(
    findClaudeBinary({ PATH: '/usr/bin', HOME: '/x' }, 'linux', (p) => have.has(p)),
    null
  )
  const win = new Set(['C:\\bin/claude.exe'])
  assert.equal(
    findClaudeBinary({ Path: 'C:\\bin', USERPROFILE: 'C:\\u' }, 'win32', (p) => win.has(p)),
    'C:\\bin/claude.exe'
  )
  const r = parseRateLimit({
    rate_limit_info: {
      status: 'allowed_warning',
      rateLimitType: 'seven_day',
      utilization: 0.81,
      resetsAt: 1796544000,
      unifiedWindows: { five_hour: { utilization: 0.06, resetsAt: 1796114400, status: 'allowed' } }
    }
  })
  assert.equal(r?.utilization, 0.81)
  assert.equal(r?.windows?.five_hour.utilization, 0.06)
  assert.equal(parseRateLimit({}), null)
})
