// Ambiente do host no controle remoto (protocolo 1.28.0, §8.6 "Ambiente do host"): validação do que
// chega do host, corte da lista de modelos no teto e a dedução pela plataforma (src/shared/hostEnv.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  fitModelsList,
  HOST_ENV_KINDS,
  inferHostEnv,
  isMobilePlatform,
  listableHere,
  parseChatRoot,
  parseHostDirs,
  parseHostEnv,
  parseModelInfo,
  parseModelsList
} from '../src/shared/hostEnv.ts'

const fullEnv = {
  sv: 1,
  status: 'accepted',
  device: {
    client: 'desktop',
    platform: 'windows',
    os: 'Windows 10.0.26200 (x64)',
    appVersion: '0.16.0',
    protocol: '1.28.0'
  },
  home: 'C:\\Users\\Eduardo',
  root: { cwd: 'C:\\Users\\Eduardo\\proj', confine: true },
  shell: { name: 'bash', version: '5.2.37', os: 'Windows', flavor: 'git-bash', extra: 1 },
  bwrap: false,
  providers: [
    { id: 'p-cc', available: true },
    { id: 'p-agy', available: false, reason: 'Antigravity não está instalado no PC' },
    { id: '' },
    'lixo'
  ],
  skills: [{ name: 'pdf', description: 'PDFs', origin: 'usuário', enabled: false }, { name: 7 }],
  mcp: [
    { id: 'm1', state: 'needs_login' },
    { id: 'm2', state: 'quebrado' }
  ],
  quota: [
    {
      kind: 'claude-code',
      windows: [{ id: 'session', label: 'Sessão', usedPercent: 140, resetsAt: 5 }],
      at: 9
    },
    { kind: 'openai', windows: [], at: 1 }
  ],
  toolSearch: { mode: 'native-anthropic', reason: 'x' },
  contextWindow: 200000
}

test('host.env: kinds, validação completa e campos inválidos descartados', () => {
  assert.deepEqual([...HOST_ENV_KINDS], ['host.env', 'models.list', 'fs.dirs', 'chat.root'])
  const e = parseHostEnv(fullEnv)!
  assert.equal(e.source, 'host')
  assert.deepEqual(e.device, {
    client: 'desktop',
    platform: 'windows',
    os: 'Windows 10.0.26200 (x64)',
    appVersion: '0.16.0',
    protocol: '1.28.0'
  })
  assert.deepEqual(e.root, { cwd: 'C:\\Users\\Eduardo\\proj', confine: true })
  assert.deepEqual(e.shell, { name: 'bash', version: '5.2.37', os: 'Windows', flavor: 'git-bash' })
  assert.deepEqual(e.providers, [
    { id: 'p-cc', available: true },
    { id: 'p-agy', available: false, reason: 'Antigravity não está instalado no PC' }
  ])
  assert.deepEqual(e.skills, [
    { name: 'pdf', description: 'PDFs', origin: 'usuário', enabled: false }
  ])
  assert.deepEqual(e.mcp, [{ id: 'm1', state: 'needs_login' }])
  assert.equal(e.quota.length, 1)
  assert.equal(e.quota[0].windows[0].usedPercent, 100)
  assert.deepEqual(e.toolSearch, { mode: 'native-anthropic', reason: 'x' })
  assert.equal(e.contextWindow, 200000)
  // sem device/plataforma válida → null; o resto cai nos padrões
  assert.equal(parseHostEnv({}), null)
  assert.equal(parseHostEnv({ device: { platform: 'beos' } }), null)
  // 'off' = tools completas, sem compactar
  assert.deepEqual(
    parseHostEnv({ device: { platform: 'linux' }, toolSearch: { mode: 'off' } })!.toolSearch,
    { mode: 'off' }
  )
  assert.equal(
    parseHostEnv({ device: { platform: 'linux' }, toolSearch: { mode: 'x' } })!.toolSearch,
    null
  )
  const min = parseHostEnv({ device: { platform: 'linux' }, root: { cwd: '' }, contextWindow: -1 })!
  assert.equal(min.root, null)
  assert.equal(min.shell, null)
  assert.equal(min.contextWindow, null)
  assert.deepEqual([min.providers, min.skills, min.mcp, min.quota], [[], [], [], []])
})

test('models.list: ModelInfo só com os campos conhecidos e tipos certos', () => {
  const m = parseModelInfo({
    id: 'claude-opus-5-5',
    name: 'Opus 5.5',
    contextLength: 200000,
    maxOutputTokens: 0,
    promptPrice: 0.000015,
    supportsTools: true,
    inputModalities: ['text', 'image', 3],
    supportedParams: ['max_tokens', 'reasoning_effort'],
    reasoning: { efforts: ['low', 'xyz', 'high'], defaultEffort: 'high', mandatory: false },
    secret: 'x'
  })!
  assert.deepEqual(m, {
    id: 'claude-opus-5-5',
    name: 'Opus 5.5',
    contextLength: 200000,
    promptPrice: 0.000015,
    supportsTools: true,
    inputModalities: ['text', 'image'],
    supportedParams: ['max_tokens', 'reasoning_effort'],
    reasoning: { efforts: ['low', 'high'], defaultEffort: 'high', mandatory: false }
  })
  assert.deepEqual(parseModelInfo({ id: 'x', reasoning: { efforts: null } })?.reasoning, {
    efforts: null
  })
  assert.equal(parseModelInfo({ name: 'sem id' }), null)
  const l = parseModelsList({
    providerId: 'p',
    fetchedAt: 3,
    truncated: true,
    models: [{ id: 'a' }, { nope: 1 }]
  })!
  assert.deepEqual(l, { providerId: 'p', fetchedAt: 3, truncated: true, models: [{ id: 'a' }] })
  assert.equal(parseModelsList({ providerId: 'p' }), null)
})

test('models.list no host: corta o fim para caber no teto, mantendo a ordem', () => {
  const models = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, name: 'x'.repeat(80) }))
  const all = fitModelsList(models)
  assert.equal(all.truncated, false)
  assert.equal(all.models.length, 10)
  const cut = fitModelsList(models, 200 + 3 * 120)
  assert.equal(cut.truncated, true)
  assert.deepEqual(
    cut.models.map((m) => m.id),
    ['m0', 'm1', 'm2']
  )
})

test('fs.dirs e chat.root: validação', () => {
  const d = parseHostDirs({
    dir: '/home/u',
    parent: '/home',
    home: '/home/u',
    truncated: false,
    entries: [{ name: 'proj' }, { name: '.config', hidden: true }, { name: 'a/b' }, { name: '' }]
  })!
  assert.deepEqual(d.entries, [{ name: 'proj' }, { name: '.config', hidden: true }])
  assert.equal(parseHostDirs({ dir: '/', parent: '', entries: [] })!.parent, null)
  assert.equal(parseHostDirs({ entries: [] }), null)
  assert.deepEqual(parseChatRoot({ cwd: 'C:\\x' }), { cwd: 'C:\\x' })
  assert.equal(parseChatRoot({ cwd: '' }), null)
})

test('dedução pela plataforma: host celular sem assinaturas do computador; computador antigo libera', () => {
  const providers = [
    { id: 'or', kind: 'openrouter' },
    { id: 'cc', kind: 'claude-code' },
    { id: 'gpt', kind: 'chatgpt' }
  ]
  assert.equal(isMobilePlatform('android'), true)
  assert.equal(isMobilePlatform('windows'), false)
  const phone = inferHostEnv('android', providers)
  assert.equal(phone.source, 'inferred')
  assert.equal(phone.device.client, 'mobile')
  assert.equal(phone.root, null)
  assert.deepEqual(
    phone.providers.map((p) => [p.id, p.available]),
    [
      ['or', true],
      ['cc', false],
      ['gpt', false]
    ]
  )
  assert.match(phone.providers[1].reason!, /celular/)
  const pc = inferHostEnv('linux', providers)
  assert.equal(pc.device.client, 'desktop')
  assert.ok(pc.providers.every((p) => p.available))
  assert.equal(inferHostEnv(null, []).device.platform, 'linux')
  assert.equal(listableHere('openrouter'), true)
  assert.equal(listableHere('claude-code'), false)
  assert.equal(listableHere('chatgpt'), false)
})
