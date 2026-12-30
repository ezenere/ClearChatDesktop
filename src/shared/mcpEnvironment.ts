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
  Chat,
  ChatConfig,
  McpEnvironment,
  ToolName
} from './types'

export const PURPOSE_MAX_CHARS = 2000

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
    purpose: typeof o.purpose === 'string' ? o.purpose.slice(0, PURPOSE_MAX_CHARS) : '',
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

/**
 * O script mostrado no pedido pode não ser o que vai rodar, ou não dá para vê-lo inteiro? Devolve por quê
 * (o card pergunta) ou null. `check` com os scripts lidos inteiros; `cmds` = os mesmos sub-comandos, na
 * mesma ordem; `known` = essa versão já foi liberada antes.
 */
export function hiddenScript(
  command: string,
  check: ApprovalCheck,
  cmds: readonly ShellCommand[],
  ctx: SafetyCtx,
  known: (sha: string) => boolean
): string | null {
  let cwd = ctx.cwd
  const changed: string[] = []
  let brings = false
  for (const [i, it] of check.items.entries()) {
    const cmd = cmds[i]
    const s = it.script
    if (s && s.status !== 'inline') {
      const name = s.path ?? 'o script'
      if (brings)
        return `baixa ou troca arquivos e executa ${name} no mesmo comando (separado, dá para ver o que vai rodar)`
      if (s.resolved && changed.some((t) => isInsideRoot(t, s.resolved!)))
        return `troca ${name} e o executa no mesmo comando`
      if (MOVES_DIR.test(command) && !/^[/~]/.test(name))
        return `muda de pasta de um jeito que não dá para seguir: ${name} pode ser outro arquivo`
      if (!(s.sha && known(s.sha))) {
        if (s.status !== 'ok') return `não dá para ler ${name}`
        if (s.truncated) return `${name} é longo demais para o Smart-Approve ver inteiro`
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
