/* eslint-disable @typescript-eslint/no-explicit-any */
// Ambiente do host (protocolo 1.28.0, §8.6 "Ambiente do host") — o lado do HOST, puro e com fontes
// falsas (src/main/sync/hostEnv.ts): `host.env` (campos, partes lentas que não seguram a resposta,
// cortes), `models.list` (recusas missing/unavailable/invalid, refresh, teto do JSON), `fs.dirs` (só
// pastas, ocultas, symlink para pasta, `''`/`~`, relativo recusado, teto) e `chat.root` (pasta
// absoluta existente e legível; grava pelo caminho da tela). Também a meta do `send` remoto
// (`remoteSendMeta`: arquivo selecionado + ditado). Rodar: npm run test:unit
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkRootPath,
  chatRootReply,
  dirsReply,
  HostEnvError,
  hostEnvReply,
  hostListDirs,
  mcpHostState,
  modelsListReply,
  onHost,
  type HostEnvSources
} from '../src/main/sync/hostEnv.ts'
import { remoteSendMeta } from '../src/main/sync/host.ts'
import {
  hostPlatformOf,
  isOutdatedHostEnv,
  inferHostEnv,
  parseHostEnv
} from '../src/shared/hostEnv.ts'

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cc-hostenv-')))
after(() => rmSync(TMP, { recursive: true, force: true }))

function fakeSources(over: Partial<HostEnvSources> = {}): HostEnvSources & { roots: string[] } {
  const roots: string[] = []
  const src: HostEnvSources & { roots: string[] } = {
    roots,
    device: () => ({
      client: 'desktop',
      platform: 'linux',
      os: 'Linux 6.1 (x64)',
      appVersion: '0.17.0',
      protocol: '1.28.0'
    }),
    home: () => '/home/eu',
    chatRoot: (id) => (id === 'c1' ? { cwd: '/home/eu/proj', confine: true } : null),
    shell: () => ({ name: 'zsh', version: '5.9', os: 'Linux' }),
    bwrap: () => true,
    providers: async () => [
      { id: 'or', available: true },
      { id: 'cc', available: false, reason: 'O Claude Code não está instalado no PC.' }
    ],
    skills: async () => [
      { name: 'pdf', description: 'PDFs', origin: '~/.claude/skills', enabled: true },
      { name: 'xlsx', description: 'Planilhas', origin: 'projeto', enabled: false }
    ],
    mcp: () => [{ id: 'm1', state: 'needs_login' }],
    quota: () => [
      {
        kind: 'claude-code',
        windows: [{ id: 'five_hour', label: '5 h', usedPercent: 40, resetsAt: 9 }],
        at: 5
      }
    ],
    toolSearch: () => ({ mode: 'native-anthropic' }),
    contextWindow: async () => 200000,
    hasProvider: (id) => ['or', 'cc', 'broken'].includes(id),
    availability: async (id) =>
      id === 'cc'
        ? { available: false, reason: 'Sem login no Claude Code no PC.' }
        : { available: true },
    listModels: async (id, refresh) => {
      if (id === 'broken') throw new Error('HTTP 500')
      return {
        models: [
          { id: 'a/1', name: refresh ? 'Um (novo)' : 'Um', contextLength: 1000 },
          { id: 'a/2' }
        ],
        fetchedAt: 42
      }
    },
    applyRoot: (_id, cwd) => {
      roots.push(cwd)
    },
    ...over
  }
  return src
}

const rejects = async (p: Promise<unknown>, code: string, re?: RegExp): Promise<void> => {
  await assert.rejects(p, (e: any) => {
    assert.ok(e instanceof HostEnvError, String(e))
    assert.equal(e.code, code)
    if (re) assert.match(e.message, re)
    return true
  })
}

test('host.env: o ambiente inteiro com as fontes do host; o controle remoto o valida igual', async () => {
  const src = fakeSources()
  const env = await hostEnvReply(src, 'c1', { chatId: 'c1' })
  assert.deepEqual(env.device, src.device())
  assert.equal(env.home, '/home/eu')
  assert.deepEqual(env.root, { cwd: '/home/eu/proj', confine: true })
  assert.deepEqual(env.shell, { name: 'zsh', version: '5.9', os: 'Linux' })
  assert.equal(env.bwrap, true)
  assert.deepEqual(env.providers[1], {
    id: 'cc',
    available: false,
    reason: 'O Claude Code não está instalado no PC.'
  })
  assert.deepEqual(
    env.skills.map((s) => [s.name, s.enabled]),
    [
      ['pdf', true],
      ['xlsx', false]
    ]
  )
  assert.deepEqual(env.mcp, [{ id: 'm1', state: 'needs_login' }])
  assert.equal(env.quota[0].windows[0].usedPercent, 40)
  assert.deepEqual(env.toolSearch, { mode: 'native-anthropic' })
  assert.equal(env.contextWindow, 200000)
  // ida e volta: o parse do controle remoto mantém tudo
  const back = parseHostEnv({ sv: 1, status: 'accepted', ...env })!
  assert.equal(back.source, 'host')
  assert.deepEqual({ ...back, source: undefined }, { ...env, source: undefined })
})

test('host.env: chat de outro / desconhecido, parte lenta ou com erro não segura a resposta, cortes', async () => {
  const src = fakeSources()
  await rejects(hostEnvReply(src, 'c1', { chatId: 'outro' }), 'invalid')
  await rejects(hostEnvReply(src, 'c9', { chatId: 'c9' }), 'missing', /não encontrado/)
  const slow = fakeSources({
    providers: () => new Promise(() => {}), // nunca responde
    skills: async () => {
      throw new Error('disco')
    },
    contextWindow: async () => -5,
    shell: () => {
      throw new Error('sem shell')
    },
    toolSearch: () => null
  })
  const t0 = Date.now()
  const env = await hostEnvReply(slow, 'c1', { chatId: 'c1' }, { pieceMs: 60 })
  assert.ok(Date.now() - t0 < 2000, 'não esperou a parte que travou')
  assert.deepEqual(env.providers, [])
  assert.deepEqual(env.skills, [])
  assert.equal(env.shell, null)
  assert.equal(env.contextWindow, null)
  assert.equal(env.toolSearch, null)
  // motivo longo cortado; muitas skills com descrições enormes cabem no envelope
  const big = fakeSources({
    providers: async () => [{ id: 'x', available: false, reason: 'r'.repeat(1000) }],
    skills: async () =>
      Array.from({ length: 1500 }, (_, i) => ({
        name: `s${i}`,
        description: 'd'.repeat(2000),
        origin: 'o',
        enabled: true
      }))
  })
  const e2 = await hostEnvReply(big, 'c1', { chatId: 'c1' })
  assert.equal(e2.providers[0].reason!.length, 300)
  assert.ok(e2.skills.length > 0 && e2.skills.length < 1500)
  assert.ok(JSON.stringify(e2).length <= 600 * 1024)
  assert.equal(e2.skills[0].description.length, 1024)
})

test('models.list: lista do host (refresh), recusas missing / unavailable / invalid e o teto', async () => {
  const src = fakeSources()
  const l = await modelsListReply(src, 'c1', { chatId: 'c1', providerId: 'or' })
  assert.deepEqual(l, {
    providerId: 'or',
    fetchedAt: 42,
    truncated: false,
    models: [{ id: 'a/1', name: 'Um', contextLength: 1000 }, { id: 'a/2' }]
  })
  const r = await modelsListReply(src, 'c1', { chatId: 'c1', providerId: 'or', refresh: true })
  assert.equal(r.models[0].name, 'Um (novo)')
  await rejects(modelsListReply(src, 'c1', { chatId: 'c1', providerId: 'nada' }), 'missing')
  await rejects(
    modelsListReply(src, 'c1', { chatId: 'c1', providerId: 'cc' }),
    'unavailable',
    /Sem login no Claude Code no PC/
  )
  await rejects(
    modelsListReply(src, 'c1', { chatId: 'c1', providerId: 'broken' }),
    'unavailable',
    /HTTP 500/
  )
  await rejects(modelsListReply(src, 'c1', { chatId: 'c1', providerId: '' }), 'invalid')
  await rejects(
    modelsListReply(src, 'c1', { chatId: 'c1', providerId: 'or', refresh: 'sim' }),
    'invalid'
  )
  await rejects(modelsListReply(src, 'c1', { chatId: 'c2', providerId: 'or' }), 'invalid')
  // teto do JSON: o fim da lista sai e vem `truncated`
  const cut = await modelsListReply(src, 'c1', { chatId: 'c1', providerId: 'or' }, 200 + 50)
  assert.equal(cut.truncated, true)
  assert.deepEqual(
    cut.models.map((m) => m.id),
    ['a/1']
  )
})

test('fs.dirs: só pastas, em ordem, ocultas marcadas, symlink de pasta, raiz/home, recusas e teto', async () => {
  const ROOT = join(TMP, 'proj')
  const HOME = join(TMP, 'home')
  for (const d of ['b-dir', 'A-dir', '.oculta', 'c10', 'c9'])
    mkdirSync(join(ROOT, d), { recursive: true })
  mkdirSync(join(HOME, 'docs'), { recursive: true })
  writeFileSync(join(ROOT, 'arquivo.txt'), 'x')
  symlinkSync(join(HOME, 'docs'), join(ROOT, 'link-pasta'))
  symlinkSync(join(ROOT, 'arquivo.txt'), join(ROOT, 'link-arquivo'))
  symlinkSync(join(TMP, 'nao-existe'), join(ROOT, 'link-quebrado'))
  const l = await hostListDirs(ROOT, HOME, '')
  assert.equal(l.dir, ROOT)
  assert.equal(l.parent, TMP)
  assert.equal(l.home, HOME)
  assert.equal(l.truncated, false)
  assert.deepEqual(l.entries, [
    { name: '.oculta', hidden: true },
    { name: 'A-dir' },
    { name: 'b-dir' },
    { name: 'c9' },
    { name: 'c10' },
    { name: 'link-pasta' }
  ])
  // `~` e `~/…` = a home do host; absoluto livre (sem o confinamento do chat)
  assert.equal((await hostListDirs(ROOT, HOME, '~')).dir, HOME)
  assert.deepEqual((await hostListDirs(ROOT, HOME, '~/docs')).entries, [])
  assert.equal((await hostListDirs(ROOT, HOME, TMP)).entries.length, 2)
  // sem raiz: a home; raiz do disco: parent null
  assert.equal((await hostListDirs(null, HOME, '')).dir, HOME)
  assert.equal((await hostListDirs(ROOT, HOME, '/')).parent, null)
  await rejects(hostListDirs(ROOT, HOME, 'relativo'), 'invalid', /absoluto/)
  await rejects(hostListDirs(ROOT, HOME, join(ROOT, 'nada')), 'missing', /não encontrada/)
  await rejects(hostListDirs(ROOT, HOME, join(ROOT, 'arquivo.txt')), 'missing', /Não é uma pasta/)
  await rejects(hostListDirs(ROOT, HOME, 'a\0b'), 'invalid')
  await rejects(hostListDirs(ROOT, HOME, 7), 'invalid')
  const capped = await hostListDirs(ROOT, HOME, '', { dirsMaxEntries: 2, dirsMaxJsonBytes: 1e6 })
  assert.equal(capped.truncated, true)
  assert.equal(capped.entries.length, 2)
  // pela fonte do chat: '' = a raiz efetiva dele; chat desconhecido = missing
  const src = fakeSources({ chatRoot: () => ({ cwd: ROOT, confine: true }), home: () => HOME })
  assert.equal((await dirsReply(src, 'c1', { chatId: 'c1', path: '' })).dir, ROOT)
  await rejects(dirsReply(fakeSources(), 'c9', { chatId: 'c9', path: '' }), 'missing')
  if (process.getuid?.() !== 0) {
    const locked = join(TMP, 'trancada')
    mkdirSync(locked)
    chmodSync(locked, 0o000)
    try {
      await rejects(hostListDirs(ROOT, HOME, locked), 'denied')
      await rejects(checkRootPath(locked), 'denied')
    } finally {
      chmodSync(locked, 0o755)
    }
  }
})

test('chat.root: pasta absoluta existente; grava pelo caminho da tela e devolve o caminho gravado', async () => {
  const dir = join(TMP, 'nova-raiz')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(TMP, 'f.txt'), 'x')
  assert.equal(await checkRootPath(`${dir}/`), dir)
  await rejects(checkRootPath('rel/ativo'), 'invalid', /absoluto/)
  await rejects(checkRootPath(''), 'invalid')
  await rejects(checkRootPath(join(TMP, 'f.txt')), 'missing', /Não é uma pasta/)
  await rejects(checkRootPath(join(TMP, 'sumiu')), 'missing')
  const src = fakeSources()
  assert.deepEqual(await chatRootReply(src, 'c1', { chatId: 'c1', path: dir }), { cwd: dir })
  assert.deepEqual(src.roots, [dir])
  await rejects(chatRootReply(src, 'c9', { chatId: 'c9', path: dir }), 'missing')
  await rejects(chatRootReply(src, 'c1', { chatId: 'c1', path: join(TMP, 'sumiu') }), 'missing')
  assert.deepEqual(src.roots, [dir], 'recusado não grava')
})

test('conectores, textos do host, plataforma e a meta do send remoto (arquivo + ditado)', () => {
  assert.deepEqual(mcpHostState({ state: 'ready' }), { state: 'ready' })
  assert.deepEqual(mcpHostState({ state: 'idle' }), { state: 'ready' })
  assert.deepEqual(mcpHostState({ state: 'unavailable', unavailable: 'not-activated' }), {
    state: 'not_activated'
  })
  assert.deepEqual(mcpHostState({ state: 'needs-auth' }), { state: 'needs_login' })
  assert.deepEqual(mcpHostState({ state: 'error', error: 'x' }), { state: 'error', error: 'x' })
  assert.equal(
    onHost('O Claude Code não está logado neste computador — rode', 'PC'),
    'O Claude Code não está logado no PC — rode'
  )
  assert.equal(hostPlatformOf('win32'), 'windows')
  assert.equal(hostPlatformOf('darwin'), 'macos')
  assert.equal(hostPlatformOf('linux'), 'linux')
  assert.equal(isOutdatedHostEnv(inferHostEnv('windows', [])), true)
  assert.equal(isOutdatedHostEnv(inferHostEnv('android', [])), false)
  assert.equal(isOutdatedHostEnv(null), false)
  assert.equal(remoteSendMeta(undefined), null)
  assert.equal(remoteSendMeta({ voice: { source: 'call' } }), null, 'só ditado sai')
  assert.deepEqual(
    remoteSendMeta({
      openFile: { path: 'src/a.ts' },
      voice: { source: 'dictation', durationMs: 1234.4, sttModel: ' whisper ' }
    }),
    {
      openFile: { path: 'src/a.ts' },
      voice: { source: 'dictation', durationMs: 1234, sttModel: 'whisper' }
    }
  )
})
