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
import { dirsAfter } from './scriptPreview'
import { analyzeShell, type ShellCommand } from './shellParse'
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

export const DESCRIPTION_MAX = 300
export const environmentDescription = (v: unknown): string =>
  typeof v === 'string'
    ? v
        .replace(/[\s\p{Cc}]+/gu, ' ')
        .trim()
        .slice(0, DESCRIPTION_MAX)
    : ''

export function normalizeEnvironment(v: unknown): McpEnvironment {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const description = environmentDescription(o.description)
  return {
    purpose: typeof o.purpose === 'string' ? o.purpose : '',
    ...(description ? { description } : {}),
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

/** Gravar em `target` pode trocar `script`? Um nome com variável, glob ou chaves vale por tudo o que casa. */
function mayReplace(target: string, script: string): boolean {
  const last = (p: string): string => p.replace(/\/+$/, '').split('/').pop() ?? ''
  if (!/[$`*?[{]/.test(target)) return isInsideRoot(target, script)
  const parts = last(target).split(/\$\{[^}]*\}|\$\w+|\$.*|`.*|\{[^}]*\}|\[[^\]]*\]|[*?]/)
  const re = parts.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
  return new RegExp(`^${re}$`).test(last(script))
}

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
  const at = (p: string, cwd: string): string => normalizePath(p, { ...ctx, cwd })
  // o que o comando grava em qualquer ponto (um laço ou o segundo plano mudam a ordem), menos o que se vê
  // nele (`creates`); apagar depois de rodar não troca nada
  const changed: string[] = []
  const deleted: string[] = []
  let dirs: string[] | null = [ctx.cwd ?? '']
  for (const c of cmds) {
    dirs = dirsAfter(c, dirs, at) ?? dirs
    for (const w of c.creates ? [] : writeTargets(c))
      if (w.op === 'write' || w.op === 'move') changed.push(...dirs.map((d) => at(w.target, d)))
  }
  // o mesmo arquivo gravado com dois textos: não dá para saber qual roda
  const created = cmds.flatMap((c) => c.creates ?? [])
  for (const a of created)
    if (created.some((b) => b.path === a.path && b.text !== a.text))
      changed.push(...dirs.map((d) => at(a.path, d)))
  dirs = [ctx.cwd ?? '']
  if (analyzeShell(command).error) return { why: 'não dá para separar o que este comando executa' }
  let brings = false
  for (const [n, it] of check.items.entries()) {
    const cmd = cmds[n]
    const s = it.script
    if (s && s.status !== 'inline') {
      const name = s.path ?? 'o script'
      if (brings)
        return {
          at: n,
          why: `baixa ou troca arquivos e executa ${name} no mesmo comando (separado, dá para ver o que vai rodar)`
        }
      if (s.resolved && [...changed, ...deleted].some((t) => mayReplace(t, s.resolved!)))
        return { at: n, why: `troca ${name} e o executa no mesmo comando` }
      if ((!dirs || MOVES_DIR.test(command)) && !/^[/~]/.test(name))
        return {
          at: n,
          why: `muda de pasta de um jeito que não dá para seguir: ${name} pode ser outro arquivo`
        }
      const program = !!s.exe && cmd?.tokens[0] === s.path
      if (!program && !(s.sha && known(s.sha))) {
        if (s.status !== 'ok')
          return { at: n, why: `${name} ${UNREADABLE[s.status] ?? 'não abre'}` }
        if (s.truncated)
          return { at: n, why: `${name} é longo demais para o Smart-Approve ver inteiro` }
      }
      if (s.others?.some((sha) => !known(sha)))
        return { at: n, why: `já existe outra versão de ${name}, que pode rodar no lugar desta` }
    }
    brings ||= BRINGS_FILES.test(it.text)
    if (!cmd) continue
    dirs = dirsAfter(cmd, dirs, at)
    for (const w of writeTargets(cmd))
      if (w.op === 'delete') deleted.push(...(dirs ?? []).map((d) => at(w.target, d)))
  }
  return null
}

/** Só lê (nada do que o assistente gravou pode ser executado por ele). */
export const onlyReads = (cmds: readonly ShellCommand[], ctx: SafetyCtx): boolean =>
  cmds.length > 0 &&
  cmds.every((c) => !c.unsafe && !c.role && isReadOnlyTokens(c.tokens, { ...ctx, external: false }))
