// Motor Antigravity (plano-assinaturas.md §3): partes puras (agente customizado, MCP do workspace,
// histórico em texto, ambiente sem chave) e o turno ACP com o `agy` falso (e2e/fakes/fakeAgy.mjs) —
// nada aqui chama modelo.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/agy.test.ts
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  agentMarkdown,
  agyHost,
  closeAgyHosts,
  setAgyTrashStore,
  agyAccountKind,
  agyBridgeTools,
  agyEnv,
  fromAgyToolName,
  inputBlocks,
  mcpConfigJson,
  parseAgyModels,
  parseAgyUsage,
  runAgyTurn,
  splitTail,
  transcriptBlocks,
  type AgyTurnDeps
} from '../src/main/engines/antigravity.ts'
import { mcpBridge } from '../src/main/engines/bridge.ts'
import type { StreamAccumulator } from '../src/main/agent/llm.ts'
import type { ApiMessage } from '../src/shared/types.ts'

after(async () => {
  closeAgyHosts()
  await mcpBridge.close()
})

const FAKE = resolve('e2e/fakes/fakeAgy.mjs')

test('agy: agente customizado — o prompt do ClearChat, sem partes padrão, tools nativas nem herança', () => {
  const md = agentMarkdown('Você é o ClearChat.\n---\nlinha com traços')
  const [, front, ...body] = md.split(/^---$/m)
  assert.match(front, /name: clearchat/)
  assert.match(front, /excludeDefaultComponents: true/)
  assert.match(front, /inheritCustomizations: false/)
  assert.match(front, /tools: \[\]/)
  assert.match(body.join('---'), /Você é o ClearChat\./)
  const mcp = JSON.parse(
    mcpConfigJson({ url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer t' } }, [
      'read_file',
      'shell'
    ])
  )
  assert.deepEqual(mcp.mcpServers.clearchat.tools, {
    read_file: { eager: true },
    shell: { eager: true }
  })
  assert.equal(mcp.mcpServers.clearchat.serverUrl, 'http://127.0.0.1:9/mcp')
  assert.equal(mcp.mcpServers.clearchat.timeoutSeconds, -1)
  assert.deepEqual(JSON.parse(mcpConfigJson(null, [])), { mcpServers: {} })
  assert.equal(fromAgyToolName('mcp_clearchat_read_file'), 'read_file')
  const tools = agyBridgeTools({
    tools: [
      {
        type: 'function',
        function: { name: 'read_file', description: 'Lê', parameters: { type: 'object' } }
      }
    ]
  })
  assert.deepEqual(tools[0].meta, { 'antigravity/alwaysLoad': true })
})

test('agy: ambiente por lista — sem GEMINI_API_KEY/ADC (cobrança por token)', () => {
  const env = agyEnv({
    HOME: '/h',
    PATH: '/b',
    GEMINI_API_KEY: 'x',
    GOOGLE_API_KEY: 'y',
    AGY_ADC_AUTH: 'true',
    GOOGLE_APPLICATION_CREDENTIALS: '/c.json',
    LC_TIME: 'pt_BR'
  })
  for (const k of [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'AGY_ADC_AUTH',
    'GOOGLE_APPLICATION_CREDENTIALS'
  ])
    assert.ok(!(k in env), k)
  assert.equal(env.LC_TIME, 'pt_BR')
})

test('agy: histórico em texto visível (outros modelos) + a mensagem atual com a imagem', () => {
  const msgs: ApiMessage[] = [
    { role: 'user', content: 'oi' },
    {
      role: 'assistant',
      content: 'vou ler',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }
      ]
    },
    { role: 'tool', tool_call_id: 'c1', content: 'conteúdo A' },
    { role: 'assistant', content: 'pronto' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'e esta imagem?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
      ]
    }
  ]
  const { history, input } = splitTail(msgs)
  assert.equal(history.length, 4)
  assert.equal(input.length, 1)
  const t = transcriptBlocks(history)
  assert.equal(t[0].type, 'text')
  const text = (t[0] as { text: string }).text
  assert.match(text, /### Usuário\noi/)
  assert.match(text, /chamada de ferramenta read_file \{"path":"a"\}/)
  assert.match(text, /resultado \(c1\): conteúdo A/)
  assert.match(text, /### Assistente\npronto/)
  assert.deepEqual(inputBlocks(input), [
    { type: 'text', text: 'e esta imagem?' },
    { type: 'image', mimeType: 'image/png', data: 'AAAA' }
  ])
  assert.deepEqual(transcriptBlocks([]), [])
})

test('agy: modelos, cota e tipo da conta (sem gastar cota)', () => {
  assert.deepEqual(
    parseAgyModels(
      'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n'
    ),
    [{ id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }]
  )
  const q = parseAgyUsage(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { name: 'Weekly', window: 'weekly', remaining_fraction: 0.97, reset_time: 'x' }
              ]
            }
          ]
        }
      }
    })
  )
  assert.deepEqual(q, [
    { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', remaining: 0.97, resetTime: 'x' }
  ])
  assert.deepEqual(parseAgyUsage('lixo'), [])
  const home = mkdtempSync(join(tmpdir(), 'agy-home-'))
  assert.equal(agyAccountKind(home), 'unknown')
  const dir = join(home, '.gemini', 'antigravity-cli', 'cache')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'onboarding.json'), JSON.stringify({ consumerOnboardingComplete: true }))
  assert.equal(agyAccountKind(home), 'personal')
  writeFileSync(
    join(dir, 'onboarding.json'),
    JSON.stringify({ enterpriseOnboardingComplete: true })
  )
  assert.equal(agyAccountKind(home), 'business')
})

// ---------------- turno ACP com o `agy` falso ----------------

function setup(scenario: string): {
  home: string
  ws: string
  logs: () => Record<string, unknown>[]
} {
  const home = mkdtempSync(join(tmpdir(), 'agy-turn-'))
  const log = join(home, 'log.jsonl')
  writeFileSync(join(home, '.fake-agy.json'), JSON.stringify({ log, scenario }))
  return {
    home,
    ws: join(home, 'ws'),
    logs: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : []
  }
}

function deps(over: Partial<AgyTurnDeps> = {}): AgyTurnDeps & {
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
    onCommit: (a) => commits.push(structuredClone({ ...a })),
    runTool: async (id, name, args) => {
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

const body = (messages: ApiMessage[], withTools = true): Record<string, unknown> => ({
  model: 'gemini-4-hydrogen-high',
  messages: [{ role: 'system', content: 'Você é o ClearChat.' }, ...messages],
  ...(withTools
    ? {
        tools: [
          {
            type: 'function',
            function: {
              name: 'read_file',
              description: 'Lê',
              parameters: { type: 'object', properties: { path: { type: 'string' } } }
            }
          }
        ]
      }
    : {})
})

test('agy turno: sessão nova com o histórico em texto; o agente leva o system prompt', async () => {
  const s = setup('text')
  const d = deps()
  const r = await runAgyTurn(
    {
      spawn: { bin: FAKE, env: { HOME: s.home, PATH: process.env.PATH ?? '' }, cwd: s.ws },
      hostKey: 'host-1',
      body: body([
        { role: 'user', content: 'pergunta pro GPT' },
        { role: 'assistant', content: 'resposta do GPT' },
        { role: 'user', content: 'e agora?' }
      ]),
      model: 'gemini-4-hydrogen-high',
      effort: 'low',
      resume: null
    },
    d
  )
  assert.equal(r.kind, 'final')
  if (r.kind !== 'final') return
  assert.equal(r.text, 'olá do agy')
  assert.equal(r.sessionId, 'agy-sessao-2', 'a 1ª foi a do aquecimento (há tools)')
  const logs = s.logs()
  const p = logs.find((l) => l.prompt) as {
    prompt: { type: string; text?: string }[]
    agent: string
  }
  assert.match(p.prompt[0].text!, /resposta do GPT/, 'histórico em texto')
  assert.equal(p.prompt[p.prompt.length - 1].text, 'e agora?')
  assert.match(p.agent, /Você é o ClearChat\./)
  assert.ok(logs.some((l) => l.method === 'session/set_model'))
  assert.ok(
    logs.some(
      (l) =>
        l.method === 'session/set_config_option' &&
        (l.params as Record<string, unknown>).value === 'low'
    ),
    'esforço → thought_level'
  )
  const init = logs.find((l) => l.method === 'initialize') as { args: string[] }
  assert.ok(
    init.args.includes('--agent') && init.args.includes('--include-default-customizations=false')
  )
  assert.equal(d.commits.length, 1)
  assert.equal(d.commits[0].reasoning, 'pensando')
  assert.equal(d.commits[0].usage?.promptTokens, 400)
})

test('agy turno: retomada (session/load) manda só a mensagem nova e ignora a reprodução do histórico', async () => {
  const s = setup('text')
  const d = deps()
  const r = await runAgyTurn(
    {
      spawn: { bin: FAKE, env: { HOME: s.home, PATH: process.env.PATH ?? '' }, cwd: s.ws },
      hostKey: 'host-2',
      body: body([
        { role: 'user', content: 'oi' },
        { role: 'assistant', content: 'olá' },
        { role: 'user', content: 'de novo' }
      ]),
      model: '',
      resume: 'sessao-antiga'
    },
    d
  )
  assert.equal(r.kind, 'final')
  const p = s.logs().find((l) => l.prompt) as { prompt: { text?: string }[] }
  assert.deepEqual(
    p.prompt.map((b) => b.text),
    ['de novo']
  )
  assert.equal(d.commits.length, 1, 'a reprodução do histórico não vira mensagem')
  assert.equal(d.commits[0].content, 'olá do agy')
})

test('agy turno: tool pela ponte — permissão liberada, toolSummary fora, mensagem gravada antes', async () => {
  const s = setup('tool')
  const d = deps()
  const r = await runAgyTurn(
    {
      spawn: { bin: FAKE, env: { HOME: s.home, PATH: process.env.PATH ?? '' }, cwd: s.ws },
      hostKey: 'host-3',
      body: body([{ role: 'user', content: 'leia a.txt' }]),
      model: '',
      resume: null
    },
    d
  )
  assert.equal(r.kind, 'final')
  if (r.kind !== 'final') return
  assert.equal(r.text, 'li: conteúdo A')
  assert.deepEqual(d.tools, [{ id: 'call_1', name: 'read_file', args: '{"path":"a.txt"}' }])
  assert.equal(d.commits.length, 2)
  assert.equal(d.commits[0].content, 'Lendo o arquivo.')
  assert.deepEqual(
    d.commits[0].toolCalls.map((t) => [t.id, t.name, t.arguments]),
    [['call_1', 'read_file', '{"path":"a.txt"}']]
  )
  const logs = s.logs()
  assert.deepEqual((logs.find((l) => l.permission) as { permission: unknown }).permission, {
    outcome: { outcome: 'selected', optionId: 'allow' }
  })
  const b = logs.find((l) => l.bridgeTools) as { bridgeTools: string[]; eager: unknown }
  assert.deepEqual(b.bridgeTools, ['read_file'])
  assert.deepEqual(b.eager, { read_file: { eager: true } })
})

test('agy turno: erro legível; cancelar encerra; sem mensagem do usuário não roda', async () => {
  const e = setup('error')
  const r = await runAgyTurn(
    {
      spawn: { bin: FAKE, env: { HOME: e.home, PATH: process.env.PATH ?? '' }, cwd: e.ws },
      hostKey: 'host-4',
      body: body([{ role: 'user', content: 'oi' }], false),
      model: '',
      resume: null
    },
    deps()
  )
  assert.equal(r.kind, 'error')
  if (r.kind === 'error') assert.match(r.error, /cota do Antigravity/)

  const h = setup('hang')
  const ctrl = new AbortController()
  setTimeout(() => ctrl.abort(), 300)
  const r2 = await runAgyTurn(
    {
      spawn: { bin: FAKE, env: { HOME: h.home, PATH: process.env.PATH ?? '' }, cwd: h.ws },
      hostKey: 'host-5',
      body: body([{ role: 'user', content: 'oi' }], false),
      model: '',
      resume: null
    },
    deps({ signal: ctrl.signal })
  )
  assert.equal(r2.kind, 'aborted')

  const r3 = await runAgyTurn(
    {
      spawn: { bin: FAKE, env: { HOME: h.home, PATH: process.env.PATH ?? '' }, cwd: h.ws },
      hostKey: 'host-6',
      body: body([{ role: 'assistant', content: 'x' }], false),
      model: '',
      resume: null
    },
    deps()
  )
  assert.equal(r3.kind, 'error')
})

test('agy host: aquece uma vez, reaproveita o processo e reinicia se o prompt mudar (a conversa do aquecimento é apagada na subida seguinte)', async () => {
  const s = setup('tool')
  let trashed: string[] = []
  setAgyTrashStore({ load: () => trashed, save: (v) => (trashed = v) })
  const run = (sys: string): ReturnType<typeof runAgyTurn> =>
    runAgyTurn(
      {
        spawn: { bin: FAKE, env: { HOME: s.home, PATH: process.env.PATH ?? '' }, cwd: s.ws },
        hostKey: 'host-reuso',
        body: {
          ...body([{ role: 'user', content: 'leia a.txt' }]),
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: 'leia a.txt' }
          ]
        },
        model: '',
        resume: null
      },
      deps()
    )
  assert.equal((await run('prompt A')).kind, 'final')
  assert.equal((await run('prompt A')).kind, 'final')
  const host = agyHost('host-reuso')
  assert.equal(host.warmups, 1, 'o mesmo processo nos dois turnos')
  const logs = s.logs()
  assert.equal(logs.filter((l) => l.method === 'initialize').length, 1)
  assert.equal(logs.filter((l) => l.warmup).length, 1)
  assert.ok(logs.some((l) => l.method === 'session/close'))
  assert.ok(!s.logs().some((l) => l.conversations), 'nada apagado com o processo aberto')
  assert.equal((await run('prompt B')).kind, 'final')
  assert.equal(host.warmups, 2, 'prompt mudou: processo novo')
  // a conversa do 1º aquecimento sai da lista do agy quando o processo novo sobe
  await new Promise((r) => setTimeout(r, 500))
  const clean = s.logs().find((l) => Array.isArray(l.conversations)) as { conversations: string[] }
  assert.deepEqual(clean.conversations, ['clean', 'agy-sessao-1', '--yes'])
  assert.equal(s.logs().filter((l) => l.method === 'initialize').length, 2)
})

test('agy: tool compacta aceita campos extras; chamada recusada pelo agy vira resultado com erro e a resposta seguinte é outra mensagem', async () => {
  const tools = agyBridgeTools({
    tools: [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Lê',
          parameters: { type: 'object', properties: {} }
        }
      },
      {
        type: 'function',
        function: {
          name: 'shell',
          description: 'x',
          parameters: {
            type: 'object',
            properties: { cmd: { type: 'string' } },
            additionalProperties: false
          }
        }
      }
    ]
  })
  assert.equal(
    tools[0].inputSchema.additionalProperties,
    true,
    'compacta: aceita os argumentos reais'
  )
  assert.equal(tools[1].inputSchema.additionalProperties, false, 'completa: como veio')

  const s = setup('toolfail')
  const errors: [string, string, string, boolean][] = []
  const d = deps({ onToolResult: (id, name, e, err) => errors.push([id, name, e, err]) })
  const r = await runAgyTurn(
    {
      spawn: { bin: FAKE, env: { HOME: s.home, PATH: process.env.PATH ?? '' }, cwd: s.ws },
      hostKey: 'host-toolfail',
      body: body([{ role: 'user', content: 'leia a.txt' }]),
      model: '',
      resume: null
    },
    d
  )
  assert.equal(r.kind, 'final')
  assert.equal(d.commits.length, 2)
  assert.deepEqual(
    d.commits[0].toolCalls.map((t) => t.id),
    ['call_x']
  )
  assert.equal(d.commits[1].content, 'Não consegui ler.')
  assert.deepEqual(errors, [
    ['call_x', 'read_file', "Erro: additional properties 'path' not allowed", true]
  ])
})
