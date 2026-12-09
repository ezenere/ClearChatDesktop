// Motor "Claude Code (assinatura)" (plano-assinaturas.md §2): o ClearChat dirige o `claude` OFICIAL,
// instalado e logado pelo usuário, no modo headless documentado (`-p` com JSON em stream). O
// SDK do Agent faz o mesmo por baixo, mas traz ~400 MB de binários e três dependências; o
// protocolo do CLI basta.
//
// - Assinatura, nunca API: o ambiente do processo filho é montado por lista (sem ANTHROPIC_*), e o
//   "Testar" confere `account.apiProvider` no `initialize`. O app nunca lê nem guarda o token.
// - Só o que o ClearChat manda: `--system-prompt-file` (substitui o prompt), `--tools ""` (zero
//   tools nativas), `--setting-sources ""` + CLAUDE_CODE_DISABLE_CLAUDE_MDS (nada de CLAUDE.md,
//   settings ou hooks do usuário), CLAUDE_CODE_DISABLE_ATTACHMENTS (sem lembretes de ambiente,
//   data, e-mail…), ENABLE_TOOL_SEARCH=false (sem a tool fantasma da busca). Verificado em
//   2026-12-01 (claude 2.1.333): sobra no system só a linha fixa do SDK (`CLAUDE_CODE_PREFIX`).
//   Busca de tools: a versão LOCAL do app (compactas + `tool_search` pela ponte). A busca do CLI
//   (`ToolSearch`, ENABLE_TOOL_SEARCH=true + `--tools …,ToolSearch` + `_meta anthropic/alwaysLoad`)
//   foi avaliada com o CLI real em 2026-12-07 (claude 2.1.337 — vinci-runtime/research/toolsearch):
//   mesmas idas e voltas e os mesmos argumentos, ~1,6–2 mil tokens a menos por chamada com ~29 tools,
//   mas com CLAUDE_CODE_DISABLE_ATTACHMENTS o CLI não anuncia as adiadas (o modelo não achou uma tool
//   não nomeada sem a lista no prompt) e as chamadas `ToolSearch`/`tool_reference` entrariam no
//   histórico canônico. Fica desligada.
// - Histórico: a sessão do Claude Code é um JSONL cujo `message` é o formato da Messages API —
//   o ClearChat escreve a sessão a partir do histórico canônico (`claudeSessionLines`) e retoma
//   pelo caminho absoluto (`--resume <arquivo>`). Tool calls de outros provedores entram como
//   `tool_use`/`tool_result` nativos (nome `mcp__tools__<tool>`; as de `read_file` como a `Read`
//   nativa — `CLAUDE_NATIVE_TOOLS`), com imagens e PDFs.
import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { delimiter, join } from 'path'
import { randomUUID } from 'crypto'
import type { EngineQuotaWindow } from '@shared/types'

/** Linha que o Claude Code sempre põe antes do nosso system prompt (não dá para tirar). */
export const CLAUDE_CODE_PREFIX = "You are a Claude agent, built on Anthropic's Claude Agent SDK."

/**
 * Nome do servidor MCP da ponte (as tools viram `mcp__tools__<tool>`). Neutro de propósito: o
 * modelo vê esse nome em todas as tools — não deve revelar o app (só o prompt do usuário diz).
 */
export const BRIDGE_SERVER = 'tools'
export const CLAUDE_TOOL_PREFIX = `mcp__${BRIDGE_SERVER}__`

/**
 * Tempo-limite (ms) de cada chamada à ponte na config MCP do Claude Code. Sem ele, o cliente HTTP
 * do CLI (2.1.337) desiste de uma `tools/call` cujos cabeçalhos não chegam em 60 s (e de qualquer
 * uma após 5 min sem dados) — e a chamada pode esperar o usuário (aprovação, ask_user) ou um
 * subagente. Este valor (o mesmo teto padrão do próprio CLI, ~27 h) vale para os três limites;
 * cancelar continua sendo do ClearChat (parar o turno).
 */
export const BRIDGE_TOOL_TIMEOUT_MS = 100_000_000

/**
 * Tools NATIVAS do Claude Code que o app libera (`--tools`): vão e voltam com o nome delas (a cópia
 * enviada já leva as chamadas de `read_file` como `Read` — engines/readerCalls.ts).
 */
export const CLAUDE_NATIVE_TOOLS: ReadonlySet<string> = new Set(['Read'])

/** Nome da tool como o modelo do Claude Code vê ↔ nome no ClearChat. */
export const toClaudeToolName = (name: string): string =>
  name.startsWith(CLAUDE_TOOL_PREFIX) || CLAUDE_NATIVE_TOOLS.has(name)
    ? name
    : CLAUDE_TOOL_PREFIX + name
export const fromClaudeToolName = (name: string): string =>
  name.startsWith(CLAUDE_TOOL_PREFIX) ? name.slice(CLAUDE_TOOL_PREFIX.length) : name

// ---------------- binário e ambiente ----------------

/**
 * Caminho do `claude`: o PATH do usuário (o do shell de login — o app aberto pelo menu pode não
 * ter `~/.local/bin`), depois os lugares do instalador oficial.
 */
export function findClaudeBinary(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync
): string | null {
  const win = platform === 'win32'
  const names = win ? ['claude.exe', 'claude.cmd'] : ['claude']
  const home = env.HOME || env.USERPROFILE || ''
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : delimiter).filter(Boolean)
  if (home) dirs.push(join(home, '.local', 'bin'), join(home, '.claude', 'local'))
  for (const d of dirs) for (const n of names) if (exists(join(d, n))) return join(d, n)
  return null
}

/** Variáveis do ambiente do usuário que o processo filho recebe (o resto fica de fora). */
const PASS_ENV = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'SHELL',
  'LANG',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  // Windows
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'ProgramData',
  'ProgramFiles'
]

/**
 * Ambiente do `claude`: só a lista acima (+ LC_*) e as chaves que cortam o que o Claude Code
 * injetaria. NUNCA leva ANTHROPIC_API_KEY/AUTH_TOKEN: em `-p` a chave vence o login e a cobrança
 * iria para a API sem ninguém perceber. `maxOutputTokens` = o max_tokens do chat, se definido.
 */
export function claudeEnv(
  user: Record<string, string | undefined>,
  opts: { maxOutputTokens?: number } = {}
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of PASS_ENV) {
    const v = user[k]
    if (v) env[k] = v
  }
  for (const [k, v] of Object.entries(user)) if (k.startsWith('LC_') && v) env[k] = v
  if (!env.TERM) env.TERM = 'dumb'
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  env.CLAUDE_CODE_DISABLE_ATTACHMENTS = '1'
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1'
  env.ENABLE_TOOL_SEARCH = 'false'
  // cache do prompt de 1 h fixo (CLI 2.1.337: a variável vence a lista de modelos que o servidor
  // manda — motivo "env"; assinantes já usam 1 h por essa lista, aqui não depende dela)
  env.CLAUDE_CODE_PROMPT_CACHE_TTL = '1h'
  if (opts.maxOutputTokens && opts.maxOutputTokens > 0)
    env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(Math.floor(opts.maxOutputTokens))
  return env
}

/**
 * Ambiente da LEITURA DE USO (`get_usage`, sem modelo): o de `claudeEnv` SEM
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. 2026-12-07 ("o uso do Claude só aparece depois de
 * mandar mensagem"): no CLI 2.1.337 esse modo ("essential-traffic-only") bloqueia o
 * `GET /api/oauth/usage` antes de sair, e o `get_usage` só responde com o retrato que outro `claude`
 * gravou em `~/.claude.json` (`cachedUsageUtilization`, válido por 1 h); sem retrato recente →
 * `rate_limits: null`, e o chip só aparecia com o aviso de cota de um turno. No lugar, só cortamos
 * telemetria, relatório de erro e atualização automática.
 */
export function claudeUsageEnv(env: Record<string, string>): Record<string, string> {
  const out = { ...env }
  delete out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
  out.DISABLE_TELEMETRY = '1'
  out.DISABLE_ERROR_REPORTING = '1'
  out.DISABLE_AUTOUPDATER = '1'
  return out
}

// ---------------- argumentos ----------------

export interface ClaudeMcp {
  url: string
  headers: Record<string, string>
}

export interface ClaudeArgsInput {
  model: string
  effort?: string | null
  systemPromptFile: string
  /** Sessão a retomar (id; o arquivo fica em `claudeProjectsDir(cwd)`). */
  resume?: string | null
  /** Sessão nova com este id (1º turno, sem histórico para importar). */
  sessionId?: string | null
  /** Ponte MCP com as tools do ClearChat; null = sem tools (chamadas laterais). */
  mcp?: ClaudeMcp | null
  /** false = `--no-session-persistence` (chamadas laterais: nada fica gravado). */
  persist?: boolean
  /**
   * Tool Read NATIVA (substitui a `read_file` do ClearChat): só leitura, liberada só em `dirs` (a
   * raiz do chat, as saídas grandes das tools) e nos resultados de tool que o Claude Code salva em
   * `<projectsDir>/<sessão>/tool-results/` (PDF devolvido por uma tool). Fora disso a leitura pede
   * permissão e, sem ninguém para aprovar no modo headless, é negada. null = sem tools nativas.
   */
  read?: { projectsDir: string; dirs: string[] } | null
}

const slashPath = (d: string): string => d.replace(/\\/g, '/').replace(/\/+$/, '')
/**
 * Caminho absoluto numa regra de permissão do Claude Code: `//caminho`. No Windows o Claude Code
 * compara na forma POSIX ("C:\Users\alice becomes /c/Users/alice" —
 * https://code.claude.com/docs/en/permissions): `C:\x\y` → `//c/x/y` (letra minúscula; `//C:/x/y`
 * nunca casava e a Read pedia permissão, negada no modo headless).
 */
export const ruleAbs = (d: string): string => {
  const p = slashPath(d)
  const drive = /^([A-Za-z]):(?=\/|$)/.exec(p)
  if (drive) return `//${drive[1].toLowerCase()}${p.slice(2)}`
  return `/${p.startsWith('/') ? '' : '/'}${p}`
}

/**
 * Regras de permissão da Read nativa (pastas do chat + resultados de tool salvos). Uma entrada com
 * `*` é um padrão de arquivos (os logs de processo do chat) e vale como está.
 */
export function readRules(read: { projectsDir: string; dirs: string[] }): string[] {
  return [
    ...read.dirs
      .filter(Boolean)
      .map((d) => (d.includes('*') ? `Read(${ruleAbs(d)})` : `Read(${ruleAbs(d)}/**)`)),
    `Read(${ruleAbs(read.projectsDir)}/*/tool-results/**)`
  ]
}

export function claudeArgs(i: ClaudeArgsInput): string[] {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--tools',
    i.read ? 'Read' : '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--disable-slash-commands',
    '--system-prompt-file',
    i.systemPromptFile,
    // o prompt atual a cada turno (o ClearChat pode mudar o prompt entre turnos — persona, memória)
    '--system-prompt-snapshot',
    'off',
    '--settings',
    JSON.stringify({ autoCompactEnabled: false }),
    '--model',
    i.model
  ]
  if (i.effort) args.push('--effort', i.effort)
  if (i.mcp) {
    args.push(
      '--mcp-config',
      JSON.stringify({
        mcpServers: {
          [BRIDGE_SERVER]: {
            type: 'http',
            url: i.mcp.url,
            headers: i.mcp.headers,
            timeout: BRIDGE_TOOL_TIMEOUT_MS
          }
        }
      }),
      // a aprovação de cada chamada é do ClearChat (executeTool), não do Claude Code
      '--allowedTools',
      `mcp__${BRIDGE_SERVER}`
    )
  }
  if (i.read) args.push('--allowedTools', ...readRules(i.read))
  if (i.resume) args.push('--resume', i.resume)
  else if (i.sessionId) args.push('--session-id', i.sessionId)
  if (i.persist === false) args.push('--no-session-persistence')
  return args
}

// ---------------- sessão importada ----------------

/**
 * Pasta onde o Claude Code guarda as sessões de uma pasta de trabalho: `<config>/projects/<cwd com
 * cada caractere não alfanumérico trocado por '-'>` (conferido nas sessões desta máquina em
 * 2026-12-01). A pasta de trabalho do motor é do ClearChat e curta — o nome é previsível também no
 * Windows. Retomar pelo id acha o arquivo aí e continua gravando nele.
 */
export function claudeProjectsDir(cwd: string, env: Record<string, string | undefined>): string {
  const config = env.CLAUDE_CONFIG_DIR || join(env.HOME || env.USERPROFILE || '', '.claude')
  return join(config, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
}

export type ClaudeBlock = Record<string, unknown> & { type: string }
export interface ClaudeMessage {
  role: 'user' | 'assistant'
  content: ClaudeBlock[]
}

/** Bloco sem `cache_control` (quem marca o cache é o Claude Code) e com o nome da tool da ponte. */
function cleanBlock(b: ClaudeBlock): ClaudeBlock {
  const out: ClaudeBlock = { ...b }
  delete out.cache_control
  if (out.type === 'tool_use' && typeof out.name === 'string') out.name = toClaudeToolName(out.name)
  if (out.type === 'tool_result' && Array.isArray(out.content))
    out.content = (out.content as ClaudeBlock[]).map(cleanBlock)
  return out
}

/**
 * Linhas JSONL de uma sessão do Claude Code com o histórico dado (formato Messages API, já
 * alternando user/assistant — `toAnthropicMessages`). Envelope mínimo das entradas `user` e
 * `assistant` (inspecionado em 2026-12-01: `parentUuid` encadeia a conversa; o resto do que o
 * Claude Code grava são metadados dele).
 */
export function claudeSessionLines(input: {
  sessionId: string
  cwd: string
  version: string
  messages: ClaudeMessage[]
  /** Modelo que aparece nas respostas importadas (só informativo). */
  model?: string
  now?: number
  uuid?: () => string
}): string {
  const uuid = input.uuid ?? randomUUID
  const t0 = input.now ?? Date.now()
  let parent: string | null = null
  const lines: string[] = []
  input.messages.forEach((m, i) => {
    const id = uuid()
    const content = m.content.map(cleanBlock)
    const message =
      m.role === 'assistant'
        ? {
            id: `msg_import_${String(i).padStart(4, '0')}`,
            type: 'message',
            role: 'assistant',
            model: input.model ?? 'imported',
            content,
            stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        : { role: 'user', content }
    lines.push(
      JSON.stringify({
        parentUuid: parent,
        isSidechain: false,
        userType: 'external',
        cwd: input.cwd,
        sessionId: input.sessionId,
        version: input.version,
        type: m.role,
        message,
        uuid: id,
        timestamp: new Date(t0 + i).toISOString()
      })
    )
    parent = id
  })
  return lines.length ? lines.join('\n') + '\n' : ''
}

/**
 * Mensagem de usuário do stdin (stream-json). `uuid` = id nosso: o CLI avisa no stdout quando a
 * enfileira, a toma para o modelo e a conclui (`command_lifecycle`).
 */
export const stdinUserMessage = (content: ClaudeBlock[], uuid?: string): string =>
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: content.map(cleanBlock) },
    ...(uuid ? { uuid } : {})
  })

// ---------------- processo ----------------

/** Janela de cota da assinatura (evento `rate_limit_event`). */
export interface ClaudeRateLimit {
  status?: string
  rateLimitType?: string
  utilization?: number
  resetsAt?: number
  windows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }>
}

export interface ClaudeResult {
  ok: boolean
  /** `result.subtype` (success, error_max_turns, error_during_execution…) */
  subtype?: string
  sessionId?: string
  text?: string
  /** Erro legível (resultado com erro, processo que morreu, binário ausente). */
  error?: string
  aborted?: boolean
  usage?: Record<string, unknown>
  modelUsage?: Record<string, unknown>
}

export interface ClaudeRunHandlers {
  /** Eventos crus da Messages API (`stream_event.event`): message_start … message_stop. */
  onStreamEvent?: (ev: Record<string, unknown>) => void
  onRateLimit?: (r: ClaudeRateLimit) => void
  onInit?: (init: Record<string, unknown>) => void
  /** Mensagem de usuário que o Claude Code emite (resultados das tools que ELE rodou — o Read). */
  onUserMessage?: (msg: Record<string, unknown>) => void
  /**
   * Ciclo de uma mensagem do stdin que levou `uuid` (verificado no claude 2.1.337, só leitura do
   * binário): 'queued' (na fila dele) → 'started' (vai na próxima chamada ao modelo — absorvida no
   * turno em andamento ou abrindo um turno seguinte) → 'completed'; ou 'cancelled' / 'discarded' /
   * 'refused' (não vai).
   */
  onCommandLifecycle?: (uuid: string, state: string) => void
  /**
   * Fim de um turno do CLI (`result`). 'close' (padrão) = fecha o stdin e espera o processo sair;
   * 'wait' = mantém o stdin aberto (sobrou mensagem nossa na fila dele: ele roda outro turno com
   * ela); 'stop' = fecha e encerra o processo (sobrou mensagem que não deve mais rodar).
   */
  onResult?: (r: ClaudeResult) => 'close' | 'wait' | 'stop'
}

/** Escrita no stdin durante a execução (preenchida por `runClaude`). */
export interface ClaudeStdin {
  /** Escreve uma linha; false = o stdin já fechou. */
  write?: (line: string) => boolean
  /** Fecha o stdin (o processo termina o que tem e sai). */
  end?: () => void
}

/** 'wait' sem sinal do turno seguinte por esse tempo → fecha o stdin (nada ficou preso). */
const WAIT_IDLE_MS = 30_000

export function parseRateLimit(e: Record<string, unknown>): ClaudeRateLimit | null {
  const info = e.rate_limit_info as Record<string, unknown> | undefined
  if (!info || typeof info !== 'object') return null
  const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
  const windows: ClaudeRateLimit['windows'] = {}
  const uw = info.unifiedWindows as Record<string, Record<string, unknown>> | undefined
  if (uw && typeof uw === 'object')
    for (const [k, w] of Object.entries(uw))
      if (w && typeof w === 'object')
        windows[k] = {
          utilization: num(w.utilization),
          resetsAt: num(w.resetsAt),
          status: typeof w.status === 'string' ? w.status : undefined
        }
  return {
    status: typeof info.status === 'string' ? info.status : undefined,
    rateLimitType: typeof info.rateLimitType === 'string' ? info.rateLimitType : undefined,
    utilization: num(info.utilization),
    resetsAt: num(info.resetsAt),
    windows
  }
}

export interface ClaudeSpawn {
  bin: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

/**
 * Roda UM turno: escreve as linhas no stdin (mensagens de usuário / pedidos de controle), lê o
 * stdout (JSON por linha) até o `result` e fecha o stdin. Abortar = mata o processo (o que já
 * foi gravado no histórico do ClearChat fica; a sessão do motor é reescrita no próximo turno).
 * `stdin` recebe o `write` para mandar mais mensagens durante o turno (a fila do ClearChat);
 * `handlers.onResult` decide se o processo segue para outro turno com elas.
 */
export function runClaude(
  sp: ClaudeSpawn,
  stdinLines: string[],
  handlers: ClaudeRunHandlers,
  signal: AbortSignal,
  stdin?: ClaudeStdin
): Promise<ClaudeResult> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve({ ok: false, aborted: true, error: 'Cancelado.' })
    let settled = false
    let result: ClaudeResult | null = null
    let stderr = ''
    let buf = ''
    let stdinOpen = true
    let idle: NodeJS.Timeout | null = null
    /** 'stop': o que o processo ainda mandar (um turno seguinte já começando) é ignorado. */
    let stopped = false
    const child = spawn(sp.bin, sp.args, {
      cwd: sp.cwd,
      env: sp.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const endStdin = (): void => {
      if (idle) clearTimeout(idle)
      idle = null
      if (!stdinOpen) return
      stdinOpen = false
      child.stdin.end()
    }
    if (stdin) {
      stdin.write = (line) => {
        if (!stdinOpen || settled) return false
        child.stdin.write(line + '\n')
        return true
      }
      stdin.end = endStdin
    }
    const done = (r: ClaudeResult): void => {
      if (settled) return
      settled = true
      if (idle) clearTimeout(idle)
      signal.removeEventListener('abort', onAbort)
      resolve(r)
    }
    const onAbort = (): void => {
      child.kill('SIGTERM')
      setTimeout(() => child.exitCode == null && child.kill('SIGKILL'), 3000).unref()
      done({ ok: false, aborted: true, error: 'Cancelado.' })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const onLine = (line: string): void => {
      if (!line.trim() || stopped) return
      let e: Record<string, unknown>
      try {
        e = JSON.parse(line)
      } catch {
        return
      }
      const t = e.type
      // 'wait': o turno seguinte começou
      if (
        idle &&
        (t === 'stream_event' ||
          (t === 'system' && e.subtype === 'init') ||
          (t === 'command_lifecycle' && e.state === 'started'))
      ) {
        clearTimeout(idle)
        idle = null
      }
      if (t === 'command_lifecycle') {
        if (typeof e.command_uuid === 'string' && typeof e.state === 'string')
          handlers.onCommandLifecycle?.(e.command_uuid, e.state)
      } else if (t === 'stream_event' && e.event && typeof e.event === 'object') {
        // eventos de subagentes internos (parent_tool_use_id) não existem aqui: sem tools nativas
        handlers.onStreamEvent?.(e.event as Record<string, unknown>)
      } else if (t === 'rate_limit_event') {
        const r = parseRateLimit(e)
        if (r) handlers.onRateLimit?.(r)
      } else if (t === 'user' && e.message && typeof e.message === 'object') {
        handlers.onUserMessage?.(e.message as Record<string, unknown>)
      } else if (t === 'system' && e.subtype === 'init') {
        handlers.onInit?.(e)
      } else if (t === 'result') {
        const isError = e.is_error === true || (e.subtype && e.subtype !== 'success')
        result = {
          ok: !isError,
          subtype: typeof e.subtype === 'string' ? e.subtype : undefined,
          sessionId: typeof e.session_id === 'string' ? e.session_id : undefined,
          text: typeof e.result === 'string' ? e.result : undefined,
          usage: (e.usage as Record<string, unknown>) ?? undefined,
          modelUsage: (e.modelUsage as Record<string, unknown>) ?? undefined,
          ...(isError
            ? {
                error:
                  (typeof e.result === 'string' && e.result) ||
                  (Array.isArray(e.errors) && e.errors.join('; ')) ||
                  `o Claude Code terminou com erro (${String(e.subtype ?? 'sem detalhe')})`
              }
            : {})
        }
        const next = handlers.onResult?.(result) ?? 'close'
        if (next === 'wait' && stdinOpen) {
          // sobrou mensagem nossa na fila do CLI: ele abre outro turno com ela (sem sinal → fecha)
          idle = setTimeout(endStdin, WAIT_IDLE_MS)
          idle.unref?.()
          return
        }
        // o turno acabou: fecha o stdin (o processo sai sozinho)
        endStdin()
        if (next === 'stop') {
          stopped = true
          child.kill('SIGTERM')
        }
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buf += chunk
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        try {
          onLine(line)
        } catch (e) {
          // falha do lado do ClearChat ao tratar um evento: o turno termina com erro (sem travar)
          child.kill('SIGTERM')
          done({ ok: false, error: `falha ao tratar a resposta: ${(e as Error)?.message ?? e}` })
          return
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c: string) => {
      stderr = (stderr + c).slice(-4000)
    })
    child.on('error', (err) =>
      done({
        ok: false,
        error:
          (err as NodeJS.ErrnoException).code === 'ENOENT'
            ? `o Claude Code não foi encontrado em ${sp.bin}`
            : `falha ao iniciar o Claude Code: ${err.message}`
      })
    )
    child.on('close', (code) => {
      if (buf.trim()) onLine(buf)
      if (result) return done(result)
      const tail = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 600)
      done({
        ok: false,
        error: `o Claude Code saiu sem resposta (código ${code ?? '?'})${tail ? `: ${tail}` : ''}`
      })
    })
    child.stdin.on('error', () => {})
    child.stdin.on('close', () => {
      stdinOpen = false
    })
    for (const l of stdinLines) child.stdin.write(l + '\n')
  })
}

// ---------------- informações da conta e modelos (sem chamar modelo) ----------------

export interface ClaudeModelOption {
  value: string
  displayName: string
  description?: string
  supportedEffortLevels?: string[]
}

export interface ClaudeInfo {
  version?: string
  models: ClaudeModelOption[]
  /** 'firstParty' = conta claude.ai; outros = API/nuvem. Nunca guardamos o e-mail. */
  apiProvider?: string
  subscriptionType?: string
  loggedIn: boolean
}

/**
 * Um pedido do protocolo de controle (`initialize`, `get_usage`…) a um `claude` novo, sem mensagem
 * de usuário — não chama o modelo (não gasta cota). Devolve a resposta interna.
 */
export function claudeControl(
  sp: Omit<ClaudeSpawn, 'args'>,
  request: Record<string, unknown>,
  signal: AbortSignal = AbortSignal.timeout(20_000)
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const args = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--tools',
      '',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--no-session-persistence'
    ]
    const child = spawn(sp.bin, args, {
      cwd: sp.cwd,
      env: sp.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    let buf = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      child.stdin.end()
      setTimeout(() => child.exitCode == null && child.kill('SIGTERM'), 2000).unref()
      fn()
    }
    const onAbort = (): void => {
      child.kill('SIGTERM')
      finish(() => reject(new Error('o Claude Code não respondeu a tempo')))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c: string) => {
      buf += c
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        let e: Record<string, unknown>
        try {
          e = JSON.parse(line)
        } catch {
          continue
        }
        if (e.type !== 'control_response') continue
        const outer = (e.response ?? {}) as Record<string, unknown>
        if (outer.subtype === 'error')
          return finish(() =>
            reject(new Error(String(outer.error ?? 'erro no pedido de controle')))
          )
        return finish(() => resolve((outer.response ?? outer) as Record<string, unknown>))
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c: string) => (stderr = (stderr + c).slice(-2000)))
    child.on('error', (err) =>
      finish(() =>
        reject(
          new Error(
            (err as NodeJS.ErrnoException).code === 'ENOENT'
              ? `o Claude Code não foi encontrado em ${sp.bin}`
              : err.message
          )
        )
      )
    )
    child.on('close', (code) =>
      finish(() =>
        reject(
          new Error(
            `o Claude Code saiu sem responder (código ${code ?? '?'})${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`
          )
        )
      )
    )
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'c1', request }) + '\n')
  })
}

/**
 * `initialize` do protocolo de controle: versão, modelos (com níveis de esforço) e o tipo da conta
 * — sem chamar o modelo (não gasta cota).
 */
export async function claudeInfo(
  sp: Omit<ClaudeSpawn, 'args'>,
  signal?: AbortSignal
): Promise<ClaudeInfo> {
  const r = await claudeControl(sp, { subtype: 'initialize' }, signal)
  const account = (r.account ?? {}) as Record<string, unknown>
  const models = Array.isArray(r.models)
    ? (r.models as Record<string, unknown>[])
        .filter((m) => typeof m.value === 'string')
        .map((m) => ({
          value: m.value as string,
          displayName: typeof m.displayName === 'string' ? m.displayName : (m.value as string),
          ...(typeof m.description === 'string' ? { description: m.description } : {}),
          ...(Array.isArray(m.supportedEffortLevels)
            ? { supportedEffortLevels: (m.supportedEffortLevels as unknown[]).map(String) }
            : {})
        }))
    : []
  return {
    version: typeof r.claude_code_version === 'string' ? r.claude_code_version : undefined,
    models,
    apiProvider: typeof account.apiProvider === 'string' ? account.apiProvider : undefined,
    subscriptionType:
      typeof account.subscriptionType === 'string' ? account.subscriptionType : undefined,
    loggedIn: !!(account.subscriptionType || account.apiProvider)
  }
}

/** Rótulos das janelas de cota do Claude (o resto usa o nome do servidor). */
const CLAUDE_WINDOW_LABEL: Record<string, string> = {
  five_hour: '5 h',
  session: '5 h',
  seven_day: 'semana',
  weekly_all: 'semana',
  seven_day_opus: 'semana (Opus)',
  seven_day_sonnet: 'semana (Sonnet)'
}

/** Grupo de uma linha de `limits[]` → rótulo (o servidor manda em inglês). */
const CLAUDE_GROUP_LABEL: Record<string, string> = { session: '5 h', weekly: 'semana' }

/** Nome do escopo de uma linha (`weekly_scoped`: o modelo ou a superfície — ex.: "Fable"). */
function scopeName(scope: unknown): string {
  const s = scope as Record<string, { display_name?: unknown } | null> | null
  const n = s?.model?.display_name ?? s?.surface?.display_name
  return typeof n === 'string' ? n.trim() : ''
}

/**
 * Resposta do `get_usage` → janelas (percentual usado 0–100). Aceita os dois formatos vistos: o
 * corpo do servidor (`five_hour`/`seven_day` com `utilization` 0–100) e `limits[]` (tipos do SDK;
 * no CLI 2.1.337, `weekly_all` e `weekly_scoped` com o modelo no `scope`). `rate_limits: null` (o
 * CLI ainda não leu o uso, ou a conta não tem limites de plano) → nenhuma janela.
 */
export function parseClaudeUsage(r: Record<string, unknown>): EngineQuotaWindow[] {
  if (r.rate_limits === null) return []
  const rl = (r.rate_limits ?? r) as Record<string, unknown>
  const out: EngineQuotaWindow[] = []
  const at = (v: unknown): number | undefined => {
    const t = typeof v === 'string' ? Date.parse(v) : NaN
    return Number.isFinite(t) ? t : undefined
  }
  if (Array.isArray(rl.limits)) {
    for (const l of rl.limits as Record<string, unknown>[]) {
      if (typeof l.percent !== 'number') continue
      const kind = String(l.kind ?? l.group ?? out.length)
      const scope = scopeName(l.scope)
      const base =
        CLAUDE_WINDOW_LABEL[kind] ??
        CLAUDE_GROUP_LABEL[String(l.group)] ??
        String(l.label ?? l.group ?? l.kind ?? '?')
      let id = scope ? `${kind}:${scope}` : kind
      if (out.some((w) => w.id === id)) id = `${id}:${out.length}`
      out.push({
        id,
        label: scope ? `${base} (${scope})` : base,
        usedPercent: l.percent,
        ...(at(l.resets_at) ? { resetsAt: at(l.resets_at) } : {})
      })
    }
    return out
  }
  for (const [k, v] of Object.entries(rl)) {
    const w = v as Record<string, unknown> | null
    if (!w || typeof w !== 'object' || typeof w.utilization !== 'number') continue
    if (!CLAUDE_WINDOW_LABEL[k]) continue
    out.push({
      id: k,
      label: CLAUDE_WINDOW_LABEL[k],
      usedPercent: w.utilization,
      ...(at(w.resets_at) ? { resetsAt: at(w.resets_at) } : {})
    })
  }
  return out
}

/**
 * Quando o uso da resposta do `get_usage` foi medido (ms): o maior `as_of` em `rate_limits` ou num
 * objeto logo dentro dele (no CLI 2.1.337, `rate_limits.seven_day_breakdown.as_of`). Igual à hora
 * atual quando o CLI acabou de buscar; mais velho quando respondeu com o retrato guardado (até 1 h).
 * undefined = a resposta não diz.
 */
export function claudeUsageAsOf(r: Record<string, unknown>): number | undefined {
  const rl = r.rate_limits
  if (!rl || typeof rl !== 'object') return undefined
  let best: number | undefined
  const take = (v: unknown): void => {
    const t = typeof v === 'string' ? Date.parse(v) : NaN
    if (Number.isFinite(t) && (best === undefined || t > best)) best = t
  }
  const o = rl as Record<string, unknown>
  take(o.as_of)
  for (const v of Object.values(o))
    if (v && typeof v === 'object' && !Array.isArray(v)) take((v as Record<string, unknown>).as_of)
  return best
}

/** `rate_limit_event` de um turno → janelas (utilização 0–1 → %; reset em segundos → ms). */
export function rateLimitWindows(r: ClaudeRateLimit): EngineQuotaWindow[] {
  return Object.entries(r.windows ?? {})
    .filter(([, w]) => typeof w.utilization === 'number')
    .map(([k, w]) => ({
      id: k,
      label: CLAUDE_WINDOW_LABEL[k] ?? k,
      usedPercent: Math.round((w.utilization ?? 0) * 1000) / 10,
      ...(w.resetsAt ? { resetsAt: w.resetsAt * 1000 } : {})
    }))
}

/** Plano da conta do Claude Code (sem assinatura = conta de API → a cobrança seria por token). */
export function claudeAccountProblem(info: ClaudeInfo): string | null {
  if (!info.loggedIn)
    return 'O Claude Code não está logado neste computador — rode `claude` no terminal e faça o login com a sua conta Claude.'
  if (info.apiProvider && info.apiProvider !== 'firstParty')
    return `O Claude Code está configurado para ${info.apiProvider} (nuvem/API), não para a assinatura Claude.`
  if (!info.subscriptionType)
    return 'O Claude Code está logado sem assinatura (conta de API): a cobrança seria por token. Faça o login com a conta Claude (Pro/Max).'
  return null
}
