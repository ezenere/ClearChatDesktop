// Ambiente MCP (protocolo 1.30.0, docs/SYNC_PROTOCOL.md §25): uma pasta deste computador que um
// assistente externo (ex.: Claude Duet) usa por <servidor>/mcp, com as próprias aprovações. É guardado
// como um chat (`ChatConfig.mcpEnvironment`), mas nenhum modelo roda nele. Regras puras.
import {
  isInsideRoot,
  isReadOnlyTokens,
  normalizePath,
  writeTargets,
  type SafetyCtx
} from './approvalSafety'
import type { ShellCommand } from './shellParse'
import type {
  ApprovalCheck,
  ApprovalItem,
  ApprovalScript,
  Chat,
  ChatConfig,
  McpEnvironment,
  ToolName
} from './types'

export const isEnvironment = (chat: Pick<Chat, 'config'> | null | undefined): boolean =>
  !!chat?.config.mcpEnvironment

/** As tools que o assistente alcança (as outras do app não existem para ele). */
export const ENVIRONMENT_TOOLS: ToolName[] = [
  'shell',
  'shell_logs',
  'shell_list',
  'shell_stop',
  'list_dir',
  'read_file',
  'search_files',
  'find_files',
  'write_file',
  'edit_file'
]

/** Itens de aprovação que existem num ambiente. */
export const ENVIRONMENT_ITEMS: ApprovalItem[] = ['commands', 'processes', 'writeFile', 'editFile']

/** Itens de aprovação que valem nesta config (num ambiente, só os das tools dele). */
export const itemsIn = (
  cfg: Pick<ChatConfig, 'mcpEnvironment'> | null | undefined,
  items: readonly ApprovalItem[]
): ApprovalItem[] =>
  cfg?.mcpEnvironment ? items.filter((i) => ENVIRONMENT_ITEMS.includes(i)) : [...items]

export function normalizeEnvironment(v: unknown): McpEnvironment {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  return {
    purpose: typeof o.purpose === 'string' ? o.purpose : '',
    ...(o.paused === true ? { paused: true } : {})
  }
}

/** O que é fixo num ambiente, seja qual for a origem da config. */
export const environmentConfig = (env: unknown): Partial<ChatConfig> => ({
  mcpEnvironment: normalizeEnvironment(env),
  enabledTools: [...ENVIRONMENT_TOOLS],
  toolsCompact: false
})

// ---------------- o que dá para ver antes de rodar ----------------

/** Trazem arquivos que ninguém viu ainda. */
const BRINGS_FILES =
  /^(?:git\s+(?:.*\s)?(?:pull|clone|checkout|switch|merge|rebase|reset|restore|stash|apply|am|cherry-pick)|gh|curl|wget|tar|unzip|7z|rsync|scp|sftp|aws|gsutil|rclone)\b/
/** Mudam o diretório de um jeito que a prévia do script não segue. */
const MOVES_DIR =
  /(?:^|[\s;&|(])(?:pushd|popd)\b|\benv\b[^;&|\n]*\s(?:-C|--chdir)|(?:^|[\s;&|(])cd\s+-\S/

/** Por que o card aparece; `at` = o sub-comando culpado (sem ele, vale para o comando inteiro). */
export interface MustAsk {
  why: string
  at?: number
}

const UNREADABLE: Partial<Record<ApprovalScript['status'], string>> = {
  missing: 'ainda não existe: não dá para ver o que vai rodar',
  binary: 'é binário: não dá para ver o que vai rodar',
  notfile: 'não é um arquivo comum',
  remote: 'fica em outra máquina: não dá para ver o que vai rodar',
  error: 'é grande demais ou não abre: não dá para ver o que vai rodar'
}

/**
 * O script mostrado no pedido pode não ser o que vai rodar, ou não dá para vê-lo inteiro? Devolve por quê
 * e em qual sub-comando (o card pergunta) ou null. Um programa compilado chamado direto não conta: não há
 * texto a ver, o juiz recebe o que ele é, e o código-fonte que o assistente gravou é mostrado à parte. `check` com os scripts lidos inteiros; `cmds` = os mesmos sub-comandos, na
 * mesma ordem; `known` = essa versão já foi liberada antes.
 */
export function hiddenScript(
  command: string,
  check: ApprovalCheck,
  cmds: readonly ShellCommand[],
  ctx: SafetyCtx,
  known: (sha: string) => boolean
): MustAsk | null {
  let cwd = ctx.cwd
  const changed: string[] = []
  let brings = false
  for (const [at, it] of check.items.entries()) {
    const cmd = cmds[at]
    const s = it.script
    if (s && s.status !== 'inline') {
      const name = s.path ?? 'o script'
      if (brings)
        return {
          at,
          why: `baixa ou troca arquivos e executa ${name} no mesmo comando (separado, dá para ver o que vai rodar)`
        }
      if (s.resolved && changed.some((t) => isInsideRoot(t, s.resolved!)))
        return { at, why: `troca ${name} e o executa no mesmo comando` }
      if (MOVES_DIR.test(command) && !/^[/~]/.test(name))
        return {
          at,
          why: `muda de pasta de um jeito que não dá para seguir: ${name} pode ser outro arquivo`
        }
      const program = !!s.exe && cmd?.tokens[0] === s.path
      if (!program && !(s.sha && known(s.sha))) {
        if (s.status !== 'ok') return { at, why: `${name} ${UNREADABLE[s.status] ?? 'não abre'}` }
        if (s.truncated)
          return { at, why: `${name} é longo demais para o Smart-Approve ver inteiro` }
      }
    }
    brings ||= BRINGS_FILES.test(it.text)
    const cd = !it.depth && !it.group ? /^cd\s+(\S+)$/.exec(it.text) : null
    if (cd) cwd = normalizePath(cd[1], { ...ctx, cwd })
    for (const w of cmd ? writeTargets(cmd) : [])
      if (w.op !== 'perm') changed.push(normalizePath(w.target, { ...ctx, cwd }))
  }
  return null
}

/** Só lê (nada do que o assistente gravou pode ser executado por ele). */
export const onlyReads = (cmds: readonly ShellCommand[], ctx: SafetyCtx): boolean =>
  cmds.length > 0 &&
  cmds.every((c) => !c.unsafe && !c.role && isReadOnlyTokens(c.tokens, { ...ctx, external: false }))
