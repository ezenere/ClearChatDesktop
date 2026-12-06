// Motores de assinatura (plano-assinaturas.md): ponte MCP (tools do ClearChat por HTTP local) e o
// núcleo do motor Claude Code (ambiente sem chaves de API, argumentos, sessão importada, processo).
// Nada aqui chama modelo: o `claude` dos testes é um falso (e2e/fakes/fakeClaude.mjs).
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/engines.test.ts
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { McpBridge } from '../src/main/engines/bridge.ts'
import type { EngineQuota, EngineQuotaWindow } from '../src/shared/types.ts'
import {
  BRIDGE_TOOL_TIMEOUT_MS,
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
import { mkdtempSync, readFileSync, readdirSync, existsSync as fsExists } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join as pjoin, resolve as presolve } from 'node:path'
import { claudeInfo, claudeProjectsDir } from '../src/main/engines/claudeCode.ts'
import { runClaudeTurn, type ClaudeTurnDeps } from '../src/main/engines/claudeTurn.ts'
import type { StreamAccumulator } from '../src/main/agent/llm.ts'
import { mcpBridge } from '../src/main/engines/bridge.ts'

after(() => mcpBridge.close())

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

for (const era of ['modern', 'legacy'] as const)
  test(`ponte MCP (${era}): chamada longa abre a resposta na hora; cliente que desiste cancela a tool`, async () => {
    // o Claude Code corta a tools/call sem cabeçalhos em 60 s — e uma aprovação/ask_user espera o
    // usuário. Aqui: cabeçalhos antes do fim da tool; e conexão cortada → `signal` da tool abortado
    const bridge = new McpBridge()
    let started = 0
    let abortedAfter = -1
    const reg = await bridge.register({
      tools: () => [{ name: 'espera', description: 'x', inputSchema: { type: 'object' } }],
      call: (_c, signal) =>
        new Promise((resolve) => {
          started = Date.now()
          let done = false
          // (o SDK também aborta o signal depois da resposta, como limpeza — só conta antes do fim)
          signal.addEventListener('abort', () => {
            if (!done) abortedAfter = Date.now() - started
          })
          setTimeout(() => {
            done = true
            resolve({ content: [{ type: 'text', text: 'respondido' }] })
          }, 1500)
        })
    })
    try {
      let call: { headers: Record<string, string>; body: string } | null = null
      let headersAt = -1
      const spy: typeof fetch = async (url, init) => {
        const body = typeof init?.body === 'string' ? init.body : ''
        if (!body.includes('"tools/call"')) return fetch(url, init)
        const headers: Record<string, string> = {}
        new Headers(init?.headers).forEach((v, k) => (headers[k] = v))
        call = { headers, body }
        const t = Date.now()
        const r = await fetch(url, init)
        headersAt = Date.now() - t
        return r
      }
      const client = new Client({ name: 'teste', version: '1' }, {
        versionNegotiation: era === 'modern' ? { mode: { pin: '2026-07-28' } } : { mode: 'legacy' }
      } as ConstructorParameters<typeof Client>[1])
      await client.connect(
        new StreamableHTTPClientTransport(new URL(reg.url), {
          requestInit: { headers: reg.headers },
          fetch: spy
        })
      )
      const r = await client.callTool({ name: 'espera', arguments: {} })
      assert.deepEqual(r.content, [{ type: 'text', text: 'respondido' }])
      assert.ok(headersAt >= 0 && headersAt < 1000, `cabeçalhos em ${headersAt} ms`)
      assert.equal(abortedAfter, -1, 'chamada que terminou normalmente não é cancelada')
      await client.close()

      // a mesma chamada, mas o cliente fecha a conexão no meio (como o CLI ao estourar o tempo)
      const c = call!
      await new Promise<void>((resolve) => {
        const u = new URL(reg.url)
        const rq = httpRequest(
          {
            host: u.hostname,
            port: u.port,
            path: u.pathname,
            method: 'POST',
            headers: { ...c.headers, 'content-length': Buffer.byteLength(c.body) }
          },
          (res) => {
            assert.equal(res.headers['content-type'], 'text/event-stream')
            res.on('data', () => {})
            res.on('error', () => {})
            setTimeout(() => {
              rq.destroy()
              resolve()
            }, 200)
          }
        )
        rq.on('error', () => {})
        rq.end(c.body)
      })
      for (let i = 0; i < 50 && abortedAfter < 0; i++) await new Promise((r) => setTimeout(r, 20))
      assert.ok(abortedAfter >= 0 && abortedAfter < 1000, `tool cancelada em ${abortedAfter} ms`)
    } finally {
      reg.dispose()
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
  assert.equal(after('--allowedTools'), 'mcp__tools')
  assert.deepEqual(JSON.parse(after('--settings')), { autoCompactEnabled: false })
  const mcp = JSON.parse(after('--mcp-config'))
  assert.deepEqual(mcp.mcpServers.tools, {
    type: 'http',
    url: 'http://127.0.0.1:1/mcp',
    headers: { Authorization: 'Bearer t' },
    // sem isso o CLI corta a chamada em 60 s (ask_user/aprovação esperando o usuário)
    timeout: BRIDGE_TOOL_TIMEOUT_MS
  })
  assert.ok(a.includes('--strict-mcp-config') && a.includes('--include-partial-messages'))
  const withRead = claudeArgs({
    model: 'opus',
    systemPromptFile: '/s',
    mcp: { url: 'http://127.0.0.1:1/mcp', headers: {} },
    read: {
      projectsDir: '/home/u/.claude/projects/-w',
      dirs: ['/raiz/do/chat', '/saidas', '/logs/chat_1-*.log']
    }
  })
  assert.equal(withRead[withRead.indexOf('--tools') + 1], 'Read', 'só a Read nativa')
  const rulesAt = withRead.lastIndexOf('--allowedTools')
  assert.deepEqual(withRead.slice(rulesAt + 1, rulesAt + 5), [
    'Read(//raiz/do/chat/**)',
    'Read(//saidas/**)',
    'Read(//logs/chat_1-*.log)',
    'Read(//home/u/.claude/projects/-w/*/tool-results/**)'
  ])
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
  assert.equal(lines[1].message.content[1].name, 'mcp__tools__read_file')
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
  assert.equal(toClaudeToolName('mcp__tools__x'), 'mcp__tools__x')
  assert.equal(fromClaudeToolName('mcp__tools__read_file'), 'read_file')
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

// ---------------- turno do motor com o `claude` falso ----------------

const FAKE = presolve('e2e/fakes/fakeClaude.mjs')

function setup(scenario = 'text'): {
  dir: string
  env: Record<string, string>
  logs: () => Record<string, unknown>[]
} {
  const dir = mkdtempSync(pjoin(tmpdir(), 'cc-engine-'))
  const log = pjoin(dir, 'log.jsonl')
  const env = {
    HOME: dir,
    PATH: process.env.PATH ?? '',
    CLAUDE_CONFIG_DIR: pjoin(dir, 'claude-config'),
    FAKE_CLAUDE_LOG: log,
    FAKE_CLAUDE_SCENARIO: scenario,
    NODE_PATH: presolve('node_modules')
  }
  return {
    dir,
    env,
    logs: () =>
      fsExists(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : []
  }
}

function deps(over: Partial<ClaudeTurnDeps> = {}): ClaudeTurnDeps & {
  commits: StreamAccumulator[]
  tools: { id: string; name: string; args: string }[]
} {
  const commits: StreamAccumulator[] = []
  const tools: { id: string; name: string; args: string }[] = []
  return {
    commits,
    tools,
    signal: new AbortController().signal,
    onDraft: () => {},
    onCommit: (acc) => commits.push(structuredClone({ ...acc })),
    runTool: async (id, name, args) => {
      // a tool só roda depois da mensagem que a contém estar gravada
      assert.ok(
        commits.some((c) => c.toolCalls.some((t) => t.id === id)),
        'mensagem gravada antes'
      )
      tools.push({ id, name, args })
      return { content: [{ type: 'text', text: 'conteúdo A' }] }
    },
    ...over
  }
}

const body = (messages: unknown[], tools = true): Record<string, unknown> => ({
  model: 'haiku',
  system: [{ type: 'text', text: 'Você é o ClearChat.' }],
  messages,
  ...(tools
    ? {
        tools: [
          {
            name: 'read_file',
            description: 'Lê',
            input_schema: { type: 'object', properties: { path: { type: 'string' } } },
            cache_control: { type: 'ephemeral' }
          }
        ]
      }
    : {})
})

test('turno: importa o histórico (outro provedor) na sessão do Claude Code e manda só a última mensagem', async () => {
  const s = setup('text')
  const d = deps()
  const r = await runClaudeTurn(
    {
      bin: FAKE,
      env: s.env,
      cwd: pjoin(s.dir, 'work'),
      version: '9.9.9',
      model: 'haiku',
      effort: 'low',
      resume: null,
      body: body([
        { role: 'user', content: [{ type: 'text', text: 'oi' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_gpt', name: 'read_file', input: { path: 'x' } }]
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_gpt', content: 'X' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'resposta do GPT' }] },
        { role: 'user', content: [{ type: 'text', text: 'e agora?' }] }
      ])
    },
    d
  )
  assert.equal(r.kind, 'final')
  if (r.kind !== 'final') return
  assert.equal(r.text, 'olá do fake')
  const run = s.logs()[0] as {
    args: string[]
    stdin: { message: { content: unknown } }
    env: string[]
  }
  const resume = run.args[run.args.indexOf('--resume') + 1]
  assert.equal(r.sessionId, resume)
  const file = pjoin(claudeProjectsDir(pjoin(s.dir, 'work'), s.env), `${resume}.jsonl`)
  const lines = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  assert.equal(lines.length, 4, 'o histórico sem a última mensagem')
  assert.equal(lines[1].message.content[0].name, 'mcp__tools__read_file')
  assert.deepEqual(run.stdin.message.content, [{ type: 'text', text: 'e agora?' }])
  assert.equal(run.args[run.args.indexOf('--effort') + 1], 'low')
  assert.ok(!run.env.includes('ANTHROPIC_API_KEY'))
  // o arquivo do system prompt é apagado no fim
  assert.deepEqual(readdirSync(pjoin(s.dir, 'work', '.prompts')), [])
  assert.equal(d.commits.length, 1)
  assert.equal(d.commits[0].content, 'olá do fake')
})

test('turno: 1ª mensagem (sem histórico) abre sessão nova com --session-id; cursor válido retoma', async () => {
  const s = setup('text')
  const r1 = await runClaudeTurn(
    {
      bin: FAKE,
      env: s.env,
      cwd: pjoin(s.dir, 'work'),
      version: '9',
      model: 'haiku',
      resume: null,
      body: body([{ role: 'user', content: [{ type: 'text', text: 'oi' }] }], false)
    },
    deps()
  )
  assert.equal(r1.kind, 'final')
  const a1 = (s.logs()[0] as { args: string[] }).args
  assert.ok(a1.includes('--session-id') && !a1.includes('--resume'))
  assert.ok(!a1.includes('--mcp-config'), 'sem tools: sem ponte')
  const r2 = await runClaudeTurn(
    {
      bin: FAKE,
      env: s.env,
      cwd: pjoin(s.dir, 'work'),
      version: '9',
      model: 'haiku',
      resume: 'sessao-nativa',
      body: body([
        { role: 'user', content: [{ type: 'text', text: 'oi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'olá' }] },
        { role: 'user', content: [{ type: 'text', text: 'de novo' }] }
      ])
    },
    deps()
  )
  assert.equal(r2.kind, 'final')
  const a2 = (s.logs()[1] as { args: string[] }).args
  assert.equal(a2[a2.indexOf('--resume') + 1], 'sessao-nativa')
  assert.ok(!fsExists(claudeProjectsDir(pjoin(s.dir, 'work'), s.env)), 'retomada não reescreve')
})

test('turno: tool pela ponte — espera a mensagem gravada, roda no runTool e o resultado volta ao motor', async () => {
  const s = setup('tool')
  const d = deps()
  const limits: unknown[] = []
  d.onRateLimit = (x) => limits.push(x)
  const r = await runClaudeTurn(
    {
      bin: FAKE,
      env: s.env,
      cwd: pjoin(s.dir, 'work'),
      version: '9',
      model: 'haiku',
      resume: null,
      body: body([{ role: 'user', content: [{ type: 'text', text: 'leia a.txt' }] }])
    },
    d
  )
  assert.equal(r.kind, 'final')
  if (r.kind !== 'final') return
  assert.equal(r.text, 'li: conteúdo A')
  assert.deepEqual(d.tools, [{ id: 'toolu_A', name: 'read_file', args: '{"path":"a.txt"}' }])
  assert.equal(d.commits.length, 2)
  assert.equal(d.commits[0].toolCalls[0].name, 'read_file', 'sem o prefixo da ponte')
  assert.equal(d.commits[0].toolCalls[0].arguments, '{"path":"a.txt"}')
  const bridgeLog = s.logs().find((l) => 'bridgeTools' in l) as { bridgeTools: string[] }
  assert.deepEqual(bridgeLog.bridgeTools, ['read_file'])
  assert.equal(limits.length, 1)
})

test('turno: erro do Claude Code vira mensagem legível; cancelar mata o processo', async () => {
  const s = setup('error')
  const r = await runClaudeTurn(
    {
      bin: FAKE,
      env: s.env,
      cwd: pjoin(s.dir, 'work'),
      version: '9',
      model: 'haiku',
      resume: null,
      body: body([{ role: 'user', content: [{ type: 'text', text: 'oi' }] }], false)
    },
    deps()
  )
  assert.equal(r.kind, 'error')
  if (r.kind === 'error') assert.match(r.error, /Limite da assinatura Claude/)

  const h = setup('hang')
  const ctrl = new AbortController()
  setTimeout(() => ctrl.abort(), 300)
  const r2 = await runClaudeTurn(
    {
      bin: FAKE,
      env: h.env,
      cwd: pjoin(h.dir, 'work'),
      version: '9',
      model: 'haiku',
      resume: null,
      body: body([{ role: 'user', content: [{ type: 'text', text: 'oi' }] }], false)
    },
    deps({ signal: ctrl.signal })
  )
  assert.equal(r2.kind, 'aborted')

  const bad = await runClaudeTurn(
    {
      bin: FAKE,
      env: s.env,
      cwd: pjoin(s.dir, 'work'),
      version: '9',
      model: 'haiku',
      resume: null,
      body: body([{ role: 'assistant', content: [{ type: 'text', text: 'x' }] }], false)
    },
    deps()
  )
  assert.equal(bad.kind, 'error', 'sem mensagem do usuário no fim: nada a enviar')
})

test('claude: initialize — modelos e conta sem chamar modelo (o e-mail não sai)', async () => {
  const s = setup('text')
  const info = await claudeInfo({ bin: FAKE, env: s.env, cwd: s.dir })
  assert.equal(info.version, '9.9.9')
  assert.equal(info.loggedIn, true)
  assert.equal(info.apiProvider, 'firstParty')
  assert.equal(info.subscriptionType, 'max')
  assert.deepEqual(
    info.models.map((m) => m.value),
    ['default', 'haiku']
  )
  assert.deepEqual(info.models[1].supportedEffortLevels, ['low', 'high'])
  assert.ok(!JSON.stringify(info).includes('@'))
  await assert.rejects(
    claudeInfo({ bin: pjoin(s.dir, 'nao-existe'), env: s.env, cwd: s.dir }),
    /não foi encontrado/
  )
})

test('turno: tool NATIVA do Claude Code (o Read de um PDF salvo) — o resultado entra no histórico como nota', async () => {
  const s = setup('builtin')
  const results: [string, string, string, boolean][] = []
  const d = deps({ onToolResult: (id, name, text, err) => results.push([id, name, text, err]) })
  const r = await runClaudeTurn(
    {
      bin: FAKE,
      env: s.env,
      cwd: pjoin(s.dir, 'work'),
      version: '9',
      model: 'haiku',
      resume: null,
      body: body([{ role: 'user', content: [{ type: 'text', text: 'leia o pdf' }] }])
    },
    d
  )
  assert.equal(r.kind, 'final')
  assert.equal(d.commits[0].toolCalls[0].name, 'Read')
  assert.equal(results.length, 1)
  assert.equal(results[0][0], 'toolu_R')
  assert.equal(results[0][1], 'Read')
  assert.match(results[0][2], /documento aberto pelo Read do Claude Code/)
  assert.equal(results[0][3], false)
  assert.equal(d.tools.length, 0, 'não passou pela ponte')
})

test('cota: leitura vazia não apaga a anterior (chip sumia ao clicar); tenta de novo; cache', async () => {
  // 2026-12-06: o get_usage pode vir com `rate_limits: null` (o CLI ainda não leu o uso) — antes
  // isso era publicado por cima da leitura boa e o chip sumia até o próximo turno
  const { createQuotaCache } = await import('../src/main/engines/quotaCache.ts')
  const w = (id: string, usedPercent: number): EngineQuotaWindow => ({ id, label: id, usedPercent })
  const emitted: EngineQuota[] = []
  const answers: (EngineQuotaWindow[] | null | Error)[] = []
  let reads = 0
  let clock = 1000
  const q = createQuotaCache({
    read: async () => {
      reads++
      const a = answers.shift()
      if (a instanceof Error) throw a
      return a === undefined ? [] : a
    },
    emit: (x) => emitted.push(x),
    retryMs: 0,
    now: () => clock
  })
  // 1ª: vazia, depois boa (a nova tentativa acha)
  answers.push([], [w('seven_day', 70)])
  const first = await q.get('claude-code')
  assert.equal(reads, 2)
  assert.deepEqual(
    first?.windows.map((x) => x.id),
    ['seven_day']
  )
  assert.equal(emitted.length, 1)
  // cache (2 min): não relê
  clock += 60_000
  assert.equal(await q.get('claude-code'), first)
  assert.equal(reads, 2)
  // clique (force): duas leituras vazias → fica a anterior, nada vazio é emitido
  answers.push([], [])
  const kept = await q.get('claude-code', true)
  assert.equal(kept, first)
  assert.equal(reads, 4)
  assert.equal(emitted.length, 1)
  assert.ok(emitted.every((x) => x.windows.length > 0))
  // indisponível (null): sem nova tentativa; erro → a anterior
  answers.push(null)
  assert.equal(await q.get('claude-code', true), first)
  assert.equal(reads, 5)
  answers.push(new Error('o Claude Code não respondeu a tempo'))
  assert.equal(await q.get('claude-code', true), first)
  // aviso de turno: vazio ignorado; com janelas vale e é o que o próximo pedido devolve
  q.note('claude-code', [])
  assert.equal(emitted.length, 1)
  clock += 1
  q.note('claude-code', [w('seven_day', 71)])
  assert.equal(emitted.length, 2)
  answers.push([])
  assert.equal((await q.get('claude-code', true))?.windows[0].usedPercent, 71)
  // pedidos simultâneos dividem uma leitura
  answers.push([w('five_hour', 5)])
  const before = reads
  const [a, b] = await Promise.all([q.get('antigravity'), q.get('antigravity')])
  assert.equal(a, b)
  assert.equal(reads - before, 1)
  // sem nada nunca lido → null
  answers.push(null)
  const fresh = createQuotaCache({
    read: async () => null,
    emit: () => assert.fail('emitiu'),
    retryMs: 0
  })
  assert.equal(await fresh.get('claude-code'), null)
})

test('cota: get_usage do Claude (formato do servidor e limits[]), aviso do turno e /usage do agy', async () => {
  const { parseClaudeUsage, rateLimitWindows } = await import('../src/main/engines/claudeCode.ts')
  const { agyWindows } = await import('../src/main/engines/antigravity.ts')
  const raw = parseClaudeUsage({
    rate_limits: {
      five_hour: { utilization: 59, resets_at: '2026-12-01T08:40:00.470461+00:00' },
      seven_day: { utilization: 88, resets_at: '2026-12-06T08:00:00+00:00' },
      seven_day_opus: null,
      extra_usage: { is_enabled: false, utilization: null }
    }
  })
  assert.deepEqual(
    raw.map((w) => [w.id, w.label, w.usedPercent]),
    [
      ['five_hour', '5 h', 59],
      ['seven_day', 'semana', 88]
    ]
  )
  assert.equal(raw[0].resetsAt, Date.parse('2026-12-01T08:40:00.470461+00:00'))
  const sdk = parseClaudeUsage({
    rate_limits: { limits: [{ kind: 'weekly_all', group: 'weekly', percent: 40, resets_at: null }] }
  })
  assert.deepEqual(sdk, [{ id: 'weekly_all', label: 'semana', usedPercent: 40 }])
  // CLI 2.1.337: linha com escopo (o modelo) → rótulo em português com o nome; ids distintos
  const scoped = parseClaudeUsage({
    rate_limits_available: true,
    rate_limits: {
      limits: [
        { kind: 'weekly_all', group: 'weekly', percent: 70, scope: null },
        {
          kind: 'weekly_scoped',
          group: 'weekly',
          percent: 30,
          scope: { model: { id: null, display_name: 'Fable' }, surface: null }
        },
        {
          kind: 'weekly_scoped',
          group: 'weekly',
          percent: 10,
          scope: { model: { display_name: 'Fable' } }
        }
      ]
    }
  })
  assert.deepEqual(
    scoped.map((w) => [w.id, w.label, w.usedPercent]),
    [
      ['weekly_all', 'semana', 70],
      ['weekly_scoped:Fable', 'semana (Fable)', 30],
      ['weekly_scoped:Fable:2', 'semana (Fable)', 10]
    ]
  )
  // ainda sem a leitura do uso (ou conta sem limites de plano): nenhuma janela
  assert.deepEqual(
    parseClaudeUsage({
      rate_limits_available: true,
      rate_limits: null,
      session: { total_cost_usd: 0 }
    }),
    []
  )
  const ev = rateLimitWindows({
    windows: {
      five_hour: { utilization: 0.061, resetsAt: 1796114400 },
      seven_day: { utilization: 0.81 }
    }
  })
  assert.deepEqual(
    ev.map((w) => [w.label, w.usedPercent, w.resetsAt]),
    [
      ['5 h', 6.1, 1796114400000],
      ['semana', 81, undefined]
    ]
  )
  assert.deepEqual(
    agyWindows([
      {
        bucket: 'Weekly Limit Remaining',
        window: 'weekly',
        remaining: 0.977,
        resetTime: '2026-12-08T05:33:04Z'
      }
    ]),
    [
      {
        id: 'weekly-0',
        label: 'semana',
        usedPercent: 2.3,
        resetsAt: Date.parse('2026-12-08T05:33:04Z')
      }
    ]
  )
})

test('nada que os motores mostram ao modelo revela o app (só o prompt do usuário pode dizer)', async () => {
  const { agentMarkdown, mcpConfigJson, transcriptBlocks } =
    await import('../src/main/engines/antigravity.ts')
  const { agySteps } = await import('../src/main/engines/agyImport.ts')
  const seen = [
    agentMarkdown('PROMPT DO USUÁRIO'),
    mcpConfigJson({ url: 'http://127.0.0.1:1/mcp', headers: {} }, ['read_file']),
    JSON.stringify(
      claudeArgs({
        model: 'haiku',
        systemPromptFile: '/s',
        mcp: { url: 'http://127.0.0.1:1/mcp', headers: {} }
      })
    ),
    JSON.stringify(transcriptBlocks([{ role: 'user', content: 'oi' }])),
    claudeSessionLines({
      sessionId: 's',
      cwd: '/w',
      version: '1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'oi' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'c', name: 'read_file', input: {} }]
        }
      ]
    }),
    agySteps([
      { role: 'user', content: 'oi' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c', type: 'function', function: { name: 'read_file', arguments: '{}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'c', content: 'x' }
    ])
      .map((s) => s.payload.toString('latin1'))
      .join('|')
  ].join('\n')
  assert.ok(!/clear\s*chat/i.test(seen), 'nome do app no que vai ao modelo')
})

test('cursor: com a marca do agente, retomar exige o mesmo agente', async () => {
  const { canResume } = await import('../src/main/engines/cursor.ts')
  const sent = [
    { id: 'a', message: { role: 'assistant' } },
    { id: 'u', message: { role: 'user' } }
  ]
  const c = {
    engine: 'antigravity' as const,
    nativeSessionId: 'n',
    lastMessageId: 'a',
    promptHash: 'h1'
  }
  assert.equal(canResume(sent, c, 'antigravity', 'h1'), true)
  assert.equal(canResume(sent, c, 'antigravity', 'h2'), false, 'agente mudou')
  assert.equal(
    canResume(sent, { ...c, promptHash: undefined }, 'antigravity', 'h1'),
    false,
    'cursor antigo sem marca'
  )
  assert.equal(
    canResume(sent, { ...c, engine: 'claude-code' }, 'claude-code'),
    true,
    'Claude: sem marca (o prompt vai a cada turno)'
  )
})
