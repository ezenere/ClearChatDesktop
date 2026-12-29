import {
  AlarmClock,
  AlarmClockOff,
  CalendarClock,
  Ban,
  BookOpenText,
  Bot,
  Clock,
  CloudSun,
  Brain,
  CircleX,
  Cog,
  ShieldCheck,
  Cpu,
  FilePen,
  FilePlus,
  FileSearch,
  FileText,
  FolderOpen,
  FolderSearch,
  FolderTree,
  Globe,
  GitMerge,
  Hand,
  Search,
  Terminal,
  Wrench,
  ArrowUpRight,
  CircleStop,
  History,
  Hourglass,
  Info,
  ListChecks,
  MessageSquareText,
  MessagesSquare,
  Send,
  Presentation,
  ScrollText,
  Activity,
  MessageCircleQuestion,
  Plug,
  WifiOff,
  type LucideIcon
} from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { TOOL_LABELS } from '@shared/tools'
import { toolLabel } from '@shared/deviceTools'
import { approxTokens } from '@shared/limits'
import type { ApprovalRequest, MessageMeta, Session, StoredMessage, ToolName } from '@shared/types'
import { TOOL_ALIASES } from '@shared/types'
import { scheduleArgsSummary, scheduleIdsArg } from '@shared/schedule'
import { weatherToolSummary } from '@shared/weather'
import { cn, prettyJson } from '../../lib/format'
import { useStore, type ToolRun } from '../../store'
import { MessageInfo, TaskInfo } from '../apiDocs'
import { ApiInfo, C, Tip } from '../ui/Tooltip'
import { Button, Spinner } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { CopyButton } from './Markdown'
import { StatusDot } from './SessionSwitcher'
import { ModelLabel } from '../ui/ModelLabel'
import { ApprovalBadge, DeniedStrip } from './ApprovalOutcome'
import { approvalOutcome, type ApprovalOutcome } from '../../lib/approvalOutcome'
import { ApprovalPrompt } from './ApprovalCard'
import { AskUserAnswers, AskUserQuestionsList } from './AskUser'
import { ToolResultMedia } from './Attachments'
import { toolContentText } from '@shared/attachments'
import { isAnchorShown, shortFailure } from '../../lib/approvalAnchors'
import { useAnchor } from '../../lib/useAnchor'
import { isMemoryTool, memoryToolSummary } from '../../lib/memory'
import { MEMORY_TOOL_ICONS, MemoryToolBody } from '../memory/MemoryToolCard'
import { isSkillTool, skillToolSummary } from '../../lib/skills'
import { SKILL_TOOL_ICONS, SkillToolBody } from '../skills/SkillToolCard'
import { McpToolBody } from '../mcp/McpCards'
import { useMcpToolRef } from '../mcp/hooks'

// Partial + string: tools novas (ex.: memória, do contrato do backend) caem no Wrench/no mapa delas.
const ICONS: Partial<Record<ToolName, LucideIcon>> = {
  ...MEMORY_TOOL_ICONS,
  ...SKILL_TOOL_ICONS,
  list_dir: FolderTree,
  read_file: FileText,
  search_files: FileSearch,
  find_files: FolderSearch,
  present_file: Presentation,
  write_file: FilePlus,
  edit_file: FilePen,
  shell: Terminal,
  shell_logs: ScrollText,
  shell_list: Activity,
  shell_stop: CircleStop,
  web_search: Search,
  browse_url: Globe,
  list_models: Cpu,
  delegate_task: Bot,
  get_chat_info: Info,
  list_chats: MessagesSquare,
  send_to_chat: Send,
  read_history: History,
  check_subagents: ListChecks,
  wait_subagents: Hourglass,
  cancel_subagent: CircleStop,
  message_subagent: MessageSquareText,
  subagent_changes: GitMerge,
  ask_user: MessageCircleQuestion,
  datetime: Clock,
  weather: CloudSun,
  schedule: AlarmClock,
  schedule_list: CalendarClock,
  schedule_stop: AlarmClockOff,
  tool_search: BookOpenText
}

const shortId = (id: string): string => (id.length > 12 ? `${id.slice(0, 8)}…` : id)

export interface ToolCallView {
  id: string
  name: string
  arguments: string
}

function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function summary(name: string, args: Record<string, unknown> | null): string {
  if (!args) return ''
  if (isMemoryTool(name)) return memoryToolSummary(name, args)
  if (isSkillTool(name)) return skillToolSummary(name, args)
  const pick = (k: string): string => (typeof args[k] === 'string' ? (args[k] as string) : '')
  switch (name) {
    case 'schedule':
      return scheduleArgsSummary(args)
    case 'schedule_list':
    case 'schedule_stop': {
      const { ids } = scheduleIdsArg(args)
      return ids.length ? ids.join(', ') : name === 'schedule_list' ? 'ativos' : ''
    }
    case 'shell':
    case 'bash':
    case 'process_start':
      // com rótulo (`name`, comando em segundo plano): "[vite] npm run dev"
      return [pick('name') && `[${pick('name')}]`, pick('command')].filter(Boolean).join(' ')
    case 'shell_logs':
    case 'process_logs':
      return [
        pick('id'),
        pick('pattern') && `/${pick('pattern')}/${args.case_insensitive === true ? 'i' : ''}`,
        args.since_line != null && `desde a linha ${String(args.since_line)}`,
        args.offset != null && `a partir da linha ${String(args.offset)}`,
        args.tail != null && `últimas ${String(args.tail)}`
      ]
        .filter(Boolean)
        .join(' · ')
    case 'shell_list':
    case 'process_list':
      return ''
    case 'shell_stop':
    case 'process_stop':
      return [pick('id'), pick('signal')].filter(Boolean).join(' · ')
    case 'web_search':
      return pick('query')
    case 'browse_url':
      return [
        pick('url'),
        pick('mode') === 'full' && 'página inteira',
        args.links === true && 'links'
      ]
        .filter(Boolean)
        .join(' · ')
    case 'delegate_task': {
      // esforço próprio do subagente (protocolo 1.18.0) e a cópia isolada (1.25.0) junto do título
      const what = pick('title') || pick('task')
      const wt = Array.isArray(args.worktree)
        ? args.worktree.filter((r) => typeof r === 'string')
        : []
      return [
        what,
        pick('reasoning_effort') && `esforço ${pick('reasoning_effort')}`,
        wt.length && `worktree ${wt.join(', ')}`
      ]
        .filter(Boolean)
        .join(' · ')
    }
    case 'datetime':
      return pick('format')
    case 'weather':
      return weatherToolSummary(args)
    case 'tool_search':
    case 'search_tool': // nome até 1.11.0 (chamadas antigas no histórico)
      return Array.isArray(args.names)
        ? args.names.filter((n) => typeof n === 'string').join(', ')
        : pick('names')
    case 'search_files': {
      const where = [pick('glob'), pick('path')].filter(Boolean).join(' · ')
      return `/${pick('pattern')}/${where ? `  ${where}` : ''}`
    }
    case 'list_models':
      return [
        pick('provider') && `@${pick('provider')}`,
        pick('query') && `"${pick('query')}"`,
        args.tools_only === true && 'tools',
        args.free_only === true && 'grátis',
        pick('sort') && `por ${pick('sort')}`,
        args.limit != null && `limite ${String(args.limit)}`
      ]
        .filter(Boolean)
        .join(' · ')
    case 'find_files':
      return pick('glob') + (pick('path') ? `  ${pick('path')}` : '')
    case 'list_chats':
      return [
        pick('query') && `"${pick('query')}"`,
        args.limit != null && `limite ${String(args.limit)}`
      ]
        .filter(Boolean)
        .join(' · ')
    case 'send_to_chat':
      return [
        `→ ${shortId(pick('chat_id'))}`,
        args.wait_for_reply === true && 'aguarda resposta',
        pick('message')
      ]
        .filter(Boolean)
        .join(' · ')
    case 'read_history': {
      const range =
        args.from_seq != null || args.to_seq != null
          ? `#${args.from_seq != null ? String(args.from_seq) : '…'}–#${args.to_seq != null ? String(args.to_seq) : '…'}`
          : ''
      return [
        pick('scope') === 'all' && 'todos os outros chats',
        pick('chat_id') && `chat ${shortId(pick('chat_id'))}`,
        pick('query') && `"${pick('query')}"`,
        range,
        args.include_tool_results === true && 'com resultados de tools'
      ]
        .filter(Boolean)
        .join(' · ')
    }
    case 'wait_subagents': {
      const ids = Array.isArray(args.ids) ? args.ids.length : 0
      return [
        ids ? `${ids} subagente${ids > 1 ? 's' : ''}` : 'todos os pendentes',
        pick('mode') === 'any' ? 'o primeiro' : '',
        args.timeout_s != null && `até ${String(args.timeout_s)}s`
      ]
        .filter(Boolean)
        .join(' · ')
    }
    case 'cancel_subagent':
      return shortId(pick('id'))
    case 'subagent_changes': {
      // 1.25.0: ver / aplicar / descartar as mudanças de um subagente isolado num worktree
      const repos = Array.isArray(args.repos) ? args.repos.filter((r) => typeof r === 'string') : []
      return [pick('action'), shortId(pick('id')), repos.length && repos.join(', ')]
        .filter(Boolean)
        .join(' · ')
    }
    case 'ask_user': {
      const qs = Array.isArray(args.questions) ? args.questions : []
      const first = qs[0] as { title?: unknown } | undefined
      const t = typeof first?.title === 'string' ? first.title : ''
      return qs.length > 1 ? `${qs.length} perguntas · ${t}` : t
    }
    case 'message_subagent':
      return [
        `→ ${shortId(pick('id'))}`,
        args.wait_for_reply === true && 'aguarda resposta',
        pick('message')
      ]
        .filter(Boolean)
        .join(' · ')
    case 'read_file': {
      const o = Number(args.offset ?? 1) || 1
      const l = args.limit != null ? Number(args.limit) : null
      const range =
        args.offset == null && l == null
          ? ''
          : l
            ? `  · linhas ${o}–${o + l - 1}`
            : `  · a partir da linha ${o}`
      const z = args.region as { x?: number; y?: number; width?: number; height?: number } | null
      const zoom =
        z && typeof z === 'object' ? `  · trecho ${z.x},${z.y} · ${z.width}×${z.height}` : ''
      return pick('path') + range + zoom
    }
    case 'present_file':
      return Array.isArray(args.files)
        ? (args.files as unknown[])
            .map((f) => (typeof f === 'string' ? f : ((f as { path?: string })?.path ?? '')))
            .join(', ')
        : pick('path')
    default:
      return pick('path') || (name === 'list_dir' ? '.' : '')
  }
}

type Status =
  | 'streaming'
  | 'judging'
  | 'running'
  /** Rodou durante o stream; o resultado aparece quando o modelo terminar a resposta. */
  | 'ready'
  | 'approval'
  | 'input'
  | 'ok'
  | 'error'
  | 'denied'
  | 'cancelled'
  | 'pending'

/** Rótulo de cada estado (leitor de tela / e2e na bolinha; texto do selo da direita). */
const STATUS_LABEL: Record<Status, string> = {
  streaming: 'gerando',
  judging: 'Smart-Approve avaliando',
  running: 'executando',
  ready: 'pronta — o resultado entra quando a resposta terminar',
  approval: 'aguardando aprovação',
  input: 'aguardando sua resposta',
  ok: 'ok',
  error: 'erro',
  denied: 'negada',
  cancelled: 'interrompida',
  pending: 'pendente'
}

/**
 * Selo à direita do cabeçalho — só o que está acontecendo ou pede algo (2026-12-06: a bolinha do
 * trilho já diz ok/erro, então pronta/ok/erro não têm selo). Gerando, Smart-Approve e executando
 * só com o ícone (o texto vai no tooltip); aprovação, pergunta, negada e interrompida com o texto.
 */
function StatusChip({ status }: { status: Status }): React.JSX.Element | null {
  const map: Partial<Record<Status, { cls: string; icon: ReactNode; iconOnly?: boolean }>> = {
    streaming: {
      cls: 'text-subtle',
      icon: (
        <>
          <Brain className="size-3.5" />
          <Spinner className="size-3" />
        </>
      ),
      iconOnly: true
    },
    judging: {
      cls: 'text-accent-strong',
      icon: (
        <>
          <ShieldCheck className="size-3.5" />
          <Spinner className="size-3 text-accent-strong" />
        </>
      ),
      iconOnly: true
    },
    running: {
      cls: 'text-subtle',
      icon: (
        <>
          <Cog className="size-3.5" />
          <Spinner className="size-3" />
        </>
      ),
      iconOnly: true
    },
    approval: { cls: 'text-warning', icon: <Hand className="size-3" /> },
    input: { cls: 'text-warning', icon: <MessageCircleQuestion className="size-3" /> },
    denied: { cls: 'text-danger', icon: <Ban className="size-3" /> },
    cancelled: { cls: 'text-subtle', icon: <Ban className="size-3" /> }
  }
  const s = map[status]
  if (!s) return null
  const label = STATUS_LABEL[status]
  return s.iconOnly ? (
    <Tip label={label}>
      <span
        role="img"
        aria-label={label}
        data-chip={status}
        className={cn('inline-flex shrink-0 items-center gap-1', s.cls)}
      >
        {s.icon}
      </span>
    </Tip>
  ) : (
    <span
      data-chip={status}
      className={cn('inline-flex shrink-0 items-center gap-1 text-[12px]', s.cls)}
    >
      {s.icon}
      {label}
    </span>
  )
}

/**
 * A bolinha do passo no trilho (DESIGN §6): a cor diz o estado (CSS pelo `data-step-status` do card)
 * e, numa chamada aprovada, ela é o gatilho dos detalhes da aprovação (hover/foco; clique fixa).
 * Fica no card (posição absoluta na coluna do trilho) para o card ser dono do próprio estado; fora do
 * trilho não aparece. `data-status` = o estado (leitor de tela e e2e).
 */
function StepDot({
  status,
  outcome,
  meta
}: {
  status: Status
  outcome?: ApprovalOutcome | null
  meta?: MessageMeta
}): React.JSX.Element {
  const dot = <span className="rail-dot" aria-hidden />
  if (outcome?.kind === 'approved' && meta)
    return (
      <ApprovalBadge
        outcome={outcome}
        meta={meta}
        status={status}
        align="start"
        triggerClassName="step-dot step-dot-button"
      >
        {dot}
      </ApprovalBadge>
    )
  return (
    <span role="img" aria-label={STATUS_LABEL[status]} data-status={status} className="step-dot">
      {dot}
    </span>
  )
}

function Section({
  label,
  info,
  text,
  live
}: {
  label: string
  info?: ReactNode
  text: string
  live?: boolean
}): React.JSX.Element {
  return (
    <div className="min-w-0">
      <div className="step-label mb-1">
        <span>{label}</span>
        {info}
        {live && <span className="size-1.5 animate-pulse-soft rounded-full bg-accent-strong" />}
        <CopyButton text={text} className="ml-auto" />
      </div>
      <pre className="step-block">{text || <span className="text-faint italic">(vazio)</span>}</pre>
    </div>
  )
}

/** Resumo do cabeçalho em mono só quando é o que se copia (comando, caminho, padrão, URL, id). */
const MONO_SUMMARY = new Set([
  'shell',
  'bash',
  'shell_logs',
  'shell_stop',
  'read_file',
  'write_file',
  'edit_file',
  'list_dir',
  'search_files',
  'find_files',
  'present_file',
  'browse_url',
  'cancel_subagent'
])

export function ToolCard({
  call,
  result,
  run,
  approval,
  subApproval,
  subApprovals,
  streaming,
  subSession,
  chatId,
  anchor
}: {
  call: ToolCallView
  result?: StoredMessage
  run?: ToolRun
  approval?: ApprovalRequest
  /** Aprovação pendente na subsessão criada por este delegate_task. */
  subApproval?: ApprovalRequest
  /** Todas as aprovações pendentes na subárvore deste delegate_task (subagente e netos), mais antiga primeiro. */
  subApprovals?: ApprovalRequest[]
  streaming?: boolean
  /** (legado; o status agora vem de `tool-running`) */
  sessionBusy?: boolean
  subSession?: Session
  chatId: string
  /** Id de âncora (lib/approvalAnchors): visível → as aprovações ficam aqui; fora da tela → na fila do composer. */
  anchor?: string
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const anchorRef = useAnchor<HTMLDivElement>(anchor ?? null)
  /** Card na tela (ou sem âncora): mostra os cards de aprovação; fora → só um aviso (estão na fila). */
  const onScreen = useStore((s) => !anchor || isAnchorShown(s.anchorVis, anchor))
  const hosted = subApprovals ?? (subApproval ? [subApproval] : [])
  const openChat = useStore((s) => s.openChat)
  const args = parseArgs(call.arguments)
  // nomes antigos (`search_tool` → `tool_search`, 1.12.0; process_* → shell/shell_*, 1.24.0) com o
  // rótulo/ícone do atual
  const alias = TOOL_ALIASES[call.name]
  const name = (
    alias && (alias === 'tool_search' || call.name.startsWith('process_')) ? alias : call.name
  ) as ToolName
  const question = useStore((s) =>
    name === 'ask_user' ? s.questions.find((q) => q.toolCallId === call.id) : undefined
  )
  // conector (MCP): `mcp__<servidor>__<tool>` → "Conector <título> · <tool>" pelo cadastro
  const mcp = useMcpToolRef(call.name)
  const elicitPending = useStore((s) => !!mcp && s.mcpElicits.some((r) => r.toolCallId === call.id))
  const Icon = mcp ? Plug : (ICONS[name] ?? Wrench)
  const isDelegate = name === 'delegate_task'
  const resultText =
    result && result.message.role === 'tool' ? toolContentText(result.message.content) : ''
  // read_file de imagem/PDF: parts por referência (miniatura no card)
  const resultMedia =
    result && result.message.role === 'tool' && Array.isArray(result.message.content)
      ? result.message.content.filter((p) => p._attachment)
      : []
  const background = isDelegate && (result?.meta.background === true || args?.background === true)
  const sessions = useStore((s) => s.sessions)
  const chats = useStore((s) => s.chats)
  // send_to_chat: chat de destino (id resolvido no resultado ou o argumento)
  const targetChatId =
    name === 'send_to_chat'
      ? (result?.meta.targetChatId ?? (typeof args?.chat_id === 'string' ? args.chat_id : ''))
      : ''
  const targetChat = targetChatId ? chats.find((c) => c.id === targetChatId) : undefined
  // message_subagent / cancel_subagent: subsessão alvo
  const targetSub =
    name === 'message_subagent' || name === 'cancel_subagent'
      ? (result?.meta.subSessionId && sessions[result.meta.subSessionId]) ||
        (typeof args?.id === 'string' ? sessions[args.id] : undefined)
      : undefined

  // Tools rodam em sequência: sem `tool-running` ainda, a chamada está só na fila ('pendente').
  // durante o stream: a tool só de leitura que já fechou roda antes do fim (@shared/earlyTools)
  const status: Status = streaming
    ? run?.running
      ? 'running'
      : run?.early
        ? 'ready'
        : 'streaming'
    : approval || hosted.length
      ? 'approval'
      : (question || elicitPending) && !result
        ? 'input'
        : run?.judging
          ? 'judging'
          : run?.running
            ? 'running'
            : result
              ? (result.meta.toolStatus ?? 'ok')
              : 'pending'

  // o card de aprovação de um conector já mostra os argumentos formatados (não duplica)
  const expanded = open || (!!approval && !mcp)
  const subId = result?.meta.subSessionId ?? subSession?.id
  const label = mcp ? `Conector ${mcp.serverLabel}` : (TOOL_LABELS[name] ?? toolLabel(call.name))
  let sum = mcp ? mcp.toolTitle : summary(call.name, args)
  if (targetChat)
    sum = [
      `→ ${targetChat.title || 'Novo chat'}`,
      args?.wait_for_reply === true && 'aguarda resposta'
    ]
      .filter(Boolean)
      .join(' · ')
  if (targetSub)
    sum = [
      `→ ${targetSub.title || 'Subagente'}`,
      name === 'message_subagent' && args?.wait_for_reply === true && 'aguarda resposta'
    ]
      .filter(Boolean)
      .join(' · ')
  const liveSub = subId ? sessions[subId] : undefined
  /**
   * O subagente deste delegate_task foi apagado (a limpeza automática dos parados há 30 dias, ou
   * "apagar" na UI de outro lado do sync): as sessões do chat já chegaram (a principal está no
   * store) e a dele não. Antes disso o botão "Abrir subsessão" fica como sempre.
   */
  const subGone = useStore((s) => {
    if (!isDelegate || !subId || s.sessions[subId]) return false
    const main = s.chats.find((c) => c.id === chatId)?.mainSessionId
    return !!main && !!s.sessions[main]
  })
  /** Falha de conexão aguardando decisão na subsessão deste delegate_task. */
  const subRetry = useStore((s) =>
    isDelegate && subId ? s.retries.find((r) => r.sessionId === subId) : undefined
  )
  const root = useStore((s) => s.chats.find((c) => c.id === chatId)?.config.cwd)
  const chatProviderId = useStore((s) => s.chats.find((c) => c.id === chatId)?.config.providerId)
  const shellCwd = result?.meta.shellCwd
  const shellRel =
    shellCwd && root
      ? shellCwd === root
        ? '.'
        : shellCwd.startsWith(root + '/')
          ? './' + shellCwd.slice(root.length + 1)
          : shellCwd
      : null

  // aprovada → detalhes no selo de status; negada/bloqueada → faixa compacta abaixo do cabeçalho
  const outcome = result ? approvalOutcome(result.meta) : null
  const subFailed = isDelegate && liveSub?.status === 'error'
  const subError = useStore((s) => (subFailed && subId ? s.errors[subId] : undefined))
  const asking = !!approval || hosted.length > 0
  const monoSum = !mcp && MONO_SUMMARY.has(name)
  // corpo do passo (recuado, com a linha à esquerda): o que fica sempre à vista (tarefa do
  // subagente, mensagem entre chats, memória, skill, conector, processo, mídia, pergunta) + os
  // argumentos/resultado quando aberto + avisos de estado
  const body: ReactNode[] = []
  // negada/bloqueada: a linha do porquê (expande os detalhes) abre o corpo do passo
  if (result && outcome?.kind === 'denied')
    body.push(
      <DeniedStrip key="denied" outcome={outcome} meta={result.meta} messageId={result.id} />
    )
  if (isDelegate && !streaming)
    body.push(
      <div key="delegate" className="flex min-w-0 items-center gap-2.5">
        {background && (
          <Chip tone="accent" testId="bg-badge">
            em segundo plano
            {liveSub && <StatusDot status={liveSub.status} />}
          </Chip>
        )}
        <p className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-relaxed text-muted">
          {typeof args?.task === 'string' ? args.task : ''}
        </p>
        {liveSub && (
          <ModelLabel
            providerId={liveSub.providerId ?? chatProviderId}
            model={liveSub.model}
            short
            className="max-w-[200px] shrink-0 text-[12px] text-faint"
          />
        )}
        <TaskInfo task={typeof args?.task === 'string' ? args.task : null} side="left" />
        {subId && !subGone && <OpenSubButton onClick={() => void openChat(chatId, subId)} />}
        {subGone && (
          <span data-testid="sub-gone" className="shrink-0 text-[12px] text-faint">
            Subagente apagado
          </span>
        )}
      </div>
    )
  if (name === 'send_to_chat' && !streaming)
    body.push(
      <div key="send" className="min-w-0">
        <div className="flex items-center gap-2.5">
          <p className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-relaxed text-muted">
            {typeof args?.message === 'string' ? args.message : ''}
          </p>
          {targetChat && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void openChat(targetChat.id)}
              icon={<ArrowUpRight className="size-3.5" />}
            >
              Abrir chat
            </Button>
          )}
        </div>
        {args?.wait_for_reply === true && result?.meta.toolStatus === 'ok' && (
          <p
            data-testid="inter-chat-reply"
            className="mt-2 line-clamp-4 rounded-lg bg-control px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-fg"
          >
            {resultText.replace(/^Resposta do chat [^\n]*:\n\n/, '')}
          </p>
        )}
      </div>
    )
  if (resultMedia.length > 0 && !streaming)
    body.push(<ToolResultMedia key="media" parts={resultMedia} />)
  if (name === 'ask_user' && !streaming)
    body.push(
      <AskUserCardBody key="ask" args={args} result={result} pending={!!question && !result} />
    )
  if (isMemoryTool(call.name) && !streaming)
    body.push(
      <MemoryToolBody
        key="memory"
        name={call.name}
        args={args}
        result={result}
        resultText={resultText}
      />
    )
  if (isSkillTool(call.name) && !streaming)
    body.push(
      <SkillToolBody
        key="skill"
        name={call.name}
        args={args}
        result={result}
        resultText={resultText}
      />
    )
  if (mcp && !streaming)
    body.push(
      <McpToolBody
        key="mcp"
        result={result}
        resultText={resultText}
        pending={elicitPending && !result}
      />
    )
  // shell que ficou em segundo plano (background, wait_for ou passou do timeout_ms): id e estado ao vivo
  const jobId = name === 'shell' && !streaming ? shellJobIdOf(resultText) : null
  if (jobId) body.push(<ShellJobInfo key="proc" chatId={chatId} id={jobId} args={args} />)
  if (targetSub && !streaming)
    body.push(
      <div key="target" className="flex min-w-0 items-center gap-2.5">
        <StatusDot status={targetSub.status} />
        <p className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-relaxed text-muted">
          {name === 'message_subagent' && typeof args?.message === 'string'
            ? args.message
            : targetSub.title}
        </p>
        <OpenSubButton onClick={() => void openChat(chatId, targetSub.id)} />
      </div>
    )
  if (expanded)
    body.push(
      <div key="detail" className="flex animate-fade-in flex-col gap-2.5">
        <Section
          label="Argumentos"
          text={prettyJson(call.arguments)}
          info={
            <ApiInfo title="Argumentos da chamada">
              <p>
                Gerados pelo modelo e mantidos no histórico dentro de{' '}
                <C>tool_calls[].function.arguments</C> (string JSON) da mensagem{' '}
                <C>{'role: "assistant"'}</C>, id <C>{call.id}</C>.
              </p>
            </ApiInfo>
          }
        />
        {run?.running && run.output != null && !result && (
          <Section label="Saída (ao vivo)" text={run.output} live />
        )}
        {result && (
          <Section
            label={`Resultado · ${resultText.length.toLocaleString('pt-BR')} caracteres ≈ ${approxTokens(resultText.length).toLocaleString('pt-BR')} tokens`}
            text={resultText}
            info={<MessageInfo msg={result} side="left" />}
          />
        )}
      </div>
    )
  if (subRetry && subId)
    body.push(
      <div key="retry" data-testid="sub-retry" className="step-note text-fg">
        <WifiOff className="text-warning" />
        <span className="min-w-0 flex-1">
          Subagente aguardando sua decisão (falha de conexão)
          <span className="block truncate text-[12px] text-subtle">{subRetry.error}</span>
        </span>
        <OpenSubButton onClick={() => void openChat(chatId, subId)} />
      </div>
    )
  if (subFailed)
    body.push(
      <div key="failed" data-testid="sub-failed" className="step-note text-fg">
        <CircleX className="text-danger" />
        <span className="min-w-0 flex-1 truncate">
          Subagente falhou
          {subError && <span className="text-muted">: {shortFailure(subError)}</span>}
        </span>
      </div>
    )
  if (!onScreen && asking)
    body.push(
      <div key="queued" className="step-note text-warning">
        <Hand />
        Aguardando aprovação — na fila acima do campo de mensagem
      </div>
    )
  return (
    <div
      ref={anchorRef}
      data-anchor={anchor}
      data-testid={isDelegate ? 'delegate-card' : mcp ? 'mcp-tool-card' : undefined}
      data-mcp-tool={mcp ? mcp.toolName : undefined}
      data-step-status={status}
      className={cn('chat-step my-2 rounded-xl', asking && 'chat-step-warning')}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => e.key === 'Enter' && setOpen((o) => !o)}
        aria-expanded={expanded}
        className="step-head group"
      >
        {/* no trilho, sem chevron: a bolinha e o ícone bastam (o hover indica que abre) */}
        <Icon className="step-icon" />
        <span className="step-name">{label}</span>
        {sum ? (
          <span className={cn('step-sum', monoSum && 'font-mono text-[12px]')}>{sum}</span>
        ) : (
          <span className="flex-1" />
        )}
        {shellRel && (
          <Tip
            label={`Diretório do shell após o comando: ${shellCwd} — a próxima chamada começa aqui`}
          >
            <span
              data-testid="shell-cwd"
              className="step-meta flex max-w-[160px] items-center gap-1 truncate font-mono"
            >
              <FolderOpen className="size-3 shrink-0" />
              <span className="truncate">{shellRel}</span>
            </span>
          </Tip>
        )}
        <StatusChip status={status} />
      </div>
      {/* a bolinha do trilho (posição absoluta): depois do cabeçalho, que segue o 1º foco do card */}
      <StepDot status={status} outcome={outcome} meta={result?.meta} />

      {body.length > 0 && <div className="step-body">{body}</div>}
      {onScreen && approval && <ApprovalPrompt request={approval} />}
      {onScreen &&
        !approval &&
        hosted.map((a) => <ApprovalWithDetail key={a.id} request={a} fromSubagent />)}
    </div>
  )
}

/** "Abrir subsessão": um formato só (passo, callback, fila de aprovações, avisos). */
export function OpenSubButton({
  onClick,
  label = 'Abrir subsessão'
}: {
  onClick: () => void
  label?: string
}): React.JSX.Element {
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      icon={<ArrowUpRight className="size-3.5" />}
    >
      {label}
    </Button>
  )
}

/** Card de aprovação com o resumo dos argumentos (pedidos de subagentes / fila do composer). */
export function ApprovalWithDetail({
  request,
  fromSubagent
}: {
  request: ApprovalRequest
  fromSubagent?: boolean
}): React.JSX.Element {
  return (
    <ApprovalPrompt
      request={request}
      fromSubagent={fromSubagent}
      detail={
        request.check
          ? undefined
          : summary(request.toolName, request.args as Record<string, unknown>)
      }
    />
  )
}

/** ask_user: pendente → "Aguardando sua resposta…"; respondido → pergunta → resposta(s); cancelado → "Não respondido". */
function AskUserCardBody({
  args,
  result,
  pending
}: {
  args: Record<string, unknown> | null
  result?: StoredMessage
  pending: boolean
}): React.JSX.Element | null {
  const rec = result?.meta.askUser
  const rawQs = (Array.isArray(args?.questions) ? args.questions : []) as { title?: unknown }[]
  const titles = rec
    ? rec.questions
    : rawQs.map((q, i) => ({ title: typeof q?.title === 'string' ? q.title : `Pergunta ${i + 1}` }))
  if (pending)
    return (
      <div data-testid="ask-card-pending" className="min-w-0">
        <p className="mb-1.5 text-[12px] text-subtle">
          Aguardando sua resposta… o questionário está no lugar do campo de mensagem.
        </p>
        <AskUserQuestionsList questions={titles} />
      </div>
    )
  if (!result) return null
  if (rec?.outcome === 'answered' && rec.answers)
    return (
      <div data-testid="ask-card-answered" className="min-w-0">
        <AskUserAnswers questions={rec.questions} answers={rec.answers} />
        {rec.notes?.length ? (
          <p className="mt-2 text-[12px] text-faint">{rec.notes.join(' ')}</p>
        ) : null}
      </div>
    )
  if (result.meta.toolStatus === 'cancelled')
    return (
      <div data-testid="ask-card-cancelled" className="min-w-0">
        <p className="mb-1.5 text-[12px] text-subtle">
          Não respondido
          {rec?.outcome === 'app-closed' || /app foi fechado/.test(resultText(result))
            ? ' — o app foi fechado com o questionário aberto.'
            : '.'}
        </p>
        {titles.length > 0 && <AskUserQuestionsList questions={titles} />}
      </div>
    )
  return null
}

const resultText = (m: StoredMessage): string =>
  m.message.role === 'tool' ? toolContentText(m.message.content) : ''

/** Id do comando em segundo plano no resultado do `shell` (ou do `process_start` antigo). */
function shellJobIdOf(result: string): string | null {
  const m = /\[processo (p\d+)|segundo plano como (p\d+)/.exec(result)
  return m ? (m[1] ?? m[2]) : null
}

/** `shell` em segundo plano: id, o wait_for e o estado ao vivo do comando (do store) + Parar. */
function ShellJobInfo({
  chatId,
  id,
  args
}: {
  chatId: string
  id: string
  args: Record<string, unknown> | null
}): React.JSX.Element {
  const proc = useStore((s) => s.processes[chatId]?.find((p) => p.id === id))
  const stopProcess = useStore((s) => s.stopProcess)
  const waitFor = typeof args?.wait_for === 'string' ? args.wait_for : ''
  return (
    <div
      data-testid="shell-job"
      className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-subtle"
    >
      <Chip tone="accent">em segundo plano</Chip>
      <span className="font-mono text-faint">{id}</span>
      {waitFor && (
        <span>
          aguarda <span className="font-mono text-muted">/{waitFor}/</span>
        </span>
      )}
      {proc && (
        <span
          data-testid="process-state"
          className={cn(
            'flex items-center gap-1',
            proc.status === 'running' ? 'text-success' : 'text-faint'
          )}
        >
          <span
            className={cn(
              'size-1.5 rounded-full',
              proc.status === 'running' ? 'animate-pulse-soft bg-success' : 'bg-faint'
            )}
          />
          {proc.status === 'running'
            ? 'rodando'
            : proc.exitCode !== null
              ? `saiu (código ${proc.exitCode})`
              : `encerrado${proc.signal ? ` (${proc.signal})` : ''}`}
        </span>
      )}
      {proc?.status === 'running' && (
        <Button
          size="sm"
          variant="danger"
          className="ml-auto"
          icon={<CircleStop className="size-3.5" />}
          onClick={() => void stopProcess(chatId, proc.id)}
        >
          Parar
        </Button>
      )}
    </div>
  )
}

export function OrphanApproval({
  request,
  anchor
}: {
  request: ApprovalRequest
  anchor: string
}): React.JSX.Element {
  const ref = useAnchor<HTMLDivElement>(anchor)
  const onScreen = useStore((s) => isAnchorShown(s.anchorVis, anchor))
  // mesmo cabeçalho do passo (ícone + nome + resumo) e os argumentos em bloco de um tom só
  const name = request.toolName as ToolName
  const Icon = ICONS[name] ?? Wrench
  const label = TOOL_LABELS[name] ?? toolLabel(request.toolName)
  const args = request.args && typeof request.args === 'object' ? request.args : null
  const sum = summary(request.toolName, args as Record<string, unknown> | null)
  return (
    <div ref={ref} data-anchor={anchor} className="chat-step chat-step-warning my-2 rounded-xl">
      <div className="step-head hover:bg-transparent">
        <Icon className="step-icon" />
        <span className="step-name">{label}</span>
        {sum ? (
          <span className={cn('step-sum', MONO_SUMMARY.has(name) && 'font-mono text-[12px]')}>
            {sum}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        <StatusChip status="approval" />
      </div>
      <div className="step-body">
        <pre className="step-block">{JSON.stringify(request.args, null, 2)}</pre>
        {!onScreen && (
          <div className="step-note text-warning">
            <Hand />
            Aguardando aprovação — na fila acima do campo de mensagem
          </div>
        )}
      </div>
      {onScreen && <ApprovalPrompt request={request} />}
    </div>
  )
}
