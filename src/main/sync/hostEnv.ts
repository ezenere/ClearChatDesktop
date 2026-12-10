// Host: o AMBIENTE do chat para um controle remoto — comandos `host.env`, `models.list`, `fs.dirs` e
// `chat.root` (docs/SYNC_PROTOCOL.md §8.6 "Ambiente do host", desde 1.28.0). Sem Electron (testável):
// o que depende do app (provedores, skills, conectores, cota, shell, modo das tools, janela, gravar a
// raiz) entra por `HostEnvSources` — o app liga em sync/index.ts; os testes passam fontes falsas.
// Nada aqui gasta cota nem faz chamada paga: a cota é só a que já está em cache, a disponibilidade dos
// provedores é a checagem local (CLI instalado e logado, login, URL) e a lista de modelos é a mesma
// que o seletor de modelo deste dispositivo usa.
import { constants, promises as fs } from 'fs'
import { dirname, isAbsolute, join, resolve } from 'path'
import {
  fitModelsList,
  HOST_ENV_LIMITS,
  type HostDirs,
  type HostEnv,
  type HostEnvProvider,
  type HostEnvQuota,
  type HostEnvRejectCode,
  type HostEnvSkill,
  type HostModelsList
} from '@shared/hostEnv'
import type { ModelInfo } from '@shared/types'

/**
 * Estado de um conector NESTE dispositivo (a visão de Configurações → Conectores) → o do protocolo:
 * stdio não ativado / comando mudou → `not_activated`; OAuth sem login → `needs_login`; erro →
 * `error`; o resto (conectado, conectando, ocioso — HTTP sempre pode) → `ready`.
 */
export function mcpHostState(s: { state: string; error?: string; unavailable?: string }): {
  state: HostEnv['mcp'][number]['state']
  error?: string
} {
  if (s.unavailable) return { state: 'not_activated' }
  if (s.state === 'needs-auth') return { state: 'needs_login' }
  if (s.state === 'error') return { state: 'error', ...(s.error ? { error: s.error } : {}) }
  return { state: 'ready' }
}

/** Texto de um problema local ("neste computador") dito do ponto de vista do controle remoto. */
export const onHost = (text: string, device: string): string =>
  text.replace(/neste computador/g, `no ${device}`).replace(/deste computador/g, `do ${device}`)

/** Recusa com código (vai no `remote.result` junto com o texto em pt-BR, como as de `fs.*`). */
export class HostEnvError extends Error {
  code: HostEnvRejectCode
  constructor(code: HostEnvRejectCode, message: string) {
    super(message)
    this.code = code
  }
}

/** Raiz e confinamento EFETIVOS do chat neste dispositivo (a config que o runner usa). */
export interface HostChatRoot {
  /** Sem raiz própria = a home (como o repo). */
  cwd: string
  confine: boolean
}

/** O que o host precisa do app para responder (ver sync/index.ts). */
export interface HostEnvSources {
  device(): HostEnv['device']
  home(): string
  /** null = o chat não existe neste dispositivo. */
  chatRoot(chatId: string): HostChatRoot | null
  shell(): HostEnv['shell']
  bwrap(): boolean
  /** Todos os provedores de chat, com a disponibilidade NESTE dispositivo. */
  providers(): Promise<HostEnvProvider[]>
  /** As skills que a descoberta acha para o chat (com `enabled`). */
  skills(chatId: string): Promise<HostEnvSkill[]>
  mcp(): HostEnv['mcp']
  /** Só leituras já em cache (nunca dispara consulta). */
  quota(): HostEnvQuota[]
  /** Modo de envio das tools da próxima request da sessão principal. */
  toolSearch(chatId: string): HostEnv['toolSearch'] | Promise<HostEnv['toolSearch']>
  /** Janela efetiva da sessão principal. */
  contextWindow(chatId: string): Promise<number | null>
  /** O provedor de chat existe aqui? */
  hasProvider(providerId: string): boolean
  availability(providerId: string): Promise<{ available: boolean; reason?: string }>
  /** A lista que o seletor de modelo daqui usa (cache; `refresh` = buscar de novo). */
  listModels(
    providerId: string,
    refresh: boolean
  ): Promise<{ models: ModelInfo[]; fetchedAt: number }>
  /** `chat.root`: grava a raiz como "Alterar…" na tela de configuração deste dispositivo. */
  applyRoot(chatId: string, cwd: string): void | Promise<void>
}

export type HostDirsLimits = Pick<typeof HOST_ENV_LIMITS, 'dirsMaxEntries' | 'dirsMaxJsonBytes'>

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const isErrno = (e: unknown, ...codes: string[]): boolean =>
  codes.includes((e as NodeJS.ErrnoException)?.code ?? '')

/** Espera no máximo `ms` por uma parte do ambiente; falha/demora → o padrão (a resposta sai assim mesmo). */
async function soft<T>(fn: () => T | Promise<T>, fallback: T, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise<T>((r) => {
        timer = setTimeout(() => r(fallback), ms)
        timer.unref?.()
      })
    ])
  } catch {
    return fallback
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const cut = (s: string, max: number = HOST_ENV_LIMITS.textMax): string =>
  s.length > max ? s.slice(0, max) : s

/** `payload.chatId` tem de ser o `chat_id` do frame (§8.6). */
function checkChat(chatId: string, p: Record<string, unknown>): void {
  if (p.chatId !== chatId) throw new HostEnvError('invalid', 'Pedido inválido (chat).')
}

/** Teto do JSON do `host.env` (o envelope do `remote.result` vai até 1 MiB). */
const ENV_MAX_JSON_BYTES = 600 * 1024

/** `host.env`: o ambiente do host para as configurações do chat no controle remoto. */
export async function hostEnvReply(
  src: HostEnvSources,
  chatId: string,
  p: Record<string, unknown>,
  opts: { pieceMs?: number } = {}
): Promise<Omit<HostEnv, 'source'>> {
  checkChat(chatId, p)
  const root = src.chatRoot(chatId)
  if (!root) throw new HostEnvError('missing', 'Chat não encontrado neste dispositivo.')
  const ms = opts.pieceMs ?? 10_000
  const [providers, skills, toolSearch, contextWindow] = await Promise.all([
    soft(() => src.providers(), [] as HostEnvProvider[], ms),
    soft(() => src.skills(chatId), [] as HostEnvSkill[], ms),
    soft(() => src.toolSearch(chatId), null as HostEnv['toolSearch'], ms),
    soft(() => src.contextWindow(chatId), null as number | null, ms)
  ])
  const sync = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn()
    } catch {
      return fallback
    }
  }
  const list = HOST_ENV_LIMITS.listMax
  const env: Omit<HostEnv, 'source'> = {
    device: src.device(),
    home: src.home(),
    root: root.cwd ? { cwd: root.cwd, confine: root.confine } : null,
    shell: sync(() => src.shell(), null),
    bwrap: sync(() => src.bwrap(), false),
    providers: providers
      .slice(0, list)
      .map((x) =>
        x.available
          ? { id: x.id, available: true }
          : { id: x.id, available: false, ...(x.reason ? { reason: cut(x.reason) } : {}) }
      ),
    skills: skills.slice(0, list).map((s) => ({
      name: s.name,
      description: cut(s.description, 1024),
      origin: cut(s.origin, 120),
      enabled: s.enabled
    })),
    mcp: sync(() => src.mcp(), [] as HostEnv['mcp'])
      .slice(0, list)
      .map((m) => ({ id: m.id, state: m.state, ...(m.error ? { error: cut(m.error) } : {}) })),
    quota: sync(() => src.quota(), [] as HostEnvQuota[]).slice(0, list),
    toolSearch: toolSearch
      ? { mode: toolSearch.mode, ...(toolSearch.reason ? { reason: cut(toolSearch.reason) } : {}) }
      : null,
    contextWindow: contextWindow && contextWindow > 0 ? Math.floor(contextWindow) : null
  }
  // muitas skills com descrições longas: corta o fim da lista para caber no envelope
  while (env.skills.length && JSON.stringify(env).length > ENV_MAX_JSON_BYTES) {
    env.skills = env.skills.slice(0, Math.floor(env.skills.length * 0.8))
  }
  return env
}

/** `models.list`: a lista de modelos de um provedor como este dispositivo a vê. */
export async function modelsListReply(
  src: HostEnvSources,
  chatId: string,
  p: Record<string, unknown>,
  maxBytes: number = HOST_ENV_LIMITS.modelsMaxJsonBytes
): Promise<HostModelsList> {
  checkChat(chatId, p)
  const providerId = p.providerId
  if (typeof providerId !== 'string' || !providerId || providerId.length > 128)
    throw new HostEnvError('invalid', 'Pedido inválido (provedor).')
  if (p.refresh !== undefined && typeof p.refresh !== 'boolean')
    throw new HostEnvError('invalid', 'Pedido inválido (refresh).')
  if (!src.hasProvider(providerId))
    throw new HostEnvError('missing', 'Provedor não encontrado neste dispositivo.')
  const a = await src.availability(providerId)
  if (!a.available)
    throw new HostEnvError('unavailable', a.reason || 'Provedor indisponível neste dispositivo.')
  let r: { models: ModelInfo[]; fetchedAt: number }
  try {
    r = await src.listModels(providerId, p.refresh === true)
  } catch (e) {
    throw new HostEnvError('unavailable', cut(`Não foi possível listar os modelos: ${errMsg(e)}`))
  }
  const fit = fitModelsList(r.models, maxBytes)
  return { providerId, fetchedAt: r.fetchedAt, truncated: fit.truncated, models: fit.models }
}

function requirePath(path: unknown): string {
  if (path === undefined || path === null) return ''
  if (typeof path !== 'string' || path.includes('\0') || path.length > HOST_ENV_LIMITS.pathMax)
    throw new HostEnvError('invalid', 'Caminho inválido.')
  return path.trim()
}

const collator = new Intl.Collator('pt-BR', { sensitivity: 'base', numeric: true })

/**
 * `fs.dirs`: só as PASTAS de `path` (symlinks para pastas inclusive), em ordem alfabética, sem o
 * confinamento do chat — serve para escolher outra raiz. `''` = a raiz atual do chat; `~`/`~/…` = a
 * home; o resto tem de ser absoluto.
 */
export async function hostListDirs(
  root: string | null,
  home: string,
  path: unknown,
  limits: HostDirsLimits = HOST_ENV_LIMITS
): Promise<HostDirs> {
  const p = requirePath(path)
  let dir: string
  if (!p) dir = resolve(root || home)
  else if (p === '~') dir = resolve(home)
  else if (p.startsWith('~/') || p.startsWith('~\\')) dir = resolve(home, p.slice(2))
  else if (isAbsolute(p)) dir = resolve(p)
  else throw new HostEnvError('invalid', 'Use um caminho absoluto.')
  let dirents: import('fs').Dirent[]
  try {
    const st = await fs.stat(dir)
    if (!st.isDirectory()) throw new HostEnvError('missing', 'Não é uma pasta.')
    dirents = await fs.readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (e instanceof HostEnvError) throw e
    if (isErrno(e, 'EACCES', 'EPERM'))
      throw new HostEnvError('denied', 'Sem permissão para ler a pasta.')
    throw new HostEnvError('missing', 'Pasta não encontrada.')
  }
  const names: string[] = []
  for (const d of dirents) {
    if (d.isDirectory()) names.push(d.name)
    else if (d.isSymbolicLink()) {
      try {
        if ((await fs.stat(join(dir, d.name))).isDirectory()) names.push(d.name)
      } catch {
        /* link quebrado */
      }
    }
  }
  names.sort(collator.compare)
  const entries: HostDirs['entries'] = []
  let bytes = 200
  let truncated = false
  for (const name of names) {
    const e: HostDirs['entries'][number] = name.startsWith('.') ? { name, hidden: true } : { name }
    bytes += JSON.stringify(e).length + 1
    if (entries.length >= limits.dirsMaxEntries || bytes > limits.dirsMaxJsonBytes) {
      truncated = true
      break
    }
    entries.push(e)
  }
  const up = dirname(dir)
  return { dir, parent: up === dir ? null : up, home, truncated, entries }
}

/** `chat.root`: caminho absoluto de uma pasta existente e legível → o caminho a gravar. */
export async function checkRootPath(path: unknown): Promise<string> {
  const p = requirePath(path)
  if (!p) throw new HostEnvError('invalid', 'Caminho inválido.')
  if (!isAbsolute(p)) throw new HostEnvError('invalid', 'Use um caminho absoluto.')
  const abs = resolve(p)
  try {
    const st = await fs.stat(abs)
    if (!st.isDirectory()) throw new HostEnvError('missing', 'Não é uma pasta.')
  } catch (e) {
    if (e instanceof HostEnvError) throw e
    if (isErrno(e, 'EACCES', 'EPERM'))
      throw new HostEnvError('denied', 'Sem permissão para ler a pasta.')
    throw new HostEnvError('missing', 'Pasta não encontrada.')
  }
  try {
    await fs.access(abs, constants.R_OK | (process.platform === 'win32' ? 0 : constants.X_OK))
    await fs.readdir(abs)
  } catch {
    throw new HostEnvError('denied', 'Sem permissão para ler a pasta.')
  }
  return abs
}

/** `fs.dirs` com a raiz efetiva do chat. */
export async function dirsReply(
  src: HostEnvSources,
  chatId: string,
  p: Record<string, unknown>,
  limits?: HostDirsLimits
): Promise<HostDirs> {
  checkChat(chatId, p)
  const root = src.chatRoot(chatId)
  if (!root) throw new HostEnvError('missing', 'Chat não encontrado neste dispositivo.')
  return hostListDirs(root.cwd, src.home(), p.path, limits)
}

/** `chat.root`: valida e grava (as consequências no sync ficam com quem chama — host.ts). */
export async function chatRootReply(
  src: HostEnvSources,
  chatId: string,
  p: Record<string, unknown>
): Promise<{ cwd: string }> {
  checkChat(chatId, p)
  if (!src.chatRoot(chatId))
    throw new HostEnvError('missing', 'Chat não encontrado neste dispositivo.')
  const cwd = await checkRootPath(p.path)
  await src.applyRoot(chatId, cwd)
  return { cwd }
}
