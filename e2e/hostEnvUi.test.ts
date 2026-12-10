// Ambiente do host na tela de um chat remoto (protocolo 1.28.0, §8.6 "Ambiente do host") — regras
// puras do renderer (src/renderer/src/lib/hostEnv.ts e lib/modelPicker.ts): quando o chat é remoto
// (só ao vivo de outro dispositivo / online com host em outro aparelho), chaves do cache em memória,
// a última resposta desta execução valendo com o host offline, provedores indisponíveis no seletor,
// conectores e cota do host, a nota do topo (offline / app antigo / celular), o modo de envio das
// tools e a aba Voz escondida na navegação. Rodar: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  hostBwrap,
  hostEnvKey,
  hostHome,
  hostIsPhone,
  hostMcpViews,
  hostModelsKey,
  hostNote,
  hostPickerProviders,
  hostQuotaOf,
  hostToolSearchView,
  joinHostPath,
  loadingEnvEntry,
  nextEnvEntry,
  nextModelsEntry,
  remoteChatOf,
  withoutOk,
  type RemoteChat
} from '../src/renderer/src/lib/hostEnv.ts'
import { buildPickerRows } from '../src/renderer/src/lib/modelPicker.ts'
import { filterConfigNav } from '../src/renderer/src/lib/configPages.ts'
import { inferHostEnv, parseHostEnv, type HostEnv } from '../src/shared/hostEnv.ts'
import type { ChatHostInfo } from '../src/shared/sync.ts'
import type { ChatConfig, Provider } from '../src/shared/types.ts'
import type { McpServerView } from '../src/shared/mcp.ts'

const hostInfo = (over: Partial<ChatHostInfo> = {}): ChatHostInfo => ({
  chatId: 'c1',
  mode: 'remote',
  host: { deviceId: 'dev-pc', name: 'PC', status: 'online', self: false, platform: 'windows' },
  running: false,
  pinned: false,
  epoch: 1,
  handover: null,
  diverged: null,
  usesLocalTools: false,
  hostCwd: null,
  needsCwd: false,
  ...over
})

const ENV: HostEnv = parseHostEnv({
  device: {
    client: 'desktop',
    platform: 'windows',
    os: 'Windows',
    appVersion: '1',
    protocol: '1.28.0'
  },
  home: 'C:\\Users\\Edu',
  root: { cwd: 'C:\\Users\\Edu\\proj', confine: true },
  shell: null,
  bwrap: false,
  providers: [
    { id: 'or', available: true },
    { id: 'cc', available: false, reason: 'O Claude Code não está instalado no PC.' }
  ],
  skills: [],
  mcp: [
    { id: 'm-stdio', state: 'not_activated' },
    { id: 'm-http', state: 'needs_login' },
    { id: 'm-err', state: 'error', error: 'caiu' }
  ],
  quota: [
    {
      kind: 'chatgpt',
      providerId: 'gpt',
      windows: [{ id: 'primary', label: '5 h', usedPercent: 30 }],
      at: 5
    },
    { kind: 'claude-code', windows: [{ id: 's', label: 'Sessão', usedPercent: 10 }], at: 6 }
  ],
  toolSearch: { mode: 'local', reason: 'sem busca nativa' },
  contextWindow: 128000
})!

const provider = (id: string, name: string, kind: string): Provider =>
  ({
    id,
    name,
    kind,
    baseUrl: kind === 'claude-code' ? 'claude-code://local' : 'https://openrouter.ai/api/v1',
    apiKey: '',
    headers: {},
    createdAt: 1
  }) as Provider

test('chat remoto: os dois tipos viram "remoto"; chat local / host aqui / sem sync → null', () => {
  const online = remoteChatOf({ id: 'c1' }, hostInfo())!
  assert.deepEqual(online, {
    chatId: 'c1',
    hostId: 'dev-pc',
    hostName: 'PC',
    platform: 'windows',
    kind: 'online',
    offline: false
  })
  assert.equal(remoteChatOf({ id: 'c1' }, hostInfo({ mode: 'host-offline' }))?.offline, true)
  const live = remoteChatOf(
    { id: 'c2', liveViewer: { hostDeviceId: 'dev-casa', hostName: 'Casa' } },
    hostInfo({ chatId: 'c2' })
  )!
  assert.equal(live.kind, 'live')
  assert.equal(live.hostId, 'dev-casa')
  assert.equal(
    remoteChatOf({ id: 'c2', liveViewer: { hostDeviceId: 'x', hostName: 'X' } }, null)?.offline,
    true
  )
  for (const mode of ['local', 'off', 'offline', 'diverged'] as const)
    assert.equal(remoteChatOf({ id: 'c1' }, hostInfo({ mode })), null, mode)
  assert.equal(
    remoteChatOf({ id: 'c1' }, hostInfo({ host: { ...hostInfo().host!, self: true } })),
    null
  )
  assert.equal(remoteChatOf(null, hostInfo()), null)
  // chaves do cache: por host e chat; por host e provedor
  assert.equal(hostEnvKey(online), 'dev-pc|c1')
  assert.equal(hostModelsKey(online, 'or'), 'dev-pc|or')
})

test('cache desta execução: falha (host offline) mantém a última resposta; sem ela, erro', () => {
  const ok = nextEnvEntry(undefined, { ok: true, ...ENV }, 100)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.at, 100)
  assert.equal((ok.env as unknown as { ok?: boolean }).ok, undefined, 'sem o ok')
  const loading = loadingEnvEntry(ok)
  assert.equal(loading.status, 'loading')
  assert.equal(loading.env, ok.env)
  const offline = nextEnvEntry(
    loading,
    { ok: false, reason: 'host-offline', message: 'O host (PC) está offline.' },
    200
  )
  assert.equal(offline.status, 'error')
  assert.equal(offline.env, ok.env)
  assert.equal(offline.at, 100)
  assert.equal(offline.failure?.reason, 'host-offline')
  const none = nextEnvEntry(undefined, { ok: false, reason: 'error', message: 'x' }, 1)
  assert.equal(none.env, null)
  // modelos: lista ordenada pelo nome; falha com lista → a lista; sem → erro (só "ID livre")
  const m = nextModelsEntry(undefined, {
    ok: true,
    providerId: 'or',
    fetchedAt: 1,
    truncated: false,
    models: [
      { id: 'b', name: 'Beta' },
      { id: 'a', name: 'Alfa' }
    ]
  })
  assert.deepEqual(
    m.list.map((x) => x.id),
    ['a', 'b']
  )
  assert.deepEqual(nextModelsEntry(m, { ok: false, reason: 'host-offline', message: 'off' }), {
    status: 'ok',
    list: m.list
  })
  assert.deepEqual(
    nextModelsEntry(undefined, { ok: false, reason: 'host-offline', message: 'off' }),
    {
      status: 'error',
      list: [],
      error: 'off'
    }
  )
  assert.deepEqual(withoutOk({ ok: true as const, cwd: '/x' }), { cwd: '/x' })
})

test('seletor de modelo: provedores do host — indisponível desabilitado com o motivo, sem ID livre', () => {
  const providers = [
    provider('or', 'OpenRouter', 'openrouter'),
    provider('cc', 'Claude Code', 'claude-code'),
    provider('novo', 'Novo', 'openrouter'),
    { ...provider('voz', 'ElevenLabs', 'elevenlabs'), baseUrl: 'https://api.elevenlabs.io' }
  ]
  const list = hostPickerProviders(providers, ENV, 'PC')
  assert.deepEqual(list, [
    { id: 'or', name: 'OpenRouter' },
    { id: 'cc', name: 'Claude Code', unavailable: 'O Claude Code não está instalado no PC.' },
    {
      id: 'novo',
      name: 'Novo',
      unavailable: 'Este provedor ainda não chegou ao PC (sincronização pendente).'
    }
  ])
  // sem resposta (offline sem cache) → todos, sem motivo
  assert.deepEqual(
    hostPickerProviders(providers, null, 'PC').map((p) => p.id),
    ['or', 'cc', 'novo']
  )
  // deduzido (host antigo): o que não veio na lista não é marcado
  assert.equal(
    hostPickerProviders(
      providers,
      inferHostEnv('windows', [{ id: 'or', kind: 'openrouter' }]),
      'PC'
    )[2].unavailable,
    undefined
  )
  const rows = buildPickerRows({
    providers: list,
    models: { or: { status: 'ok', list: [{ id: 'x/1', name: 'Um' }] } },
    query: '',
    collapsed: new Set(),
    selected: null
  })
  assert.deepEqual(
    rows.map((r) => `${r.kind}:${r.providerId ?? ''}:${'status' in r ? r.status : ''}`),
    [
      'header:or:ok',
      'model:or:',
      'header:cc:ok',
      'status:cc:unavailable',
      'header:novo:ok',
      'status:novo:unavailable'
    ]
  )
  const header = rows[2]
  assert.ok(header.kind === 'header' && header.unavailable?.includes('Claude Code'))
  // busca: o indisponível some e não entra no ID livre
  const searching = buildPickerRows({
    providers: list,
    models: { or: { status: 'ok', list: [{ id: 'x/1', name: 'Um' }] } },
    query: 'meu-modelo',
    collapsed: new Set(),
    selected: null
  })
  assert.deepEqual(
    searching.filter((r) => r.kind === 'free').map((r) => r.providerId),
    ['or']
  )
  assert.ok(!searching.some((r) => r.providerId === 'cc'))
})

test('conectores, cota, sandbox, home e tipo de aparelho do host', () => {
  const view = (id: string, type: 'stdio' | 'http'): McpServerView =>
    ({
      server: {
        id,
        name: id,
        transport: type === 'stdio' ? { type, command: 'x' } : { type, url: 'https://x' }
      },
      status: { state: 'ready', log: [] },
      local: {},
      hasLogin: false
    }) as unknown as McpServerView
  const views = [
    view('m-stdio', 'stdio'),
    view('m-http', 'http'),
    view('m-err', 'http'),
    view('m-novo', 'http')
  ]
  const hv = hostMcpViews(views, ENV, false)!
  assert.deepEqual(
    hv.map((v) => [v.status.state, v.status.unavailable ?? null, v.status.error ?? null]),
    [
      ['unavailable', 'not-activated', null],
      ['needs-auth', null, null],
      ['error', null, 'caiu'],
      ['idle', null, null]
    ]
  )
  // host celular: stdio não roda lá
  assert.equal(hostMcpViews(views, null, true)![0].status.unavailable, 'phone')
  assert.equal(hostMcpViews(null, ENV, false), null)
  assert.deepEqual(hostQuotaOf(ENV, 'chatgpt', 'gpt')?.windows[0].usedPercent, 30)
  assert.equal(hostQuotaOf(ENV, 'chatgpt', 'outro'), null)
  assert.equal(hostQuotaOf(ENV, 'claude-code')?.at, 6)
  assert.equal(hostQuotaOf(null, 'claude-code'), null)
  assert.equal(hostBwrap(ENV), false)
  assert.equal(hostBwrap(inferHostEnv('linux', [])), null, 'deduzido: desconhecido')
  assert.equal(hostHome(ENV), 'C:\\Users\\Edu')
  assert.equal(hostHome(inferHostEnv('linux', [])), null)
  const r: RemoteChat = remoteChatOf(
    { id: 'c1' },
    hostInfo({ host: { ...hostInfo().host!, platform: 'android' } })
  )!
  assert.equal(hostIsPhone(r, null), true)
  assert.equal(hostIsPhone({ platform: '' }, inferHostEnv('ios', [])), true)
  assert.equal(hostIsPhone({ platform: 'windows' }, ENV), false)
  assert.equal(joinHostPath('C:\\Users\\Edu', 'proj'), 'C:\\Users\\Edu\\proj')
  assert.equal(joinHostPath('C:\\', 'Users'), 'C:\\Users')
  assert.equal(joinHostPath('/home/u', 'proj'), '/home/u/proj')
  assert.equal(joinHostPath('/', 'home'), '/home')
})

test('nota do topo: roda em <host>; offline (com e sem resposta); app antigo; celular; erro', () => {
  const r = remoteChatOf({ id: 'c1' }, hostInfo())!
  const ok = nextEnvEntry(undefined, { ok: true, ...ENV }, 1)
  assert.deepEqual(hostNote(r, ok), {
    tone: 'info',
    text: 'Este chat roda em PC: modelos, pasta e o resto do ambiente são os de lá.'
  })
  const off = { ...r, offline: true }
  assert.match(hostNote(off, ok).text, /offline: .*última resposta/)
  assert.match(hostNote(off, null).text, /offline: .*valor atual e o “ID livre”/)
  const old = nextEnvEntry(undefined, { ok: true, ...inferHostEnv('windows', []) }, 1)
  const n = hostNote(r, old)
  assert.equal(n.tone, 'warning')
  assert.match(n.text, /atualize o app no PC/)
  const phone = nextEnvEntry(undefined, { ok: true, ...inferHostEnv('android', []) }, 1)
  assert.match(hostNote({ ...r, platform: 'android' }, phone).text, /celular/)
  const failed = nextEnvEntry(
    undefined,
    { ok: false, reason: 'error', message: 'Resposta inválida do host.' },
    1
  )
  assert.match(hostNote(r, failed).text, /não foi possível ler o ambiente de lá: Resposta inválida/)
})

test('modo de envio das tools pelo host; aba Voz fora da navegação do chat remoto', () => {
  const cfg = {
    enabledTools: ['read_file', 'shell', 'web_search'],
    toolsCompact: true,
    toolsFull: []
  } as unknown as ChatConfig
  const v = hostToolSearchView(cfg, ENV)!
  assert.equal(v.mode, 'local')
  assert.equal(v.reason, 'sem busca nativa')
  assert.ok(v.compacted.length > 0 && v.deferred.length === 0)
  const native = hostToolSearchView(cfg, { ...ENV, toolSearch: { mode: 'native-anthropic' } })!
  assert.equal(native.mode, 'native-anthropic')
  assert.deepEqual(native.deferred, v.compacted)
  // sem modo: compactação desligada → off; ligada → desconhecido (null); deduzido → null
  assert.equal(
    hostToolSearchView({ ...cfg, toolsCompact: false } as ChatConfig, { ...ENV, toolSearch: null })
      ?.mode,
    'off'
  )
  assert.equal(hostToolSearchView(cfg, { ...ENV, toolSearch: null }), null)
  assert.equal(hostToolSearchView(cfg, inferHostEnv('linux', [])), null)
  const ids = (q: string, hidden?: Parameters<typeof filterConfigNav>[1]): string[] =>
    filterConfigNav(q, hidden).groups.flatMap((g) => g.matches.map((m) => m.item.id))
  assert.ok(ids('').includes('voice'))
  assert.ok(!ids('', ['voice']).includes('voice'))
  assert.ok(!ids('voz', ['voice']).includes('voice'))
})
