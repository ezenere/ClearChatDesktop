// Mock do ambiente do host (protocolo 1.28.0, §8.6 "Ambiente do host") para o modo de demonstração:
// `?scenario=remote-host` → o chat c1 roda no "PC do escritório" (macOS), este aparelho é o controle
// remoto. O host não tem o Claude Code; tem bwrap? não (macOS); skills, cota do ChatGPT, a lista de
// modelos de cada provedor como ele a vê e uma árvore de pastas para o seletor da raiz.
import type {
  HostDirsResult,
  HostEnvResult,
  HostModelsResult,
  HostRootResult
} from '@shared/hostEnv'
import type { ChatHostInfo } from '@shared/sync'
import type { AgentEvent, ModelInfo } from '@shared/types'

const HOST = { deviceId: 'dev-escritorio', name: 'PC do escritório' }
const HOME = '/Users/eduardo'

/** Pastas do host (só pastas — o `fs.dirs` não lista arquivos). */
const TREE: Record<string, string[]> = {
  '/': ['Applications', 'Library', 'System', 'Users'],
  '/Users': ['eduardo', 'Shared'],
  [HOME]: ['.config', '.ssh', 'Desktop', 'Documents', 'Downloads', 'projetos'],
  [`${HOME}/projetos`]: ['clearchat', 'site-loja', 'notas'],
  [`${HOME}/projetos/clearchat`]: ['.git', 'docs', 'e2e', 'src'],
  [`${HOME}/projetos/site-loja`]: ['.git', 'public', 'src'],
  [`${HOME}/projetos/notas`]: [],
  [`${HOME}/Documents`]: ['contratos', 'relatórios'],
  [`${HOME}/Desktop`]: [],
  [`${HOME}/Downloads`]: []
}

const parentOf = (p: string): string | null =>
  p === '/' ? null : p.slice(0, p.lastIndexOf('/')) || '/'

export function createMockHostEnv(o: {
  delay: <T>(v: T, ms?: number) => Promise<T>
  emit: (e: AgentEvent) => void
  enabled: boolean
  models: ModelInfo[]
}): {
  info: () => ChatHostInfo
  env: (chatId: string) => Promise<HostEnvResult>
  models: (chatId: string, providerId: string) => Promise<HostModelsResult>
  dirs: (chatId: string, path: string) => Promise<HostDirsResult>
  setRoot: (chatId: string, path: string) => Promise<HostRootResult>
} {
  let root = `${HOME}/projetos/clearchat`
  const off = <T>(): Promise<T> =>
    o.delay({
      ok: false,
      reason: 'error',
      message: 'Sync indisponível no modo de demonstração.'
    } as T)
  const info = (): ChatHostInfo => ({
    chatId: 'c1',
    mode: 'remote',
    host: { ...HOST, status: 'online', self: false, platform: 'macos' },
    running: false,
    pinned: false,
    epoch: 3,
    handover: null,
    diverged: null,
    usesLocalTools: true,
    hostCwd: { deviceId: HOST.deviceId, path: root },
    needsCwd: false
  })
  const lists: Record<string, ModelInfo[]> = {
    p1: o.models.slice(0, 6),
    p2: [{ id: 'qwen2.5-coder-32b-instruct', name: 'Qwen2.5 Coder 32B', contextLength: 32_768 }],
    p4: [
      { id: 'llama-3.3-70b-versatile', name: 'Llama 3.3 70B', contextLength: 131_072 },
      { id: 'moonshotai/kimi-k2-instruct', name: 'Kimi K2', contextLength: 131_072 }
    ],
    'p-gpt': [
      {
        id: 'gpt-5.1-codex',
        name: 'GPT-5.1 Codex',
        contextLength: 400_000,
        supportsTools: true,
        inputModalities: ['text', 'image'],
        reasoning: { efforts: ['low', 'medium', 'high'] }
      },
      { id: 'gpt-5.1', name: 'GPT-5.1', contextLength: 400_000, supportsTools: true }
    ]
  }
  return {
    info,
    env: (chatId) =>
      !o.enabled || chatId !== 'c1'
        ? off()
        : o.delay(
            {
              ok: true,
              source: 'host',
              device: {
                client: 'desktop',
                platform: 'macos',
                os: 'macOS 15.2 (arm64)',
                appVersion: '0.17.0',
                protocol: '1.28.0'
              },
              home: HOME,
              root: { cwd: root, confine: true },
              shell: { name: 'zsh', version: '5.9', os: 'macOS' },
              bwrap: false,
              providers: [
                { id: 'p1', available: true },
                { id: 'p2', available: true },
                { id: 'p4', available: true },
                {
                  id: 'p-cc',
                  available: false,
                  reason: 'O Claude Code não está instalado no PC do escritório.'
                },
                { id: 'p-gpt', available: true }
              ],
              skills: [
                {
                  name: 'pdf',
                  description: 'Ler, preencher e gerar PDFs',
                  origin: '~/.claude/skills',
                  enabled: true
                },
                {
                  name: 'planilhas',
                  description: 'Abrir e montar planilhas (xlsx, csv)',
                  origin: '~/.claude/skills',
                  enabled: true
                },
                {
                  name: 'release',
                  description: 'Checklist de release do projeto',
                  origin: 'projeto · .claude/skills',
                  enabled: true
                }
              ],
              mcp: [],
              quota: [
                {
                  kind: 'chatgpt',
                  providerId: 'p-gpt',
                  windows: [
                    { id: 'primary', label: '5 h', usedPercent: 23 },
                    { id: 'secondary', label: 'semana', usedPercent: 41 }
                  ],
                  at: Date.now() - 4 * 60_000
                }
              ],
              toolSearch: { mode: 'native-openrouter' },
              contextWindow: 1_000_000
            },
            220
          ),
    models: (chatId, providerId) => {
      if (!o.enabled || chatId !== 'c1') return off()
      if (providerId === 'p-cc')
        return o.delay({
          ok: false,
          reason: 'error',
          message: 'O Claude Code não está instalado no PC do escritório.',
          deviceName: HOST.name
        })
      const list = lists[providerId]
      return list
        ? o.delay(
            { ok: true, providerId, fetchedAt: Date.now(), truncated: false, models: list },
            260
          )
        : o.delay({
            ok: false,
            reason: 'missing',
            message: 'Provedor não encontrado neste dispositivo.',
            deviceName: HOST.name
          })
    },
    dirs: (chatId, path) => {
      if (!o.enabled || chatId !== 'c1') return off()
      const dir = !path ? root : path === '~' ? HOME : path.replace(/\/+$/, '') || '/'
      const names = TREE[dir]
      if (!names)
        return o.delay({
          ok: false,
          reason: 'missing',
          message: 'Pasta não encontrada.',
          deviceName: HOST.name
        })
      return o.delay(
        {
          ok: true,
          dir,
          parent: parentOf(dir),
          home: HOME,
          truncated: false,
          entries: [...names]
            .sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }))
            .map((name) => (name.startsWith('.') ? { name, hidden: true as const } : { name }))
        },
        180
      )
    },
    setRoot: (chatId, path) => {
      if (!o.enabled || chatId !== 'c1') return off()
      if (!TREE[path])
        return o.delay({
          ok: false,
          reason: 'missing',
          message: 'Pasta não encontrada.',
          deviceName: HOST.name
        })
      root = path
      // o hostCwd novo chega pelo registro `chat` — aqui, na hora
      setTimeout(() => o.emit({ type: 'sync-chat-state', info: info() }), 300)
      return o.delay({ ok: true, cwd: path }, 240)
    }
  }
}
