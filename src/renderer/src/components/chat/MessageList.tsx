import {
  AlarmClock,
  AlarmClockOff,
  ArrowDown,
  ArrowRightLeft,
  Bot,
  Brain,
  ChevronRight,
  CircleAlert,
  Clock,
  Layers,
  Maximize2,
  Minimize2,
  Pencil,
  Radio,
  RotateCcw,
  MessagesSquare,
  SearchCode,
  Trash2,
  User,
  Users,
  Wrench,
  X,
  Zap
} from 'lucide-react'
import {
  END_REASON_TEXT,
  fmtDuration,
  scheduleFireOutput,
  scheduleToolSummary
} from '@shared/schedule'
import { splitInterChatText } from '@shared/interChat'
import {
  nativeSearchChip,
  nativeSearches,
  toolSearchMetaLabel,
  type NativeTurn
} from '@shared/toolSearch'
import { isSiblingKind, splitSiblingText } from '@shared/siblings'
import { isContextLengthError, isDisplayOnly, latestBoundaryIndex } from '@shared/context'
import { isBranchEditable, selectionToReach, selEquals, type BranchSel } from '@shared/branches'
import { messageAttachments, messageSkills } from '@shared/attachments'
import { modelLabel, modelSwitchIds, sessionProviderId } from '@shared/models'
import { INTERRUPT_NOTICE, isEmptyInterrupted } from '@shared/interrupted'
import { failurePhrase } from '@shared/modelNotices'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import type { ApprovalRequest, Session, StoredMessage, StreamDraft } from '@shared/types'
import { isTypedUserMessage } from '@shared/smartApproveContext'
import { api } from '../../lib/api'
import {
  cn,
  formatCost,
  formatDuration,
  formatTokens,
  isMac,
  messageText,
  withText
} from '../../lib/format'
import {
  isBusy,
  selectMessages,
  selectRuns,
  arrivedLive,
  takeFresh,
  useStore,
  type CompactionState,
  type ToolRun
} from '../../store'
import {
  initialWindow,
  newerWindow,
  olderWindow,
  resolveWindow,
  trimToEnd,
  type MsgWindow
} from '../../lib/messageWindow'
import { CompactionMessageInfo, MessageInfo } from '../apiDocs'
import { ApiInfo } from '../ui/Tooltip'
import { AutoTextarea, Button, IconButton, Spinner } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { AutoTitleBadge } from './AutoTitleBadge'
import { Tip } from '../ui/Tooltip'
import { CopyButton, Markdown } from './Markdown'
import { OpenSubButton, OrphanApproval, ToolCard } from './ToolCard'
import { ConfirmDelete } from './ConfirmDelete'
import { PresentFileCards } from '../viewer/PresentFileCards'
import { presentedFilesOf } from '../../lib/presentFiles'
import { anchorFor, anchorId } from '../../lib/approvalAnchors'
import { useAnchorRoot } from '../../lib/useAnchor'
import { MessageAttachments } from './Attachments'
import { ExtractionCard } from '../memory/ExtractionCard'
import { isExtractionMessage } from '../../lib/memory'
import {
  dayKey,
  dayLabel,
  dayStarts,
  formatFullDateTime,
  formatTime,
  msUntilNextDay
} from '../../lib/dates'
import { useBranchView } from '../../lib/useBranchView'
import {
  branchGroup,
  regenerateTargets,
  subagentsBelow,
  trailingErrorId
} from '../../lib/branchView'
import { useHostInfo } from '../sync/hooks'
import { BranchSwitcher } from './BranchSwitcher'
import { reasoningHeader } from '../../lib/reasoning'
import { CallMarker, EndCallLine, VoiceBadge } from './VoiceMarks'
import { ShellDoneCard } from './ShellDoneCard'
import { contributeCtx } from '../../lib/contextMenu'
import { markdownToPlainText } from '@shared/contextMenu'
import { liveDimFrom } from '@shared/heardText'
import { useVoiceFollow } from '../../lib/voice/voiceFollow'
import { storedOpenFile } from '@shared/openFile'
import { MentionText, OpenFileLine } from './PathMentions'
import {
  callLines,
  planRail,
  SOLO_RAIL,
  type BlockKind,
  type BlockLine,
  type CallRail,
  type RailEntry
} from '../../lib/rail'

// ---------- Bits ----------

type ReasoningView = 'closed' | 'box' | 'full'
/** Estado por mensagem (sobrevive a remontagens enquanto o app está aberto). */
/** Mensagem falada na chamada: tags de voz esmaecidas (opacidade 0,65) no texto. */
const VOICE_TAGS = { tags: true } as const
/** O resto não ouvido de uma resposta interrompida: inteiro esmaecido (tags com o 0,65 relativo). */
const VOICE_UNHEARD = { tags: true, dimFrom: 0 } as const

/**
 * Markdown de uma resposta da chamada: tags de voz esmaecidas e, enquanto ELA está sendo falada, o
 * trecho ainda não ouvido esmaecido (`liveDimFrom` — avança palavra por palavra; só opacidade, sem
 * pulo de layout). Fora da fala: render normal.
 */
function VoiceMarkdown({ text }: { text: string }): React.JSX.Element {
  const dimFrom = useVoiceFollow((s) => (s.current ? liveDimFrom(text, s.heard, s.current) : null))
  const voice = useMemo(() => (dimFrom != null ? { tags: true, dimFrom } : VOICE_TAGS), [dimFrom])
  return <Markdown text={text} voice={voice} />
}

const reasoningViews = new Map<string, ReasoningView>()

/**
 * Raciocínio da mensagem: fechado (só o cabeçalho) → caixa compacta com rolagem própria →
 * "expandir tudo" (texto inteiro na altura natural, sem rolagem interna). Enquanto o modelo
 * pensa, a caixa aparece sozinha; no modo expandido ela só cresce.
 */
/** Agora (ms), atualizado a cada segundo enquanto `active`. */
function useSecondTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const tick = (): void => setNow(Date.now())
    const first = setTimeout(tick, 0)
    const t = setInterval(tick, 1000)
    return () => {
      clearTimeout(first)
      clearInterval(t)
    }
  }, [active])
  return now
}

function Reasoning({
  text,
  live,
  id,
  startedAt,
  durationMs,
  tokens,
  rail
}: {
  text: string
  /** Nó do trilho: sem margem embaixo, cabeçalho na linha de 28 px, corpo sem a linha própria. */
  rail?: boolean
  live?: boolean
  /** id da mensagem, para lembrar o estado; rascunhos não têm. */
  id?: string
  /** Pensando: início do raciocínio (relógio do store) → "Pensando… N s". */
  startedAt?: number
  /** Concluído: tempo de raciocínio (meta.reasoningMs ou o relógio do rascunho). */
  durationMs?: number
  /** Concluído: usage.reasoningTokens (quando o provedor informa). */
  tokens?: number
}): React.JSX.Element {
  const now = useSecondTick(!!live && startedAt != null)
  const header = reasoningHeader({
    live,
    elapsedMs: live && startedAt != null ? Math.max(0, now - startedAt) : undefined,
    durationMs,
    tokens
  })
  const [view, setViewState] = useState<ReasoningView>(
    () => (id && reasoningViews.get(id)) || 'closed'
  )
  const setView = (v: ReasoningView): void => {
    if (id) reasoningViews.set(id, v)
    setViewState(v)
  }
  // sem texto (o provedor omite o raciocínio — `display: "omitted"` dos Claude ≥ 4.7): só o
  // cabeçalho com o tempo, sem caixa nem "expandir"
  const empty = !text
  const shown: ReasoningView = empty ? 'closed' : view === 'closed' && live ? 'box' : view
  const full = shown === 'full'
  // Caixa compacta enquanto o modelo pensa: acompanha o texto novo só se o usuário está no fim dela
  // (rolou para cima → não força a rolagem; voltou ao fim → volta a acompanhar).
  const boxRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  const onBoxScroll = (): void => {
    const el = boxRef.current
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
  }
  useLayoutEffect(() => {
    const el = boxRef.current
    if (!el || !live || shown !== 'box' || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [text, live, shown])
  if (empty)
    return (
      <div className={rail ? '' : 'mb-2'}>
        <div
          data-testid="reasoning-omitted"
          title="O modelo raciocina sem devolver o texto do raciocínio (só o tempo aparece aqui)."
          className={cn(
            'inline-flex items-center gap-1.5 text-[13px] text-subtle',
            rail ? 'h-7 px-2' : '-ml-1 px-1 py-0.5'
          )}
        >
          <Brain className={cn('size-3.5', live && 'animate-pulse-soft text-accent-strong')} />
          <span data-testid="reasoning-header">
            {header.label}
            {header.details.map((d) => (
              <span key={d} className="tabular-nums text-faint">
                {' · '}
                {d}
              </span>
            ))}
          </span>
        </div>
      </div>
    )
  return (
    <div className={rail ? '' : 'mb-2'}>
      <div className={cn('group/rsn flex items-center gap-0.5', rail ? 'h-7' : '-ml-1')}>
        <button
          type="button"
          onClick={() => setView(shown === 'closed' ? 'box' : 'closed')}
          aria-expanded={shown !== 'closed'}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-md text-[13px] text-subtle hover:bg-hover hover:text-fg',
            rail ? 'h-7 px-2' : 'px-1.5 py-0.5'
          )}
        >
          <Brain className={cn('size-3.5', live && 'animate-pulse-soft text-accent-strong')} />
          <span data-testid="reasoning-header">
            {header.label}
            {header.details.map((d) => (
              <span key={d} className="tabular-nums text-faint">
                {' · '}
                {d}
              </span>
            ))}
          </span>
          {/* no trilho, sem chevron (a bolinha e o ícone bastam; o hover indica que abre) */}
          {!rail && (
            <ChevronRight
              className={cn('size-3 transition-transform', shown !== 'closed' && 'rotate-90')}
            />
          )}
        </button>
        <IconButton
          size="xs"
          label={full ? 'Voltar para a caixa' : 'Expandir tudo'}
          onClick={() => setView(full ? 'box' : 'full')}
          className={cn(
            'text-faint',
            shown === 'closed' && 'opacity-0 group-hover/rsn:opacity-100 focus-visible:opacity-100'
          )}
        >
          {full ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
      </div>
      {shown !== 'closed' && (
        <div
          ref={boxRef}
          onScroll={full ? undefined : onBoxScroll}
          data-testid="reasoning-box"
          className={cn(
            'animate-fade-in text-[13px] leading-relaxed whitespace-pre-wrap text-subtle',
            // no trilho a linha da esquerda é a do próprio trilho: o texto alinha com o cabeçalho
            rail ? 'mt-0.5 mb-1.5 pl-2' : 'mt-1 ml-[9px] border-l border-border pl-3',
            !full && 'max-h-72 overflow-y-auto'
          )}
        >
          {text}
        </div>
      )}
    </div>
  )
}

/** Soma das chamadas ao Smart-Approve dos resultados das tools de uma resposta. */
interface JudgeTotals {
  calls: number
  promptTokens: number
  completionTokens: number
  cost: number
  hasCost: boolean
}

function judgeTotals(msg: StoredMessage, results: Map<string, StoredMessage>): JudgeTotals | null {
  if (msg.message.role !== 'assistant' || !msg.message.tool_calls?.length) return null
  const t: JudgeTotals = { calls: 0, promptTokens: 0, completionTokens: 0, cost: 0, hasCost: false }
  for (const tc of msg.message.tool_calls) {
    const rec = results.get(tc.id)?.meta.smartApprove
    if (!rec) continue
    t.calls++
    t.promptTokens += rec.usage?.promptTokens ?? 0
    t.completionTokens += rec.usage?.completionTokens ?? 0
    if (rec.usage?.cost != null) {
      t.cost += rec.usage.cost
      t.hasCost = true
    }
  }
  return t.calls ? t : null
}

/**
 * Buscas de tools feitas pelo provedor nesta resposta (busca nativa, 1.12.0 — blocos de `native`):
 * um chip por busca, ex.: "buscou tools: read_file, shell" (o padrão da busca no tooltip).
 */
function ToolSearchChips({ native }: { native?: NativeTurn }): React.JSX.Element | null {
  const list = nativeSearches(native)
  if (!list.length) return null
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {list.map((s, i) => (
        <Tip
          key={i}
          label={
            <span className="block max-w-[280px] leading-snug">
              Busca de tools feita pelo {native?.kind === 'openrouter' ? 'OpenRouter' : 'provedor'}
              {s.query ? (
                <>
                  {' '}
                  com <span className="font-mono">{s.query}</span>
                </>
              ) : null}
              . As encontradas passam a valer nesta conversa.
            </span>
          }
        >
          <span
            data-testid="tool-search-chip"
            className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[12px] text-subtle"
          >
            <SearchCode className="size-3" /> {nativeSearchChip(s)}
          </span>
        </Tip>
      ))}
    </div>
  )
}

/**
 * Modelo de uma chamada nas informações dela: o nome legível (`meta.modelName`, gravado pelo host —
 * protocolo 1.21.0 —, senão `listed`, o da lista em cache do provedor da sessão, senão o id sem o
 * fornecedor), com o id completo na dica.
 */
function ModelName({ msg, listed }: { msg: StoredMessage; listed?: string }): React.JSX.Element {
  const model = msg.meta.model ?? ''
  return (
    <Tip label={<span className="font-mono">{model}</span>}>
      <span data-testid="msg-model" className="truncate">
        {modelLabel(model, msg.meta.modelName, listed)}
      </span>
    </Tip>
  )
}

function UsageFooter({
  msg,
  judge,
  listed,
  reveal = true
}: {
  msg: StoredMessage
  judge?: JudgeTotals | null
  /** Nome do modelo da chamada na lista em cache do provedor da sessão. */
  listed?: string
  /** Só aparece no hover da mensagem (rodapé); false = sempre (dentro do tooltip da hora do trilho). */
  reveal?: boolean
}): React.JSX.Element | null {
  const u = msg.meta.usage
  // só o modelo e o modo da busca encolhem (com reticências); números ficam inteiros — em coluna
  // estreita eles encolhiam sem quebrar e um passava por cima do outro
  const parts: { node: ReactNode; truncate?: boolean }[] = []
  if (msg.meta.model)
    parts.push({
      truncate: true,
      node: <ModelName msg={msg} listed={listed} />
    })
  if (u) {
    parts.push({
      node: (
        <Tip label="Tokens de entrada / saída / lidos do cache">
          <span className="tabular-nums">
            {formatTokens(u.promptTokens)} in · {formatTokens(u.completionTokens)} out
            {u.cachedTokens ? <> · {formatTokens(u.cachedTokens)} cache</> : null}
            {u.reasoningTokens ? <> · {formatTokens(u.reasoningTokens)} raciocínio</> : null}
          </span>
        </Tip>
      )
    })
    const cost = formatCost(u.cost)
    if (cost) parts.push({ node: <span className="tabular-nums">{cost}</span> })
  }
  const d = formatDuration(msg.meta.durationMs)
  if (d) parts.push({ node: <span className="tabular-nums">{d}</span> })
  // busca nativa de tools (1.12.0): o modo em que a resposta foi gerada (só exibição)
  const ts = msg.meta.toolSearch
  const tsLabel = ts ? toolSearchMetaLabel(ts) : null
  if (ts && tsLabel)
    parts.push({
      truncate: true,
      node: (
        <Tip
          label={
            <span className="block max-w-[280px] leading-snug">
              Envio das tools nesta resposta: {tsLabel}
              {ts.reason ? ` — ${ts.reason}` : ''}
            </span>
          }
        >
          <span data-testid="tool-search-meta" data-mode={ts.mode} className="truncate">
            {tsLabel}
          </span>
        </Tip>
      )
    })
  if (judge)
    parts.push({
      node: (
        <Tip
          label={
            <span>
              Smart-Approve: {judge.calls} chamada{judge.calls > 1 ? 's' : ''} ao juiz ·{' '}
              {formatTokens(judge.promptTokens)} in · {formatTokens(judge.completionTokens)} out
              {judge.hasCost ? ` · ${formatCost(judge.cost) ?? '$0'}` : ''} — fora do histórico, não
              somado acima
            </span>
          }
        >
          <span data-testid="judge-usage" className="tabular-nums">
            juiz {judge.hasCost ? (formatCost(judge.cost) ?? '$0') : `${judge.calls}×`}
          </span>
        </Tip>
      )
    })
  if (parts.length === 0) return null
  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-1.5 text-[12px] text-subtle',
        reveal ? 'meta-reveal' : 'flex-wrap'
      )}
    >
      {parts.map((p, i) => (
        <span
          key={i}
          className={cn(
            'flex items-center gap-1.5',
            p.truncate ? 'min-w-0' : 'shrink-0 whitespace-nowrap'
          )}
        >
          {i > 0 && <span>·</span>}
          {p.node}
        </span>
      ))}
    </div>
  )
}

/**
 * Hora da mensagem ("14:28"), sempre visível (pedido do usuário 2026-12-06: o que fica no hover são
 * as informações e as opções); tooltip com data e hora completas.
 */
function MsgTime({ ts, className }: { ts: number; className?: string }): React.JSX.Element {
  return (
    <Tip label={formatFullDateTime(ts)}>
      <span
        data-testid="msg-time"
        className={cn(
          'shrink-0 cursor-default text-[12px] whitespace-nowrap text-faint tabular-nums select-none',
          className
        )}
      >
        {formatTime(ts)}
      </span>
    </Tip>
  )
}

/** Pílula do dia entre mensagens ("Hoje" / "Ontem" / "qui., 15 de out."). */
function DayPill({ label, className }: { label: string; className?: string }): React.JSX.Element {
  return (
    <span className={cn('rounded-full px-2.5 py-0.5 text-[13px] text-subtle', className)}>
      {label}
    </span>
  )
}

function DaySeparator({ ts, now }: { ts: number; now: number }): React.JSX.Element {
  return (
    <div
      data-day-sep={ts}
      data-day-label={dayLabel(ts, now)}
      data-testid="day-separator"
      className="pointer-events-none flex h-6 items-center justify-center mt-2 mb-4 select-none"
    >
      <DayPill label={dayLabel(ts, now)} />
    </div>
  )
}

/**
 * Troca de modelo/provedor na conversa (protocolo 1.21.0, §4.3.8 — `modelSwitchIds`): antes da 1ª
 * resposta do par novo, "Agora: <modelo> · <provedor>" como marcador de sistema (DESIGN §6); o id
 * completo na dica. `listed` = o nome na lista em cache do provedor da sessão.
 */
function ModelSwitch({ msg, listed }: { msg: StoredMessage; listed?: string }): React.JSX.Element {
  const model = msg.meta.model ?? ''
  const provider = msg.meta.providerName
  return (
    <div data-testid="model-switch" className="chat-marker select-none">
      <ArrowRightLeft className="size-3.5 shrink-0" aria-hidden />
      <Tip label={<span className="font-mono">{model}</span>}>
        <span data-testid="model-switch-label" className="min-w-0 cursor-default truncate">
          Agora:{' '}
          <span className="font-medium text-muted">
            {modelLabel(model, msg.meta.modelName, listed)}
          </span>
          {provider && ` · ${provider}`}
        </span>
      </Tip>
    </div>
  )
}

/** "Agora" que muda à meia-noite local (e ao voltar o foco, p/ cobrir suspensão) — Hoje → Ontem. */
function useToday(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setTimeout(() => setNow(Date.now()), msUntilNextDay(now))
    const onFocus = (): void => {
      if (dayKey(Date.now()) !== dayKey(now)) setNow(Date.now())
    }
    window.addEventListener('focus', onFocus)
    return () => {
      clearTimeout(t)
      window.removeEventListener('focus', onFocus)
    }
  }, [now])
  return now
}

function ActionBtn({
  label,
  onClick,
  children,
  danger
}: {
  label: string
  onClick: () => void
  children: ReactNode
  danger?: boolean
}): React.JSX.Element {
  return (
    <IconButton size="xs" label={label} onClick={onClick} tone={danger ? 'danger' : 'default'}>
      {children}
    </IconButton>
  )
}

function MessageActions({
  msg,
  canEdit,
  onEdit,
  onRegenerate,
  align = 'start'
}: {
  msg: StoredMessage
  canEdit: boolean
  onEdit: () => void
  onRegenerate?: () => void
  align?: 'start' | 'end'
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [confirm, setConfirm] = useState(false)
  // marcador da interrupção (§4.3.8): nada a copiar nem a editar (o texto dele é o aviso)
  const marker = isEmptyInterrupted(msg)
  const text = marker ? '' : messageText(msg.message.content)
  return (
    <div
      className={cn(
        'flex items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100',
        align === 'end' && 'justify-end',
        confirm && 'opacity-100'
      )}
      onMouseLeave={() => setConfirm(false)}
    >
      <MessageInfo msg={msg} />
      {text && <CopyButton text={text} label="" className="w-6 justify-center" />}
      {canEdit && !marker && (
        <ActionBtn label="Editar" onClick={onEdit}>
          <Pencil className="size-3.5" />
        </ActionBtn>
      )}
      {canEdit &&
        (confirm ? (
          <ConfirmDelete
            question="Apagar mensagem?"
            onCancel={() => setConfirm(false)}
            onConfirm={() => void run(() => api.messages.delete(msg.id), 'Erro ao apagar mensagem')}
          />
        ) : (
          <ActionBtn label="Apagar mensagem" onClick={() => setConfirm(true)} danger>
            <Trash2 className="size-3.5" />
          </ActionBtn>
        ))}
      {onRegenerate && (
        <ActionBtn label="Regenerar resposta" onClick={onRegenerate}>
          <RotateCcw className="size-3.5" />
        </ActionBtn>
      )}
    </div>
  )
}

function InlineEditor({
  initial,
  onCancel,
  onSave,
  mode = 'replace',
  allowEmpty,
  hints
}: {
  initial: string
  onCancel: () => void
  onSave: (text: string) => void
  /**
   * 'replace' = edita o histórico salvo no lugar (não reenvia nada). 'branch' = envia como NOVA
   * VERSÃO da mensagem (a atual continua salva) e o agente responde.
   */
  mode?: 'replace' | 'branch'
  /** Modo 'branch': texto vazio pode ser enviado (a mensagem tem anexos). */
  allowEmpty?: boolean
  /** Linhas extras sob o rodapé (avisos do modo 'branch'). */
  hints?: ReactNode[]
}): React.JSX.Element {
  const [text, setText] = useState(initial)
  const branch = mode === 'branch'
  const canSave = !branch || (text !== initial && (allowEmpty || text.trim() !== ''))
  const save = (): void => {
    if (canSave) onSave(text)
  }
  return (
    <div className="w-full animate-fade-in">
      <AutoTextarea
        autoFocus
        value={text}
        minRows={2}
        maxRows={20}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            onCancel()
          }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            save()
          }
        }}
        className="field leading-relaxed"
      />
      <div className="mt-2 flex items-center justify-end gap-2">
        <span data-testid="editor-note" className="mr-auto text-[12px] text-subtle">
          {branch
            ? 'Envia como nova versão — a atual continua salva (‹ › para alternar)'
            : 'Edita o histórico salvo — não reenvia nada.'}
        </span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Tip
          label={branch ? 'Enviar como nova versão' : 'Salvar'}
          shortcut={isMac ? '⌘+Enter' : 'Ctrl+Enter'}
        >
          <span>
            <Button size="sm" variant="primary" disabled={!canSave} onClick={save}>
              {branch ? 'Enviar' : 'Salvar'}
            </Button>
          </span>
        </Tip>
      </div>
      {hints && hints.length > 0 && (
        <div data-testid="editor-hints" className="mt-1.5 space-y-0.5 text-[12px] text-faint">
          {hints.map((h, i) => (
            <p key={i}>{h}</p>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------- Mensagens ----------

function UserMessage({
  msg,
  canEdit,
  ctx
}: {
  msg: StoredMessage
  canEdit: boolean
  ctx: Ctx
}): React.JSX.Element {
  const enter = useEnter(msg.id)
  const run = useStore((s) => s.run)
  const editBranch = useStore((s) => s.editBranch)
  const [editing, setEditing] = useState(false)
  const text = msg.message.role === 'user' ? messageText(msg.message.content) : ''
  const hasAttachments =
    messageAttachments(msg.message).length > 0 || messageSkills(msg.message).length > 0
  const kind = msg.meta.kind
  // mensagem digitada na principal: editar = nova versão (ramo); o resto edita no lugar
  const branch = isBranchEditable(msg, ctx.depth)
  /** Arquivo selecionado ao enviar (1.13.0): linha acima do balão com o texto exato no tooltip. */
  const openFile = storedOpenFile(msg.meta)
  return (
    <div
      className={cn('group/msg flex flex-col items-end gap-1 py-1.5', enter)}
      onContextMenu={(e) =>
        // botão direito: as mesmas ações da barra do hover (SPEC → "Menu de contexto")
        !editing &&
        contributeCtx(e, {
          copy: { copyMessage: text },
          run: canEdit ? { editMessage: () => setEditing(true) } : undefined
        })
      }
    >
      {editing ? (
        <InlineEditor
          initial={text}
          mode={branch ? 'branch' : 'replace'}
          allowEmpty={hasAttachments}
          hints={branch ? ctx.editHints(msg) : undefined}
          onCancel={() => setEditing(false)}
          onSave={(t) => {
            setEditing(false)
            if (branch) void editBranch(ctx.sessionId, msg.id, withText(msg.message, t))
            else
              void run(
                () => api.messages.update(msg.id, withText(msg.message, t)),
                'Erro ao editar'
              )
          }}
        />
      ) : (
        <>
          {(kind === 'queued' || kind === 'forced') && (
            <span className="flex items-center gap-1 text-[12px] text-subtle">
              {kind === 'forced' ? <Zap className="size-3 text-warning" /> : null}
              {kind === 'forced' ? 'enviada agora (interrompeu o agente)' : 'da fila'}
            </span>
          )}
          {openFile && <OpenFileLine chatId={ctx.chatId} path={openFile.path} />}
          {msg.message.role === 'user' && Array.isArray(msg.message.content) && (
            <MessageAttachments parts={msg.message.content} />
          )}
          {(text || !hasAttachments) && (
            <div
              data-voice={msg.meta.voice?.source}
              className={cn(
                'user-bubble whitespace-pre-wrap',
                // fala da chamada (transcrição): itálico; ditado é texto revisado — normal
                msg.meta.voice?.source === 'call' && 'italic'
              )}
            >
              <MentionText chatId={ctx.chatId} text={text} />
            </div>
          )}
          <BubbleFooter msg={msg} branch={ctx.switcher(msg)}>
            <MessageActions
              msg={msg}
              canEdit={canEdit}
              onEdit={() => setEditing(true)}
              align="end"
            />
            <AutoTitleBadge rec={msg.meta.autoTitle} />
          </BubbleFooter>
        </>
      )}
    </div>
  )
}

/**
 * Linha sob o balão (alinhada à direita): ‹ i/n › (sempre visível, se houver versões) + ações no
 * hover + hora sempre visível.
 */
function BubbleFooter({
  msg,
  branch,
  children
}: {
  msg: StoredMessage
  branch?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  return (
    <div className="-mt-0.5 flex min-h-6 items-center justify-end gap-1.5 pr-1">
      {branch}
      {children}
      <VoiceBadge voice={msg.meta.voice} role="user" />
      <MsgTime ts={msg.createdAt} />
    </div>
  )
}

function SyntheticMessage({
  msg,
  canEdit
}: {
  msg: StoredMessage
  canEdit: boolean
}): React.JSX.Element {
  const m = msg.message
  const text = messageText(m.content)
  const isToolResult = /^<tool_result/.test(text)
  // tarefa de subagente com anexos (delegate_task `attachments`): as miniaturas abaixo da linha
  const media =
    m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p._attachment)
      ? m.content
      : null
  const row = (
    <div className="group/msg flex min-h-7 items-center gap-2 py-1 pl-1 text-[13px] text-subtle">
      <span className="shrink-0">
        {isToolResult ? 'Resultado de tool (texto)' : 'Mensagem do app'} ·{' '}
        <span className="font-mono">{m.role}</span>
      </span>
      <MessageInfo msg={msg} />
      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-faint">{text}</span>
      {canEdit && (
        <span className="opacity-0 transition-opacity group-hover/msg:opacity-100">
          <ActionBtn
            label="Apagar mensagem"
            onClick={() => void useStore.getState().run(() => api.messages.delete(msg.id))}
            danger
          >
            <Trash2 className="size-3.5" />
          </ActionBtn>
        </span>
      )}
      <MsgTime ts={msg.createdAt} />
    </div>
  )
  if (!media) return row
  return (
    <div>
      {row}
      <div className="pb-1.5 pl-7">
        <MessageAttachments parts={media} align="start" />
      </div>
    </div>
  )
}

/**
 * Barra vermelha do erro. `enter` = entra com o deslize (só o erro que CHEGOU agora): antes ela
 * deslizava a cada montagem — abrir/voltar à conversa, a janela de mensagens remontando ao rolar —,
 * e a barra subia 8 px sozinha logo depois de aparecer (2026-12-07, "eu rolo para baixo para ver a
 * barra vermelha e ele lentamente sobe um pouco"). Mesma regra das mensagens (`useEnter`).
 */
function ErrorRow({
  text,
  detail,
  onDismiss,
  action,
  enter = false
}: {
  text: string
  /**
   * Falha classificada (1.23.0 — sem crédito / limite de uso): `text` é a frase curta e `detail` o
   * erro cru, atrás de "Erro original" (o mesmo que o modelo e o agente pai não recebem mais).
   */
  detail?: string
  onDismiss?: () => void
  action?: ReactNode
  enter?: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className={cn('alert alert-danger my-2', enter && 'animate-slide-up')}>
      <CircleAlert />
      <div className="min-w-0 flex-1">
        {detail ? (
          <>
            <div
              data-testid="error-failure"
              className="text-[13px] leading-relaxed break-words text-danger"
            >
              {text}
            </div>
            <button
              type="button"
              data-testid="error-raw-toggle"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="mt-1 flex items-center gap-1 text-[12px] text-subtle hover:text-fg"
            >
              <ChevronRight className={cn('size-3 transition-transform', open && 'rotate-90')} />
              Erro original
            </button>
            {open && (
              <div
                data-testid="error-raw"
                className="mt-1 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap text-muted"
              >
                {detail}
              </div>
            )}
          </>
        ) : (
          <div className="font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap text-danger">
            {text}
          </div>
        )}
        {action && <div className="mt-2">{action}</div>}
      </div>
      {onDismiss && (
        <IconButton size="xs" label="Dispensar" onClick={onDismiss} className="-my-1 -mr-2">
          <X />
        </IconButton>
      )}
    </div>
  )
}

/** Erro HTTP/do modelo persistido (meta.kind 'error'): só exibição, nunca enviado à API. */
function ErrorMessage({ msg, ctx }: { msg: StoredMessage; ctx: Ctx }): React.JSX.Element {
  const run = useStore((s) => s.run)
  const regenerate = useStore((s) => s.regenerate)
  const text = msg.meta.error ?? messageText(msg.message.content ?? '')
  // 1.23.0: falha classificada (sem crédito / limite de uso) → a frase curta, o cru em "Erro original"
  const phrase = failurePhrase(msg.meta)
  const canEdit = !ctx.readOnly && !ctx.busy
  // erro que fecha o caminho: "Tentar de novo" (resposta só com erros → o runner substitui)
  const isLast = msg.id === ctx.trailingErrorId
  const ctxError = isLast && !ctx.readOnly && !ctx.busy && isContextLengthError(text)
  // desliza só se chegou ao vivo agora (remontar não anima — ver ErrorRow)
  const enter = useEnter(msg.id)
  return (
    <div className="group/msg py-1">
      <ErrorRow
        text={phrase ?? text}
        detail={phrase ? text : undefined}
        enter={!!enter}
        action={ctxError ? <CompactRetryButton sessionId={ctx.sessionId} /> : undefined}
      />
      <div className="-mt-1 flex min-h-6 items-center gap-0.5">
        {canEdit && (
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
            <MessageInfo msg={msg} />
            <ActionBtn
              label="Apagar mensagem"
              onClick={() => void run(() => api.messages.delete(msg.id), 'Erro ao apagar mensagem')}
              danger
            >
              <Trash2 className="size-3.5" />
            </ActionBtn>
            {isLast && (
              <ActionBtn
                label="Tentar de novo (regenerar)"
                onClick={() => void regenerate(ctx.sessionId, msg.id)}
              >
                <RotateCcw className="size-3.5" />
              </ActionBtn>
            )}
          </div>
        )}
        <MsgTime ts={msg.createdAt} className="ml-auto" />
      </div>
    </div>
  )
}

/** "Compactar e tentar de novo" — para erros de contexto excedido. */
function CompactRetryButton({ sessionId }: { sessionId: string }): React.JSX.Element {
  const compact = useStore((s) => s.compact)
  return (
    <Button
      size="sm"
      variant="secondary"
      icon={<Layers className="size-3.5 text-accent-strong" />}
      onClick={() => void compact(sessionId, true)}
    >
      Compactar e tentar de novo
    </Button>
  )
}

/** Conteúdo do resumo (entre as tags <conversation_summary>). */
function summaryOf(text: string): string {
  const m = /<conversation_summary>\n?([\s\S]*?)\n?<\/conversation_summary>/.exec(text)
  return (m ? m[1] : text).trim()
}

/** Fronteira de compactação: resumo enviado como role:user no início do histórico ativo. */
function CompactionCard({
  msg,
  canEdit,
  stale,
  listed
}: {
  msg: StoredMessage
  canEdit: boolean
  /** Nome do modelo do resumo na lista em cache do provedor da sessão. */
  listed?: string
  /** Fronteira antiga (antes da mais recente): também não é mais enviada. */
  stale?: boolean
}): React.JSX.Element {
  const enter = useEnter(msg.id)
  const run = useStore((s) => s.run)
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const text = msg.message.role === 'user' ? messageText(msg.message.content) : ''
  const summary = summaryOf(text)
  const meta = msg.meta
  const u = meta.compactUsage
  const cost = formatCost(u?.cost)
  return (
    <div data-testid="compaction-card" className={cn('group/msg chat-step my-3', enter)}>
      <div className="step-head hover:bg-transparent">
        <Layers className="step-icon" />
        <span className="step-name">Resumo da conversa</span>
        <span className="min-w-0 truncate text-subtle">
          · {stale ? 'substituído por um resumo mais recente' : 'início do histórico enviado'}
        </span>
        <CompactionMessageInfo msg={msg} side="left" />
        <div className="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100 has-[[data-confirm]]:opacity-100">
          <CopyButton text={summary} label="" className="w-6 justify-center" />
          {canEdit &&
            (confirm ? (
              <ConfirmDelete
                question="Apagar o resumo? (volta a enviar tudo)"
                onCancel={() => setConfirm(false)}
                onConfirm={() =>
                  void run(() => api.messages.delete(msg.id), 'Erro ao apagar o resumo')
                }
              />
            ) : (
              <ActionBtn
                label="Apagar resumo (desfaz a compactação)"
                onClick={() => setConfirm(true)}
                danger
              >
                <Trash2 className="size-3.5" />
              </ActionBtn>
            ))}
        </div>
      </div>
      <div className="step-body">
        <div
          className={cn(
            'text-fg',
            !open &&
              'max-h-[132px] overflow-hidden [mask-image:linear-gradient(to_bottom,black_55%,transparent)]'
          )}
        >
          <Markdown text={summary} />
        </div>
        <div className="flex min-w-0 items-center gap-2 text-[12px] text-faint">
          <Button size="sm" variant="ghost" className="-ml-2.5" onClick={() => setOpen((o) => !o)}>
            {open ? 'Recolher' : 'Ver resumo completo'}
          </Button>
          <span className="meta-reveal ml-auto flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-subtle tabular-nums">
            {meta.usageBefore != null && (
              <Tip label="Contexto antes → estimativa logo depois (system + resumo)">
                <span>
                  {formatTokens(meta.usageBefore)} → ~{formatTokens(meta.contextEstimate)} tokens
                </span>
              </Tip>
            )}
            {meta.model && (
              <>
                <span>·</span>
                <ModelName msg={msg} listed={listed} />
              </>
            )}
            {cost && (
              <>
                <span>·</span>
                <span>{cost}</span>
              </>
            )}
            {formatDuration(meta.durationMs) && (
              <>
                <span>·</span>
                <span>{formatDuration(meta.durationMs)}</span>
              </>
            )}
            <span>·</span>
            <MsgTime ts={msg.createdAt} />
          </span>
        </div>
      </div>
    </div>
  )
}

/** Compactação em andamento (resumo transmitido ao vivo) ou agendada. */
function LiveCompaction({ state }: { state: CompactionState }): React.JSX.Element {
  if (state.state === 'scheduled') {
    return (
      <div className="chat-marker">
        <Clock className="size-3.5 shrink-0" />
        Compactação agendada para o próximo passo do agente.
      </div>
    )
  }
  return (
    <div data-testid="compaction-live" className="chat-step my-3">
      <div className="step-head hover:bg-transparent">
        <Spinner className="step-icon" />
        <span className="step-name">Compactando conversa…</span>
        <span className="step-sum">
          o modelo está resumindo o histórico (esta request não entra no histórico)
        </span>
      </div>
      {state.text && (
        <div className="step-body max-h-72 overflow-y-auto text-fg">
          <Markdown text={state.text} streaming />
        </div>
      )}
    </div>
  )
}

// ---------- Mensagens de outras origens (outro chat, agente pai, subagente) ----------

/** Rótulo acima de uma bolha de usuário que não foi digitada aqui (ou "Você" num subagente). */
function OriginLabel({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <span className="flex items-center gap-1 text-[12px] font-medium text-accent-strong">
      {children}
    </span>
  )
}

/** Mensagem entregue por outro chat (send_to_chat): "De: <título>" com link para o chat de origem. */
function InterChatMessage({
  msg,
  canEdit,
  branch
}: {
  msg: StoredMessage
  canEdit: boolean
  /** ‹ i/n › (versões desta mensagem), se houver. */
  branch?: ReactNode
}): React.JSX.Element {
  const enter = useEnter(msg.id)
  const run = useStore((s) => s.run)
  const openChat = useStore((s) => s.openChat)
  const openLiveChat = useStore((s) => s.openLiveChat)
  const source = useStore((s) => s.chats.find((c) => c.id === msg.meta.fromChatId))
  // 1.26.0: a origem pode ser um chat só ao vivo de outro dispositivo (abre como chat ao vivo)
  const liveSource = useStore((s) =>
    source ? undefined : s.liveChats.find((c) => c.chatId === msg.meta.fromChatId)
  )
  const [editing, setEditing] = useState(false)
  const text = msg.message.role === 'user' ? messageText(msg.message.content) : ''
  const { body } = splitInterChatText(text)
  const title = source?.title || liveSource?.title || msg.meta.fromChatTitle || 'outro chat'
  return (
    <div
      data-testid="inter-chat-message"
      className={cn('group/msg flex flex-col items-end gap-1 py-1.5', enter)}
      onContextMenu={(e) =>
        !editing &&
        contributeCtx(e, {
          copy: { copyMessage: text },
          run: canEdit ? { editMessage: () => setEditing(true) } : undefined
        })
      }
    >
      {editing ? (
        <InlineEditor
          initial={text}
          onCancel={() => setEditing(false)}
          onSave={(t) => {
            setEditing(false)
            void run(() => api.messages.update(msg.id, withText(msg.message, t)), 'Erro ao editar')
          }}
        />
      ) : (
        <>
          <OriginLabel>
            <MessagesSquare className="size-3" />
            De:{' '}
            {source || liveSource ? (
              <button
                type="button"
                onClick={() =>
                  void (source ? openChat(source.id) : openLiveChat(liveSource!.chatId))
                }
                className="underline-offset-2 hover:underline"
              >
                {title}
              </button>
            ) : (
              // fora das listas: apagado, ou o dispositivo dele está offline (1.26.0)
              <span>{title} (apagado ou offline)</span>
            )}
            {msg.meta.interChatHops && msg.meta.interChatHops > 1 ? (
              <span className="font-normal text-faint">
                · {msg.meta.interChatHops}º salto entre chats
              </span>
            ) : null}
          </OriginLabel>
          <div className="origin-bubble whitespace-pre-wrap">{body}</div>
          <BubbleFooter msg={msg} branch={branch}>
            <MessageActions
              msg={msg}
              canEdit={canEdit}
              onEdit={() => setEditing(true)}
              align="end"
            />
          </BubbleFooter>
        </>
      )}
    </div>
  )
}

/**
 * Mensagem do agente pai (message_subagent), de um subagente irmão (mensagem direta ou broadcast)
 * ou do usuário, numa subsessão.
 */
function SubsessionUserMessage({
  msg,
  canEdit,
  from
}: {
  msg: StoredMessage
  canEdit: boolean
  from: 'you' | 'parent' | 'sibling'
}): React.JSX.Element {
  const enter = useEnter(msg.id)
  const sibling = useStore((s) =>
    from === 'sibling' && msg.meta.fromSessionId ? s.sessions[msg.meta.fromSessionId] : undefined
  )
  const text = msg.message.role === 'user' ? messageText(msg.message.content) : ''
  const split = from === 'sibling' ? splitSiblingText(text) : null
  const body =
    from === 'parent'
      ? text.replace(/^\[Mensagem do agente pai\]\n/, '')
      : split
        ? split.body
        : text
  const broadcast = msg.meta.kind === 'sibling-broadcast'
  const siblingName = sibling?.title || split?.title || 'Subagente'
  const hasAttachments =
    messageAttachments(msg.message).length > 0 || messageSkills(msg.message).length > 0
  return (
    <div
      data-testid={
        from === 'parent'
          ? 'parent-message'
          : from === 'sibling'
            ? 'sibling-message'
            : 'user-in-sub'
      }
      className={cn('group/msg flex flex-col items-end gap-1 py-1.5', enter)}
      onContextMenu={(e) => contributeCtx(e, { copy: { copyMessage: text } })}
    >
      <OriginLabel>
        {from === 'parent' ? (
          <>
            <Bot className="size-3" /> Agente pai
          </>
        ) : from === 'sibling' ? (
          <>
            {broadcast ? <Radio className="size-3" /> : <Users className="size-3" />}
            {broadcast ? 'Broadcast do irmão' : 'Mensagem do irmão'} {siblingName}
          </>
        ) : (
          <>
            <User className="size-3" /> Você
          </>
        )}
      </OriginLabel>
      {msg.message.role === 'user' && Array.isArray(msg.message.content) && (
        <MessageAttachments parts={msg.message.content} />
      )}
      {(body || !hasAttachments) && (
        <div
          className={cn('whitespace-pre-wrap', from === 'you' ? 'user-bubble' : 'origin-bubble')}
        >
          {body}
        </div>
      )}
      <BubbleFooter msg={msg}>
        <MessageActions msg={msg} canEdit={canEdit} onEdit={() => undefined} align="end" />
      </BubbleFooter>
    </div>
  )
}

/** Resultado de um subagente em segundo plano (ou atualização) injetado como role:user sintética. */
function CallbackCard({
  msg,
  chatId,
  canEdit
}: {
  msg: StoredMessage
  chatId: string
  canEdit: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const openChat = useStore((s) => s.openChat)
  const sub = useStore((s) =>
    msg.meta.subSessionId ? s.sessions[msg.meta.subSessionId] : undefined
  )
  const text = msg.message.role === 'user' ? messageText(msg.message.content) : ''
  const nl = text.indexOf('\n')
  // exibição: sem os colchetes e sem o id (o id completo fica no (i) e no link da subsessão)
  const header = (nl === -1 ? text : text.slice(0, nl))
    .replace(/^\[|\]$/g, '')
    .replace(/ \(id [^)]+\)/, '')
  const body = nl === -1 ? '' : text.slice(nl + 1)
  const failed = / (falhou|foi cancelado|não concluiu)$/.test(header)
  return (
    <div data-testid="subagent-callback" className="group/msg chat-step my-2">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => e.key === 'Enter' && setOpen((o) => !o)}
        className="step-head"
      >
        <ChevronRight className="step-chevron" data-open={open} />
        <Bot className={cn('step-icon', failed && 'text-danger')} />
        <span className="min-w-0 flex-1 truncate text-fg">{header}</span>
        <span onClick={(e) => e.stopPropagation()} className="flex items-center gap-1">
          <MessageInfo msg={msg} side="left" />
          {sub && <OpenSubButton onClick={() => void openChat(chatId, sub.id)} />}
          {canEdit && (
            <ActionBtn
              label="Apagar mensagem"
              onClick={() => void useStore.getState().run(() => api.messages.delete(msg.id))}
              danger
            >
              <Trash2 className="size-3.5" />
            </ActionBtn>
          )}
          <MsgTime ts={msg.createdAt} className="ml-1" />
        </span>
      </div>
      {!open && body && (
        <div className="step-body">
          <p className="line-clamp-2 text-[13px] leading-relaxed text-muted">{body}</p>
        </div>
      )}
      {open && body && (
        <div className="step-body max-h-96 overflow-y-auto text-fg">
          <Markdown text={body} />
        </div>
      )}
    </div>
  )
}

/**
 * Agendamento (kind 'schedule', role user sintética): disparo — título, execução, lembrete e a saída
 * da tool (recolhível) — ou aviso de cancelamento com os ids. O texto exato vai no (i).
 */
function ScheduleCard({
  msg,
  canEdit
}: {
  msg: StoredMessage
  canEdit: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const sm = msg.meta.schedule
  const text = msg.message.role === 'user' ? messageText(msg.message.content) : ''
  if (sm?.event === 'canceled') {
    // cancelamento: marcador de sistema centralizado (sem moldura de aviso)
    return (
      <div data-testid="schedule-notice" className="group/msg chat-marker flex-col gap-0.5">
        <span className="flex flex-wrap items-center justify-center gap-x-1.5">
          <AlarmClockOff className="size-3.5 shrink-0" />
          <span>
            {sm.items.length === 1 ? 'Agendamento cancelado' : 'Agendamentos cancelados'} —{' '}
            {END_REASON_TEXT[sm.reason].replace(/^cancelado: /, '')}
          </span>
          <MessageInfo msg={msg} side="left" />
          <MsgTime ts={msg.createdAt} />
        </span>
        <span className="flex flex-wrap justify-center gap-x-3 text-[12px] text-faint">
          {sm.items.map((i) => (
            <span key={i.id} className="max-w-full truncate">
              <span className="font-mono">{i.id}</span> {i.title}
            </span>
          ))}
        </span>
      </div>
    )
  }
  const output = scheduleFireOutput(text)
  const tool = sm?.event === 'fire' ? sm.tool : undefined
  const failed = !!tool && tool.status !== 'ok'
  const run =
    sm?.event === 'fire' && (sm.everyMs || sm.run > 1)
      ? `execução ${sm.run}${sm.times ? ` de ${sm.times}` : ''}${sm.nextAt ? '' : ' (última)'}`
      : ''
  return (
    <div data-testid="schedule-fire" className="group/msg chat-step my-2">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => e.key === 'Enter' && setOpen((o) => !o)}
        className="step-head"
      >
        <ChevronRight className="step-chevron" data-open={open} />
        <AlarmClock className={cn('step-icon', failed && 'text-danger')} />
        <span className="min-w-0 flex-1 truncate text-fg">
          <span className="font-medium">Agendamento</span> {sm?.event === 'fire' ? sm.title : ''}
          {run && <span className="text-subtle"> · {run}</span>}
          {sm?.event === 'fire' && sm.lateMs ? (
            <span className="text-warning"> · atrasado {fmtDuration(sm.lateMs)}</span>
          ) : null}
          {sm?.event === 'fire' && sm.replaced ? (
            <span className="text-subtle">
              {' '}
              · substitui {sm.replaced} não entregue{sm.replaced > 1 ? 's' : ''}
            </span>
          ) : null}
        </span>
        <span onClick={(e) => e.stopPropagation()} className="flex items-center gap-1">
          <span className="step-meta font-mono">{sm?.event === 'fire' ? sm.id : ''}</span>
          <MessageInfo msg={msg} side="left" />
          {canEdit && (
            <ActionBtn
              label="Apagar mensagem"
              onClick={() => void useStore.getState().run(() => api.messages.delete(msg.id))}
              danger
            >
              <Trash2 className="size-3.5" />
            </ActionBtn>
          )}
          <MsgTime ts={msg.createdAt} className="ml-1" />
        </span>
      </div>
      {((sm?.event === 'fire' && sm.message) || tool) && (
        <div className="step-body">
          {sm?.event === 'fire' && sm.message && (
            <p className="text-[13px] leading-relaxed whitespace-pre-wrap text-fg">{sm.message}</p>
          )}
          {tool && (
            <div className="min-w-0">
              <p className="flex min-h-6 items-center gap-1.5 font-mono text-[12px] text-muted">
                <Wrench className="size-3 shrink-0 text-faint" />
                <span className="min-w-0 truncate">{scheduleToolSummary(tool, 90)}</span>
                <span className={cn('shrink-0', failed ? 'text-danger' : 'text-success')}>
                  · {tool.status === 'ok' ? 'ok' : tool.status === 'denied' ? 'bloqueada' : 'erro'}
                </span>
              </p>
              {output !== null && (
                <pre
                  data-testid="schedule-output"
                  className={cn('step-block mt-1', open ? 'max-h-96' : 'max-h-[4.5rem]')}
                >
                  {output.trim() || '(sem saída)'}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

interface Ctx {
  chatId: string
  sessionId: string
  busy: boolean
  readOnly: boolean
  results: Map<string, StoredMessage>
  runs: Record<string, ToolRun>
  approvals: ApprovalRequest[]
  /** Aprovações de todas as sessões (para mostrar a do subagente no card de delegate). */
  allApprovals: ApprovalRequest[]
  childByToolCall: Map<string, Session>
  /** Aprovações das subárvores dos delegates desta sessão, por âncora (card do delegate). */
  hostedBy: Map<string, ApprovalRequest[]>
  /** Profundidade da sessão (0 = principal). */
  depth: number
  /** Última resposta do assistente de cada turno do caminho (onde fica "Regenerar resposta"). */
  regenTargets: Set<string>
  /** Erro persistido que fecha o caminho ("Tentar de novo"), ou null. */
  trailingErrorId: string | null
  /** ‹ i/n › da mensagem (null = só uma versão). `reveal`: só aparece no hover, como os outros ícones do rodapé. */
  switcher: (m: StoredMessage, reveal?: boolean) => ReactNode
  /** Avisos do editor de nova versão (fronteira de compactação, subagentes que serão parados…). */
  editHints: (m: StoredMessage) => ReactNode[]
  /** Trilho do agente: o lugar de cada chamada (id da mensagem; o rascunho em `DRAFT_RAIL_ID`). */
  rail: Map<string, CallRail>
  /** Nomes da lista em cache do provedor da sessão (id → nome): o modelo de cada chamada (1.21.0). */
  modelNames: ReadonlyMap<string, string>
}

/**
 * Trilho do trabalho do agente (DESIGN §6 "Trilho", pedido do usuário 2026-12-06 — regras em
 * `lib/rail.ts`): cada resposta é uma chamada ao modelo; raciocínio e tools são bolinhas, texto e
 * arquivos ficam com a linha ao lado (entre a primeira e a última bolinha do trecho), a resposta final
 * sem linha. Tudo na mesma coluna do texto; a coluna do trilho fica pendurada na margem esquerda. Entre
 * uma chamada e a seguinte, uma faixa (tracejada quando a linha passa) com as informações da chamada
 * de cima, a hora sempre à direita e as opções no hover; a última chamada do trecho, o rodapé de sempre.
 */
/** Id do rascunho no plano do trilho. */
const DRAFT_RAIL_ID = '(rascunho)'

/** present_file que vira os cards dos arquivos (sem o cabeçalho de tool). */
function showsFileCards(name: string, args: string, result?: StoredMessage): boolean {
  return name === 'present_file' && (result ? !!result.meta.presentFiles : !!presentedFilesOf(args))
}

/** Resposta do assistente desenhada como chamada (bolinhas, faixa e rodapé do trilho). */
function isRailCall(m: StoredMessage): boolean {
  if (m.message.role !== 'assistant' || isExtractionMessage(m.meta)) return false
  const k = m.meta.kind
  return k !== 'compaction' && k !== 'error' && k !== 'voice-call'
}

/** A sequência de blocos de uma resposta do assistente (a mesma ordem em que ela é desenhada). */
function assistantBlocks(m: StoredMessage, results: Map<string, StoredMessage>): BlockKind[] {
  if (m.message.role !== 'assistant') return []
  const out: BlockKind[] = []
  if (m.message.reasoning || (m.meta.reasoningMs ?? 0) > 0) out.push('reasoning')
  if (m.message.content || m.meta.voice?.unheard || m.meta.interrupted) out.push('text')
  if (nativeSearches(m.message.native).length) out.push('note')
  for (const tc of m.message.tool_calls ?? [])
    out.push(
      tc.function.name === 'end_call'
        ? 'note'
        : showsFileCards(tc.function.name, tc.function.arguments, results.get(tc.id))
          ? 'files'
          : 'tool'
    )
  if (m.meta.error) out.push('error')
  return out
}

/** Os blocos do rascunho (a mesma ordem do `DraftView`). */
function draftBlocks(d: StreamDraft): BlockKind[] {
  const thinking = !!d.reasoning || d.reasoningStartedAt != null
  const live = !d.content && !d.toolCalls.length && d.reasoningEndedAt == null
  const out: BlockKind[] = []
  if (thinking) out.push('reasoning')
  if (d.content || (!d.toolCalls.length && !(thinking && live))) out.push('text')
  for (const tc of d.toolCalls)
    out.push(
      tc.name === 'end_call'
        ? 'note'
        : tc.name === 'present_file' && presentedFilesOf(tc.arguments)
          ? 'files'
          : 'tool'
    )
  return out
}

/**
 * Um bloco da chamada: na coluna do texto, com a bolinha e a linha na coluna do trilho à esquerda
 * (vazada quando a chamada começa com a fala — texto ou arquivos).
 */
function RailItem({
  kind,
  line,
  live,
  children
}: {
  kind: BlockKind
  line: BlockLine
  /** Raciocínio ao vivo: bolinha pulsando na cor do tema. */
  live?: boolean
  children: ReactNode
}): React.JSX.Element {
  // a bolinha de uma tool vem do próprio card (`StepDot` do ToolCard: estado e detalhes da aprovação)
  return (
    <div
      className="ri"
      data-kind={kind}
      data-dot={line.dot || undefined}
      data-hollow={line.hollow || undefined}
      data-up={line.up || undefined}
      data-down={line.down || undefined}
      data-live={live || undefined}
    >
      {line.dot && kind !== 'tool' && (
        <span className={cn('rail-dot', line.hollow && 'rail-dot-hollow')} aria-hidden />
      )}
      {children}
    </div>
  )
}

/**
 * Informações e opções de uma chamada, no fim dela: `gap` = faixa entre ela e a próxima do trecho
 * (hover só nela; tracejada quando a linha passa); senão o rodapé do fim (hover na resposta inteira).
 * A hora fica sempre à vista.
 */
function CallFoot({
  msg,
  ctx,
  gap,
  dashed,
  canEdit,
  canRegen,
  onEdit
}: {
  msg: StoredMessage
  ctx: Ctx
  gap: boolean
  dashed: boolean
  canEdit: boolean
  canRegen: boolean
  onEdit: () => void
}): React.JSX.Element {
  return (
    <div
      data-testid={gap ? 'call-gap' : 'call-foot'}
      data-dashed={dashed || undefined}
      className={cn('ri', gap ? 'ri-gap group/msg' : 'ri-foot')}
    >
      <div className="flex min-h-6 items-center gap-3">
        {ctx.switcher(msg)}
        <UsageFooter
          msg={msg}
          judge={judgeTotals(msg, ctx.results)}
          listed={ctx.modelNames.get(msg.meta.model ?? '')}
        />
        <MessageActions
          msg={msg}
          canEdit={canEdit}
          onEdit={onEdit}
          onRegenerate={
            canRegen ? () => void useStore.getState().regenerate(ctx.sessionId, msg.id) : undefined
          }
        />
        <span className="ml-auto flex items-center gap-1.5">
          <VoiceBadge voice={msg.meta.voice} role="assistant" />
          <MsgTime ts={msg.createdAt} />
        </span>
      </div>
    </div>
  )
}

function AssistantMessage({ msg, ctx }: { msg: StoredMessage; ctx: Ctx }): React.JSX.Element {
  // resposta que substituiu o rascunho do stream: entra sem animação (só ganha o rodapé)
  const enter = useEnter(msg.id)
  const run = useStore((s) => s.run)
  const [editing, setEditing] = useState(false)
  if (msg.message.role !== 'assistant') return <></>
  const m = msg.message
  // marcador da parada antes do texto (§4.3.8): só a marca e o raciocínio, nunca o `content`
  const marker = isEmptyInterrupted(msg)
  const content = marker ? '' : (m.content ?? '')
  const canEdit = !ctx.readOnly && !ctx.busy
  // última resposta de um turno: regenerar cria uma nova versão (a atual continua salva)
  const canRegen = canEdit && ctx.depth === 0 && ctx.regenTargets.has(msg.id)
  const items: { key: string; kind: BlockKind; el: ReactNode }[] = []
  if (!!m.reasoning || (msg.meta.reasoningMs ?? 0) > 0)
    items.push({
      key: 'reasoning',
      kind: 'reasoning',
      el: (
        <Reasoning
          rail
          text={m.reasoning ?? ''}
          id={msg.id}
          durationMs={msg.meta.reasoningMs}
          tokens={msg.meta.usage?.reasoningTokens}
        />
      )
    })
  const after = msg.meta.voice?.unheard ? (
    // barge-in no meio: o resto que você não ouviu fica legível, esmaecido, depois do marcador
    <div data-testid="voice-unheard" className="assistant-bubble mt-1 italic">
      <Chip icon={<X className="size-3" />} className="mr-1.5 align-middle not-italic">
        interrompido
      </Chip>
      <Markdown text={msg.meta.voice.unheard} voice={VOICE_UNHEARD} />
    </div>
  ) : (
    msg.meta.interrupted && (
      // o aviso que o modelo recebe (@shared/interrupted) fica à vista na dica — nada escondido
      <div className="mt-1.5 flex items-center pl-1 text-[12px] text-subtle">
        <Tip
          label={`O modelo recebe "${INTERRUPT_NOTICE}" no começo da mensagem seguinte a esta resposta.`}
        >
          <span data-testid="interrupted-mark" className="flex cursor-default items-center gap-1">
            <X className="size-3" /> Interrompida pelo usuário
          </span>
        </Tip>
      </div>
    )
  )
  if (editing || content || after)
    items.push({
      key: 'text',
      kind: 'text',
      el: (
        <div className="py-1.5">
          {editing ? (
            <InlineEditor
              initial={content}
              onCancel={() => setEditing(false)}
              onSave={(t) => {
                setEditing(false)
                void run(
                  () => api.messages.update(msg.id, withText(msg.message, t)),
                  'Erro ao editar'
                )
              }}
            />
          ) : (
            content &&
            (msg.meta.voice?.source === 'call' ? (
              // resposta falada na chamada: itálico (o texto é o que foi dito); enquanto é falada, o
              // que ainda não tocou fica esmaecido (leitura ao vivo)
              <div data-voice="call" className="assistant-bubble italic">
                <VoiceMarkdown text={content} />
              </div>
            ) : (
              <div className="assistant-bubble">
                <Markdown text={content} />
              </div>
            ))
          )}
          {after}
        </div>
      )
    })
  if (nativeSearches(m.native).length)
    items.push({ key: 'search', kind: 'note', el: <ToolSearchChips native={m.native} /> })
  for (const tc of m.tool_calls ?? []) {
    const result = ctx.results.get(tc.id)
    // end_call (chamada de voz): linha compacta de sistema, sem card de tool
    if (tc.function.name === 'end_call') {
      items.push({ key: tc.id, kind: 'note', el: <EndCallLine call={tc} result={result} /> })
      continue
    }
    // present_file: só os cards dos arquivos, fora do trilho (erro/cancelado → card normal)
    if (showsFileCards(tc.function.name, tc.function.arguments, result)) {
      items.push({
        key: tc.id,
        kind: 'files',
        el: (
          <PresentFileCards
            chatId={ctx.chatId}
            args={tc.function.arguments}
            result={result}
            pending={!result}
          />
        )
      })
      continue
    }
    const sub = ctx.childByToolCall.get(tc.id)
    const approval = ctx.approvals.find((a) => a.toolCallId === tc.id)
    const key = anchorId(ctx.sessionId, tc.id)
    const call = { id: tc.id, name: tc.function.name, arguments: tc.function.arguments }
    items.push({
      key: tc.id,
      kind: 'tool',
      el: (
        <ToolCard
          call={call}
          result={result}
          run={ctx.runs[tc.id]}
          approval={approval}
          subApprovals={sub ? ctx.hostedBy.get(key) : undefined}
          anchor={approval || sub ? key : undefined}
          sessionBusy={ctx.busy}
          subSession={sub}
          chatId={ctx.chatId}
        />
      )
    })
  }
  if (msg.meta.error)
    items.push({ key: 'error', kind: 'error', el: <ErrorRow text={msg.meta.error} /> })

  const rail = ctx.rail.get(msg.id) ?? SOLO_RAIL
  const { lines, dashed } = callLines(
    items.map((it) => it.kind),
    rail
  )
  const gap = rail.after === 'gap'
  return (
    <div
      // faixa entre chamadas: o hover das informações é só nela; no fim do trecho, a resposta inteira.
      // 1º bloco com bolinha e sem linha chegando: 6 px em cima
      className={cn(!gap && 'group/msg', lines[0]?.dot && !lines[0].up && 'pt-1.5', enter)}
      onContextMenu={(e) =>
        !editing &&
        contributeCtx(e, {
          copy: { copyMessage: () => markdownToPlainText(content), copyMarkdown: content },
          run: {
            ...(canEdit && !marker ? { editMessage: () => setEditing(true) } : {}),
            ...(canRegen
              ? { regenerate: () => void useStore.getState().regenerate(ctx.sessionId, msg.id) }
              : {})
          }
        })
      }
    >
      {items.map((it, i) => (
        <RailItem key={it.key} kind={it.kind} line={lines[i]}>
          {it.el}
        </RailItem>
      ))}
      {!editing && (
        <CallFoot
          msg={msg}
          ctx={ctx}
          gap={gap}
          dashed={dashed}
          canEdit={canEdit}
          canRegen={canRegen}
          onEdit={() => setEditing(true)}
        />
      )}
    </div>
  )
}

function OrphanTool({ msg, canEdit }: { msg: StoredMessage; canEdit: boolean }): React.JSX.Element {
  const text = msg.message.role === 'tool' ? messageText(msg.message.content) : ''
  return (
    <div
      className="group/msg py-1.5"
      onContextMenu={(e) => contributeCtx(e, { copy: { copyMessage: text } })}
    >
      <div className="chat-step">
        <div className="step-head hover:bg-transparent">
          <Wrench className="step-icon" />
          <span className="step-name">Resultado de tool</span>
          <MessageInfo msg={msg} />
        </div>
        <div className="step-body">
          <pre className="step-block">{text}</pre>
        </div>
      </div>
      <div className="mt-1 flex min-h-6 items-center">
        <MessageActions msg={msg} canEdit={canEdit} onEdit={() => {}} />
        <MsgTime ts={msg.createdAt} className="ml-auto" />
      </div>
    </div>
  )
}

const DraftView = memo(function DraftView({
  draft,
  ctx
}: {
  draft: StreamDraft
  ctx: Ctx
}): React.JSX.Element {
  const clock = useStore((s) => s.reasoningClocks[ctx.sessionId])
  const inCall = useStore((s) => s.voiceCall.active && s.voiceCall.sessionId === ctx.sessionId)
  // raciocínio: o texto dele ou, sem texto (bloco omitido da Messages API), as marcas do stream
  const thinking = !!draft.reasoning || draft.reasoningStartedAt != null
  const live = !draft.content && !draft.toolCalls.length && draft.reasoningEndedAt == null
  const hasTools = draft.toolCalls.length > 0
  // mesma ordem e mesmo trilho da resposta gravada (raciocínio · texto · tools)
  const items: { key: string; kind: BlockKind; el: ReactNode; live?: boolean }[] = []
  if (thinking)
    items.push({
      key: 'reasoning',
      kind: 'reasoning',
      live,
      el: (
        <Reasoning
          rail
          text={draft.reasoning}
          live={live}
          startedAt={clock?.start}
          durationMs={clock?.end != null ? clock.end - clock.start : undefined}
        />
      )
    })
  if (draft.content || (!hasTools && !(thinking && live)))
    items.push({
      key: 'text',
      kind: 'text',
      el: (
        <div className="py-1.5">
          {inCall ? (
            // resposta da chamada ainda chegando: itálico + leitura ao vivo
            <div data-voice="call" className="assistant-bubble italic">
              <VoiceMarkdown text={draft.content} />
            </div>
          ) : (
            <div className="assistant-bubble">
              <Markdown text={draft.content} streaming={!hasTools} />
            </div>
          )}
        </div>
      )
    })
  draft.toolCalls.forEach((tc, i) => {
    const key = `tool-${tc.id || i}`
    if (tc.name === 'end_call')
      items.push({
        key,
        kind: 'note',
        el: <EndCallLine call={{ function: { name: tc.name, arguments: tc.arguments } }} />
      })
    else if (tc.name === 'present_file' && presentedFilesOf(tc.arguments))
      items.push({
        key,
        kind: 'files',
        el: <PresentFileCards chatId={ctx.chatId} args={tc.arguments} pending />
      })
    else
      items.push({
        key,
        kind: 'tool',
        el: (
          <ToolCard
            call={tc}
            streaming
            run={tc.id ? ctx.runs[tc.id] : undefined}
            sessionBusy
            chatId={ctx.chatId}
          />
        )
      })
  })
  // liga com as chamadas gravadas logo acima (o plano do trilho conta o rascunho como a última)
  const { lines } = callLines(
    items.map((it) => it.kind),
    ctx.rail.get(DRAFT_RAIL_ID) ?? SOLO_RAIL
  )
  return (
    <div data-draft className={lines[0]?.dot && !lines[0].up ? 'pt-1.5' : undefined}>
      {items.map((it, i) => (
        <RailItem key={it.key} kind={it.kind} line={lines[i]} live={it.live}>
          {it.el}
        </RailItem>
      ))}
    </div>
  )
})

/**
 * Classe de entrada da mensagem: só a que chegou ao vivo (não a que substituiu o rascunho do stream),
 * e só na 1ª montagem — abrir a conversa ou remontar ao rolar (janela de mensagens) não anima.
 */
function useEnter(id: string): string {
  const [cls] = useState(() => (takeFresh(id) ? 'animate-slide-up' : ''))
  return cls
}

/**
 * "Pensando" (3 pontos): o espaço fica SEMPRE reservado no fim da lista e os pontos só aparecem e
 * somem por opacidade — o texto não pula quando o estado troca rápido (stream → tool → stream).
 * Aparecem com um pequeno atraso, para não piscar nas trocas instantâneas.
 */
function Thinking({ visible }: { visible: boolean }): React.JSX.Element {
  return (
    <div
      aria-hidden={!visible}
      data-testid="thinking-dots"
      data-visible={visible || undefined}
      className={cn(
        'flex items-center gap-1 py-3 pl-0.5 transition-opacity',
        visible ? 'opacity-100 delay-150 duration-200' : 'opacity-0 duration-100'
      )}
    >
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="size-1.5 animate-pulse-soft rounded-full bg-subtle"
          style={{ animationDelay: `${i * 160}ms` }}
        />
      ))}
    </div>
  )
}

// ---------- Lista ----------

/** Margem do topo quando o acompanhamento para num bloco de texto / na mensagem enviada. */
const HOLD_MARGIN = 20

/** Índice da última mensagem que você digitou no caminho (-1 = nenhuma). */
function lastTypedIndex(rows: StoredMessage[]): number {
  for (let i = rows.length - 1; i >= 0; i--) if (isTypedUserMessage(rows[i])) return i
  return -1
}

/**
 * Posição de `node` no conteúdo do `scroller` (soma de offsetTop; não depende da rolagem nem de
 * transforms — as mensagens recém-montadas entram com animação de deslize, que distorceria o
 * getBoundingClientRect). Se a cadeia sair do scroller, a origem é outra, mas a mesma nas duas
 * medidas (antes/depois da troca), que é o que importa.
 */
function offsetIn(node: HTMLElement, scroller: HTMLElement): number {
  let y = 0
  let cur: HTMLElement | null = node
  while (cur && cur !== scroller) {
    y += cur.offsetTop
    cur = cur.offsetParent as HTMLElement | null
  }
  return y
}

export function MessageList({
  chatId,
  session,
  readOnly,
  empty
}: {
  chatId: string
  session: Session
  readOnly: boolean
  empty?: ReactNode
}): React.JSX.Element {
  const sessionId = session.id
  // todas as versões (árvore); o que aparece é o caminho ativo
  const allMessages = useStore(selectMessages(sessionId))
  const loaded = useStore((s) => sessionId in s.messages)
  const selectBranch = useStore((s) => s.selectBranch)
  const host = useHostInfo(chatId)
  // Views só de leitura (host offline; subsessão): trocar de versão vale só nesta tela.
  const localSwitch = readOnly || host?.mode === 'host-offline'
  const [localSel, setLocalSel] = useState<{
    sid: string
    base: BranchSel | undefined
    sel: BranchSel
  } | null>(null)
  // a seleção local cai quando a sincronizada muda (ou ao trocar de sessão / sair do modo leitura)
  const override =
    localSwitch &&
    localSel &&
    localSel.sid === sessionId &&
    selEquals(localSel.base, session.branchSel)
      ? localSel.sel
      : null
  const { tree, path: messages, siblings } = useBranchView(session, allMessages, override)
  const draft = useStore((s) => s.drafts[sessionId] ?? null)
  const runs = useStore(selectRuns(sessionId))
  const allApprovals = useStore((s) => s.approvals)
  const sessions = useStore((s) => s.sessions)
  // nomes da lista em cache do provedor da sessão: o modelo de cada chamada (meta.modelName antes, 1.21.0)
  const providerId = useStore((s) => {
    const chat = s.chats.find((c) => c.id === chatId)
    return chat ? sessionProviderId(chat.config, session) : ''
  })
  const modelList = useStore((s) => (providerId ? s.models[providerId]?.list : undefined))
  const modelNames = useMemo(() => {
    const m = new Map<string, string>()
    for (const x of modelList ?? []) if (x.name) m.set(x.id, x.name)
    return m
  }, [modelList])
  const error = useStore((s) => s.errors[sessionId])
  /** Erro transitório que já estava lá ao abrir a conversa: não desliza de novo (ver ErrorRow). */
  const [errorAtMount] = useState(error)
  const dismissError = useStore((s) => s.dismissError)
  const compaction = useStore((s) => s.compactions[sessionId])
  const [showOld, setShowOld] = useState(true)
  const busy = isBusy(session.status)
  const boundary = useMemo(() => latestBoundaryIndex(messages), [messages])

  // ---- troca de versão (‹ i/n ›) ----
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  /**
   * Posição do ‹ i/n › na tela antes da troca: depois dela ele fica no mesmo lugar (e com o foco,
   * se tinha — o controle é remontado na outra versão).
   */
  const switchAnchor = useRef<{ group: string; top: number; focus: boolean } | null>(null)
  /**
   * Espaço extra no fim para o ‹ i/n › ficar no lugar quando a versão nova é mais curta; só cobre o
   * que falta e encolhe conforme a rolagem/o conteúdo voltam a cobrir a tela (trimSpacer).
   */
  const spacer = useRef<HTMLDivElement>(null)
  /**
   * Espaço reservado para a resposta ao que você mandou: preso à MENSAGEM (até uma tela abaixo do
   * topo dela), não à sua posição — encolhe só conforme a resposta o ocupa. Rolar para cima não o
   * apara, e o conteúdo encolhendo (raciocínio recolhendo) não faz o navegador puxar a tela.
   */
  const sendReserve = useRef<{ id: string; delta: number } | null>(null)
  const trimSpacer = useCallback((): void => {
    const el = scroller.current
    const r = sendReserve.current
    const row = r && el ? el.querySelector<HTMLElement>(`[data-row="${CSS.escape(r.id)}"]`) : null
    if (r && el && row && spacer.current) {
      const sp = spacer.current
      const contentEnd = el.scrollHeight - sp.offsetHeight
      const want = Math.max(
        0,
        Math.ceil(offsetIn(row, el) + r.delta + el.clientHeight - contentEnd)
      )
      if (want !== sp.offsetHeight) sp.style.height = want ? `${want}px` : ''
      return
    }
    const sp = spacer.current
    if (!el || !sp) return
    const h = sp.offsetHeight
    if (!h) return
    const need = Math.max(0, Math.ceil(el.scrollTop + el.clientHeight - (el.scrollHeight - h)))
    if (need < h) sp.style.height = need ? `${need}px` : ''
  }, [])
  const onSelectBranch = useCallback(
    (id: string): void => {
      sendReserve.current = null
      const group = branchGroup(tree, id)
      const el = scroller.current?.querySelector<HTMLElement>(
        `[data-branch-group="${CSS.escape(group)}"]`
      )
      const sc = scroller.current
      switchAnchor.current =
        el && sc
          ? {
              group,
              top: offsetIn(el, sc) - sc.scrollTop,
              focus: el.contains(document.activeElement)
            }
          : null
      pinned.current = false
      if (localSwitch)
        setLocalSel({
          sid: sessionId,
          base: session.branchSel,
          sel: selectionToReach(tree, override ?? session.branchSel, id)
        })
      else void selectBranch(sessionId, id)
    },
    [tree, localSwitch, sessionId, session.branchSel, override, selectBranch]
  )
  useLayoutEffect(() => {
    const a = switchAnchor.current
    const el = scroller.current
    if (!a || !el) return
    switchAnchor.current = null
    const sw = el.querySelector<HTMLElement>(`[data-branch-group="${CSS.escape(a.group)}"]`)
    if (!sw) return
    const target = offsetIn(sw, el) - a.top
    el.scrollTop = target
    // versão mais curta: o navegador limita a rolagem → completa com o espaço extra (scrollHeight
    // nunca é menor que a altura visível, por isso pode precisar de mais de uma passada)
    const sp = spacer.current
    for (let i = 0; sp && i < 3 && target - el.scrollTop > 0.5; i++) {
      sp.style.height = `${sp.offsetHeight + Math.ceil(target - el.scrollTop)}px`
      el.scrollTop = target
    }
    if (a.focus) sw.focus({ preventScroll: true })
  }, [messages])
  // outra sessão: sem espaço extra
  useLayoutEffect(() => {
    sendReserve.current = null
    if (spacer.current) spacer.current.style.height = ''
  }, [sessionId])

  const baseCtx = useMemo<Omit<Ctx, 'rail'>>(() => {
    const results = new Map<string, StoredMessage>()
    for (const m of messages) if (m.message.role === 'tool') results.set(m.message.tool_call_id, m)
    const childByToolCall = new Map<string, Session>()
    for (const s of Object.values(sessions))
      if (s.parentSessionId === sessionId && s.parentToolCallId)
        childByToolCall.set(s.parentToolCallId, s)
    const hostedBy = new Map<string, ApprovalRequest[]>()
    for (const a of [...allApprovals].sort((x, y) => x.createdAt - y.createdAt)) {
      if (a.sessionId === sessionId || a.chatId !== chatId) continue
      const key = anchorFor(a.sessionId, a.toolCallId, sessionId, sessions)
      if (key) hostedBy.set(key, [...(hostedBy.get(key) ?? []), a])
    }
    // subagentes em segundo plano ainda rodando (origem → impede trocar a versão acima deles)
    const busyCalls = Object.values(sessions)
      .filter((s) => s.parentSessionId === sessionId && s.parentToolCallId && isBusy(s.status))
      .map((s) => s.parentToolCallId as string)
    const parentOf = (id: string): string | null => tree.parentOf.get(id) ?? null
    const pathIndex = new Map(messages.map((m, i) => [m.id, i]))
    const switchBlocked = (m: StoredMessage): string | null => {
      if (localSwitch) return null
      if (busy) return 'Disponível quando o agente terminar'
      if (subagentsBelow(tree, parentOf(m.id), busyCalls) > 0)
        return 'Disponível quando os subagentes desta versão terminarem'
      return null
    }
    const switcher = (m: StoredMessage, reveal = true): ReactNode => {
      const info = siblings.get(m.id)
      if (!info) return null
      return (
        <BranchSwitcher
          info={info}
          group={branchGroup(tree, m.id)}
          onSelect={onSelectBranch}
          disabledReason={switchBlocked(m)}
          local={localSwitch}
          className={
            reveal
              ? 'opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100'
              : undefined
          }
        />
      )
    }
    const editHints = (m: StoredMessage): ReactNode[] => {
      const out: ReactNode[] = []
      const i = pathIndex.get(m.id) ?? -1
      if (boundary > 0 && i >= 0 && i < boundary)
        out.push(
          'Antes do resumo da conversa: a nova versão não usa o resumo e reenvia o histórico original (pode passar do limite de contexto).'
        )
      const n = subagentsBelow(tree, parentOf(m.id), busyCalls)
      if (n > 0)
        out.push(
          <span className="text-warning">
            {n} subagente{n > 1 ? 's' : ''} desta versão {n > 1 ? 'serão parados' : 'será parado'}.
          </span>
        )
      out.push('Mudanças em arquivos feitas pelo agente não são desfeitas.')
      return out
    }
    return {
      chatId,
      sessionId,
      busy,
      readOnly,
      results,
      runs,
      approvals: allApprovals.filter((a) => a.sessionId === sessionId),
      allApprovals,
      childByToolCall,
      hostedBy,
      depth: session.depth,
      regenTargets: regenerateTargets(messages),
      trailingErrorId: trailingErrorId(messages),
      switcher,
      editHints,
      modelNames
    }
  }, [
    messages,
    sessions,
    sessionId,
    chatId,
    busy,
    readOnly,
    runs,
    allApprovals,
    tree,
    siblings,
    boundary,
    localSwitch,
    session.depth,
    onSelectBranch,
    modelNames
  ])

  // Trilho do agente (lib/rail): o plano olha a conversa inteira (não só a janela montada) — cada linha
  // que aparece é uma chamada ou quebra o trecho; o rascunho entra como a última chamada.
  const draftSig = draft ? draftBlocks(draft).join(' ') : null
  const results = baseCtx.results
  // troca de modelo/provedor (@shared/models, 1.21.0): o separador "Agora: …" antes dessas respostas
  // — sobre o caminho inteiro (a 1ª ativa compara com a última compactada)
  const switches = useMemo(() => modelSwitchIds(messages), [messages])
  const railPlan = useMemo(() => {
    const known = new Set<string>()
    for (const m of messages)
      if (m.message.role === 'assistant')
        for (const tc of m.message.tool_calls ?? []) known.add(tc.id)
    const entries: RailEntry[] = []
    const shown = showOld || boundary <= 0 ? messages : messages.slice(boundary)
    shown.forEach((m, i) => {
      // o divisor da compactação fica entre as compactadas e as ativas
      if (showOld && boundary > 0 && i === boundary)
        entries.push({ id: '', blocks: null, tools: false })
      // o separador da troca de modelo também fecha o trecho (a linha não passa por cima dele)
      if (switches.has(m.id)) entries.push({ id: '', blocks: null, tools: false })
      // resultado de tool conhecida: aparece dentro do card, não é linha própria
      if (m.message.role === 'tool' && known.has(m.message.tool_call_id)) return
      if (!isRailCall(m)) {
        entries.push({ id: m.id, blocks: null, tools: false })
        return
      }
      entries.push({
        id: m.id,
        blocks: assistantBlocks(m, results),
        tools: m.message.role === 'assistant' && !!m.message.tool_calls?.length
      })
    })
    if (draftSig != null)
      entries.push({
        id: DRAFT_RAIL_ID,
        blocks: draftSig ? (draftSig.split(' ') as BlockKind[]) : [],
        tools: draftSig.split(' ').some((k) => k === 'tool' || k === 'files' || k === 'note'),
        draft: true
      })
    return planRail(entries, busy && draftSig == null)
  }, [messages, showOld, boundary, results, draftSig, busy, switches])
  const ctx = useMemo<Ctx>(() => ({ ...baseCtx, rail: railPlan }), [baseCtx, railPlan])

  // Tool calls conhecidas (para não duplicar resultados/aprovações).
  const knownCalls = useMemo(() => {
    const set = new Set<string>()
    for (const m of messages)
      if (m.message.role === 'assistant')
        for (const tc of m.message.tool_calls ?? []) set.add(tc.id)
    return set
  }, [messages])

  // ---- janela de mensagens (lib/messageWindow): só parte do caminho fica montada ----
  const oldMsgs = boundary > 0 ? messages.slice(0, boundary) : []
  const activeMsgs = boundary > 0 ? messages.slice(boundary) : messages
  // compactadas ocultas não entram na lista de linhas
  const hidden = showOld ? 0 : oldMsgs.length
  const rows = hidden ? activeMsgs : messages
  const [winState, setWinState] = useState<{ sid: string; w: MsgWindow } | null>(null)
  // ---- você mandou uma mensagem: ela vai para o topo da tela com espaço para a resposta ----
  // (a mensagem digitada mais recente do caminho mudou para uma que CHEGOU agora — trocar de versão
  // ou abrir a conversa não conta)
  const lastTypedIdx = lastTypedIndex(rows)
  const lastTyped = lastTypedIdx >= 0 ? rows[lastTypedIdx] : undefined
  const [seenTyped, setSeenTyped] = useState<{ sid: string; id: string | null } | null>(null)
  const [sendJump, setSendJump] = useState<{ sid: string; id: string } | null>(null)
  if (loaded && seenTyped?.sid !== sessionId)
    setSeenTyped({ sid: sessionId, id: lastTyped?.id ?? null })
  const justSent =
    loaded &&
    seenTyped?.sid === sessionId &&
    !!lastTyped &&
    lastTyped.id !== seenTyped.id &&
    lastTypedIdx >= rows.length - 3 &&
    arrivedLive(lastTyped.id)
  // ajuste de estado no render: registra o envio e, com a janela lá atrás, volta à última página
  if (justSent) {
    setSeenTyped({ sid: sessionId, id: lastTyped.id })
    setSendJump({ sid: sessionId, id: lastTyped.id })
    if (winState?.sid === sessionId && winState.w.end !== null)
      setWinState({ sid: sessionId, w: initialWindow(rows.length, hidden) })
  }
  const win =
    winState?.sid === sessionId && !(justSent && winState.w.end !== null)
      ? winState.w
      : initialWindow(rows.length, hidden)
  const view = resolveWindow(win, rows.length, hidden)
  const setWin = (w: MsgWindow): void => setWinState({ sid: sessionId, w })
  /** Mensagem do topo da tela antes de trocar a janela: depois da troca ela fica no mesmo lugar. */
  const winAnchor = useRef<{ id: string; top: number } | null>(null)

  // ---- auto-scroll ----
  // Preso ao fim (`pinned`), o conteúdo crescendo leva a tela junto — pela regra do ÚLTIMO BLOCO da
  // resposta: tool, cartão, pontos → segue o fim; TEXTO (escrevendo ou já pronto) → segue só até o
  // começo dele chegar ao topo e para ali. Se o texto é a 1ª coisa da resposta ao que você acabou de
  // mandar, a referência é a sua mensagem (a tela não se mexe: a resposta ocupa o espaço reservado).
  // Texto depois de uma tool é um bloco novo. Nunca rola para cima sozinha.
  const inner = useRef<HTMLDivElement>(null)
  const [atBottom, setAtBottom] = useState(true)
  const lastTop = useRef(0)
  /**
   * Envio feito nesta tela: a mensagem e o deslocamento do topo dela onde a tela ficou. Vale até a
   * 1ª rolagem SUA (qualquer direção): daí em diante a tela é sua.
   */
  const sendAnchor = useRef<{ id: string; delta: number } | null>(null)
  /** Animação da tela subindo até a mensagem enviada (o acompanhamento espera ela acabar). */
  const sendAnim = useRef<number | null>(null)
  const stopSendAnim = useCallback((): void => {
    if (sendAnim.current !== null) cancelAnimationFrame(sendAnim.current)
    sendAnim.current = null
  }, [])
  /** O que o acompanhamento precisa do render atual (o ResizeObserver lê). */
  const live = useRef<{ rows: StoredMessage[]; draft: StreamDraft | null; attached: boolean }>({
    rows: [],
    draft: null,
    attached: true
  })
  useLayoutEffect(() => {
    live.current = { rows, draft, attached: view.attached }
  })
  /** No fim de verdade do conteúdo (sem o espaço reservado para a resposta). */
  const atRealBottom = useCallback((el: HTMLElement): boolean => {
    const sp = spacer.current?.offsetHeight ?? 0
    return el.scrollHeight - sp - el.scrollTop - el.clientHeight < 60
  }, [])
  const syncBottom = useCallback((): void => {
    const el = scroller.current
    if (!el) return
    const bottom = atRealBottom(el) && live.current.attached
    setAtBottom((b) => (b === bottom ? b : bottom))
  }, [atRealBottom])
  /**
   * Até onde o acompanhamento pode descer com o último bloco sendo texto (null = sem limite).
   * `send` = a referência é a mensagem que você mandou (a tela fica exatamente ali).
   */
  const holdTop = useCallback((el: HTMLElement): { top: number; send: boolean } | null => {
    const { rows: list, draft: d } = live.current
    const ti = lastTypedIndex(list)
    const after = ti >= 0 ? list.slice(ti + 1) : list
    const toolsBefore = after.some(
      (m) => m.message.role === 'assistant' && !!m.message.tool_calls?.length
    )
    const sent = sendAnchor.current
    const fromSend = !!sent && ti >= 0 && list[ti].id === sent.id && !toolsBefore
    const rowTop = (id: string): number | null => {
      const n = el.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)
      return n ? offsetIn(n, el) : null
    }
    let node: HTMLElement | null
    if (d) {
      if (d.toolCalls.length) return null
      if (fromSend) {
        const t = rowTop(sent.id)
        return t === null ? null : { top: t + sent.delta, send: true }
      }
      node = el.querySelector<HTMLElement>('[data-draft]')
    } else {
      // acabou de mandar e nada respondido ainda (pontos): a mensagem segura a posição
      if (fromSend && !after.some((m) => m.message.role === 'assistant')) {
        const t = rowTop(sent.id)
        return t === null ? null : { top: t + sent.delta, send: true }
      }
      const last = list[list.length - 1]
      if (
        !last ||
        last.message.role !== 'assistant' ||
        last.message.tool_calls?.length ||
        last.meta.kind
      )
        return null
      if (fromSend) {
        const t = rowTop(sent.id)
        return t === null ? null : { top: t + sent.delta, send: true }
      }
      node = el.querySelector<HTMLElement>(`[data-row="${CSS.escape(last.id)}"]`)
    }
    return node ? { top: offsetIn(node, el) - HOLD_MARGIN, send: false } : null
  }, [])
  const follow = useCallback((): void => {
    const el = scroller.current
    // a animação do envio está levando a tela (ela recalcula o alvo a cada quadro)
    if (!el || !pinned.current || sendAnim.current !== null) return
    const sp = spacer.current
    const hold = holdTop(el)
    if (hold?.send) {
      // a mensagem enviada fica onde foi posta: se o fim encolheu (o composer diminuiu depois do
      // Enter), o espaço reservado cresce de volta — antes da pintura, sem tremer. Só desce.
      const maxTop = el.scrollHeight - el.clientHeight
      if (sp && hold.top > maxTop + 0.5)
        sp.style.height = `${sp.offsetHeight + Math.ceil(hold.top - maxTop)}px`
      if (hold.top > el.scrollTop + 0.5) {
        el.scrollTop = hold.top
        lastTop.current = el.scrollTop
      }
      return
    }
    // o fim do conteúdo de verdade (sem o espaço reservado para a resposta)
    let target = el.scrollHeight - (sp?.offsetHeight ?? 0) - el.clientHeight
    if (hold !== null) target = Math.min(target, hold.top)
    if (target > el.scrollTop + 0.5) {
      el.scrollTop = target
      lastTop.current = el.scrollTop
    }
  }, [holdTop])

  useLayoutEffect(() => {
    pinned.current = true
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [sessionId, loaded])

  useEffect(() => {
    const el = scroller.current
    const content = inner.current
    if (!el || !content) return
    const ro = new ResizeObserver(() => {
      trimSpacer()
      follow()
      syncBottom()
    })
    // border-box: o padding do fim acompanha o composer flutuante (cresce com fila, anexos, texto)
    ro.observe(content, { box: 'border-box' })
    ro.observe(el)
    return () => ro.disconnect()
  }, [trimSpacer, follow, syncBottom])

  useAnchorRoot(scroller)

  // ---- data fixa no topo ao rolar (estilo WhatsApp) ----
  // Só aparece com rolagem do USUÁRIO (roda/toque/teclado/arrastar a barra) — o auto-scroll do
  // "preso ao fim" não a mostra. Rótulo = dia do último separador que já passou do topo; nenhum
  // passou (início da conversa, separador visível) → não aparece; o separador seguinte chegando
  // ao topo esconde a pílula (o próprio separador ocupa o lugar). Some 1,5 s após parar. Conversa
  // de um dia só (um separador) → nunca aparece.
  const [stickyState, setSticky] = useState<{ label: string; show: boolean; sid?: string }>({
    label: '',
    show: false
  })
  // ao trocar de sessão a pílula da anterior não vale (o rótulo é por sessão)
  const sticky =
    stickyState.sid === sessionId ? stickyState : { label: '', show: false, sid: sessionId }
  const userScrollAt = useRef(0)
  const dragging = useRef(false)
  const touching = useRef(false)
  /** Último gesto seu com direção (roda/teclas) — prende de novo só descendo até o fim. */
  const lastGesture = useRef<{ dir: 'up' | 'down'; at: number } | null>(null)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const mark = (): void => {
      userScrollAt.current = Date.now()
    }
    /**
     * Gesto SEU com direção (roda, teclas): a âncora do envio acaba (a tela é sua) e, para cima,
     * o acompanhamento solta na hora — antes da rolagem acontecer.
     */
    const gesture = (dir: 'up' | 'down' | null): void => {
      mark()
      if (!dir) return
      lastGesture.current = { dir, at: Date.now() }
      sendAnchor.current = null
      stopSendAnim()
      if (dir === 'up') pinned.current = false
    }
    const wheel = (e: WheelEvent): void =>
      gesture(e.deltaY < 0 ? 'up' : e.deltaY > 0 ? 'down' : null)
    const key = (e: KeyboardEvent): void =>
      gesture(
        ['PageUp', 'ArrowUp', 'Home'].includes(e.key)
          ? 'up'
          : ['PageDown', 'ArrowDown', 'End', ' '].includes(e.key)
            ? 'down'
            : null
      )
    const touchStart = (): void => {
      touching.current = true
      mark()
    }
    const touchEnd = (): void => {
      touching.current = false
    }
    const down = (): void => {
      dragging.current = true
      mark()
    }
    const up = (): void => {
      dragging.current = false
    }
    el.addEventListener('wheel', wheel, { passive: true })
    el.addEventListener('touchstart', touchStart, { passive: true })
    el.addEventListener('touchmove', mark, { passive: true })
    window.addEventListener('touchend', touchEnd)
    el.addEventListener('keydown', key)
    el.addEventListener('pointerdown', down)
    window.addEventListener('pointerup', up)
    return () => {
      el.removeEventListener('wheel', wheel)
      el.removeEventListener('touchstart', touchStart)
      el.removeEventListener('touchmove', mark)
      window.removeEventListener('touchend', touchEnd)
      el.removeEventListener('keydown', key)
      el.removeEventListener('pointerdown', down)
      window.removeEventListener('pointerup', up)
      if (hideTimer.current) clearTimeout(hideTimer.current)
    }
  }, [stopSendAnim])
  /** Houve um gesto seu PARA BAIXO há pouco (roda/teclas) — a rolagem que chegou ao fim é sua. */
  const recentDown = useCallback(
    (): boolean => lastGesture.current?.dir === 'down' && Date.now() - lastGesture.current.at < 500,
    []
  )
  const STICKY_BAND = 40
  const updateSticky = useCallback((): void => {
    const el = scroller.current
    if (!el) return
    const user = dragging.current || Date.now() - userScrollAt.current < 800
    if (!user) return
    const top = el.getBoundingClientRect().top
    let label = ''
    let nextNear = false
    const seps = el.querySelectorAll<HTMLElement>('[data-day-sep]')
    // conversa de um dia só: o separador do topo já diz o dia — sem pílula fixa
    if (seps.length < 2) return
    for (const sep of seps) {
      const r = sep.getBoundingClientRect()
      if (r.top <= top + 4) label = sep.dataset.dayLabel ?? ''
      else {
        nextNear = r.top < top + STICKY_BAND
        break
      }
    }
    const show = !!label && !nextNear
    setSticky((s) => {
      const prev = s.sid === sessionId ? s.label : ''
      const next = label || prev
      return s.sid === sessionId && s.label === next && s.show === show
        ? s
        : { label: next, show, sid: sessionId }
    })
    if (hideTimer.current) clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => setSticky((s) => ({ ...s, show: false })), 1500)
  }, [sessionId])

  /** Mensagem montada mais acima que ainda aparece (âncora da troca de janela). */
  const captureAnchor = (): void => {
    const el = scroller.current
    if (!el) return
    for (const r of el.querySelectorAll<HTMLElement>('[data-row]')) {
      const y = offsetIn(r, el)
      if (y + r.offsetHeight > el.scrollTop) {
        winAnchor.current = { id: r.dataset.row ?? '', top: y - el.scrollTop }
        return
      }
    }
  }
  /** Perto do topo/fim do que está montado: monta mais (e desmonta do outro lado). */
  const WINDOW_EDGE_PX = 900
  const extendWindow = (): void => {
    const el = scroller.current
    if (!el || winAnchor.current) return
    const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (el.scrollTop < WINDOW_EDGE_PX && view.start > 0) {
      captureAnchor()
      setWin(olderWindow(win, rows.length, hidden))
    } else if (!view.attached && fromBottom < WINDOW_EDGE_PX) {
      captureAnchor()
      setWin(newerWindow(win, rows.length, hidden))
    } else if (view.attached && pinned.current && !busy && fromBottom < 60) {
      // lá embaixo: volta a ter só a última página montada
      const t = trimToEnd(win, rows.length, hidden)
      if (t !== win) setWin(t)
    }
  }
  const onScroll = (): void => {
    const el = scroller.current
    if (!el) return
    // "fim" = o fim do conteúdo, sem o espaço reservado para a resposta (com ele, rolar um pouco
    // para cima já parecia "no fim" e o acompanhamento puxava a tela de volta)
    const bottom = atRealBottom(el)
    const delta = el.scrollTop - lastTop.current
    lastTop.current = el.scrollTop
    // Só gesto SEU solta ou prende o acompanhamento: roda/teclas pela direção do próprio gesto
    // (soltar para cima já aconteceu no gesto), barra e toque pela direção da rolagem. As rolagens
    // que o navegador faz sozinho (conteúdo mudando, o composer encolhendo) não contam.
    const hand = dragging.current || touching.current
    if (hand && Math.abs(delta) > 1) {
      // você mexeu: a âncora do envio (e a animação dele) acaba — a tela é sua
      sendAnchor.current = null
      stopSendAnim()
    }
    // Janela solta do fim (lendo lá atrás): nunca fixa — o "fim" do que está montado não é o fim.
    if (!view.attached) pinned.current = false
    else if (hand && delta < -1) pinned.current = false
    else if (bottom && delta > 1 && (hand || recentDown())) pinned.current = true
    const reallyBottom = bottom && view.attached
    if (reallyBottom !== atBottom) setAtBottom(reallyBottom)
    trimSpacer()
    updateSticky()
    extendWindow()
  }
  // troca de janela: a mensagem que estava no topo da tela volta ao mesmo lugar
  useLayoutEffect(() => {
    const a = winAnchor.current
    const el = scroller.current
    winAnchor.current = null
    if (!a || !el) return
    const node = el.querySelector<HTMLElement>(`[data-row="${CSS.escape(a.id)}"]`)
    if (!node) return
    el.scrollTop = offsetIn(node, el) - a.top
    lastTop.current = el.scrollTop
  }, [winState])
  // pouco conteúdo montado (não chega a rolar): monta mais acima até encher a tela
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || view.start === 0 || winAnchor.current) return
    if (el.scrollHeight <= el.clientHeight + WINDOW_EDGE_PX) {
      captureAnchor()
      setWin(olderWindow(win, rows.length, hidden))
    }
  })
  // você mandou: a mensagem vai para o topo e o espaço extra do fim (spacer) garante o lugar da
  // resposta — ele encolhe conforme ela ocupa a tela (trimSpacer). Mensagem alta: o fim dela fica na
  // metade de cima.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!sendJump || sendJump.sid !== sessionId || !el) return
    const row = el.querySelector<HTMLElement>(`[data-row="${CSS.escape(sendJump.id)}"]`)
    if (!row) return
    pinned.current = true
    const h = row.offsetHeight
    const delta = h > el.clientHeight * 0.5 ? h - el.clientHeight * 0.5 : -HOLD_MARGIN
    sendAnchor.current = { id: sendJump.id, delta }
    sendReserve.current = { id: sendJump.id, delta }
    const sp = spacer.current
    /** Alvo agora (o topo da mensagem muda se o conteúdo muda) e o espaço que o garante. */
    const targetNow = (): number => {
      const target = Math.max(0, offsetIn(row, el) + delta)
      if (sp) {
        const contentEnd = el.scrollHeight - sp.offsetHeight
        const need = Math.ceil(target + el.clientHeight - contentEnd)
        if (need > sp.offsetHeight) sp.style.height = `${need}px`
      }
      return target
    }
    // a mensagem SOBE até o topo (animação curta, desacelerando) em vez de um salto seco
    stopSendAnim()
    const from = el.scrollTop
    const first = targetNow()
    if (Math.abs(first - from) < 4) {
      el.scrollTop = first
      lastTop.current = el.scrollTop
      syncBottom()
      return
    }
    const t0 = performance.now()
    const MS = 360
    const frame = (now: number): void => {
      const p = Math.min(1, (now - t0) / MS)
      const ease = 1 - Math.pow(1 - p, 3)
      const to = targetNow()
      el.scrollTop = from + (to - from) * ease
      lastTop.current = el.scrollTop
      if (p < 1 && sendAnim.current !== null) {
        sendAnim.current = requestAnimationFrame(frame)
        return
      }
      sendAnim.current = null
      follow()
      syncBottom()
    }
    sendAnim.current = requestAnimationFrame(frame)
    return stopSendAnim
  }, [sendJump, sessionId, syncBottom, follow, stopSendAnim])
  const goToEnd = (): void => {
    const el = scroller.current
    if (!el) return
    sendAnchor.current = null
    stopSendAnim()
    if (view.attached) {
      pinned.current = true
      const sp = spacer.current?.offsetHeight ?? 0
      el.scrollTo({ top: el.scrollHeight - sp - el.clientHeight, behavior: 'smooth' })
      return
    }
    // janela lá atrás: remonta a última página e cola no fim
    pinned.current = true
    setWin(initialWindow(rows.length, hidden))
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
    })
  }

  // O erro do evento `error` também é persistido como mensagem (meta.kind 'error'): não duplica.
  const persistedError =
    !!error && messages.some((m) => m.meta.kind === 'error' && m.meta.error === error)

  const showThinking =
    busy &&
    session.status !== 'waiting' &&
    session.status !== 'awaiting_retry' &&
    !draft &&
    compaction?.state !== 'running' &&
    Object.values(runs).every((r) => !r.running && !r.judging) &&
    ctx.approvals.length === 0
  const canEdit = !readOnly && !busy

  /** Mensagens cujo componente já mostra o ‹ i/n › (balão do usuário, rodapé do assistente). */
  const nativeSwitcher = (m: StoredMessage): boolean => {
    const role = m.message.role
    if (
      isExtractionMessage(m.meta) ||
      m.meta.kind === 'compaction' ||
      m.meta.kind === 'error' ||
      m.meta.kind === 'voice-call'
    )
      return false
    if (role === 'assistant') return true
    if (role !== 'user' || m.meta.synthetic) return false
    if (m.meta.kind === 'inter-chat') return true
    if (
      m.meta.kind === 'subagent-callback' ||
      m.meta.kind === 'parent-message' ||
      isSiblingKind(m.meta.kind)
    )
      return false
    return session.depth === 0
  }
  const renderMessage = (m: StoredMessage, old: boolean): ReactNode => {
    const role = m.message.role
    // extração de memórias: só exibição (não vai à API), qualquer role
    if (isExtractionMessage(m.meta)) return <ExtractionCard key={m.id} msg={m} canEdit={canEdit} />
    if (m.meta.kind === 'compaction')
      return (
        <CompactionCard
          key={m.id}
          msg={m}
          canEdit={canEdit}
          stale={old}
          listed={ctx.modelNames.get(m.meta.model ?? '')}
        />
      )
    if (m.meta.kind === 'error') return <ErrorMessage key={m.id} msg={m} ctx={ctx} />
    // marcador de início/fim da chamada de voz (só exibição)
    if (m.meta.kind === 'voice-call') return <CallMarker key={m.id} msg={m} />
    if (role === 'user' && m.meta.kind === 'inter-chat')
      return <InterChatMessage key={m.id} msg={m} canEdit={canEdit} branch={ctx.switcher(m)} />
    if (role === 'user' && m.meta.kind === 'subagent-callback')
      return <CallbackCard key={m.id} msg={m} chatId={chatId} canEdit={canEdit} />
    if (role === 'user' && m.meta.kind === 'schedule')
      return <ScheduleCard key={m.id} msg={m} canEdit={canEdit} />
    if (role === 'user' && m.meta.kind === 'shell-done')
      return (
        <ShellDoneCard
          key={m.id}
          msg={m}
          canEdit={canEdit}
          time={<MsgTime ts={m.createdAt} className="ml-1" />}
        />
      )
    if (role === 'user' && m.meta.kind === 'parent-message')
      return <SubsessionUserMessage key={m.id} msg={m} canEdit={false} from="parent" />
    if (role === 'user' && isSiblingKind(m.meta.kind))
      return <SubsessionUserMessage key={m.id} msg={m} canEdit={false} from="sibling" />
    if (role === 'user' && session.depth > 0 && !m.meta.synthetic)
      return <SubsessionUserMessage key={m.id} msg={m} canEdit={false} from="you" />
    if (m.meta.synthetic && role !== 'assistant') {
      if (role === 'tool' && knownCalls.has(m.message.tool_call_id)) return null
      return <SyntheticMessage key={m.id} msg={m} canEdit={canEdit} />
    }
    if (role === 'user') return <UserMessage key={m.id} msg={m} canEdit={canEdit} ctx={ctx} />
    if (role === 'assistant') return <AssistantMessage key={m.id} msg={m} ctx={ctx} />
    if (role === 'tool') {
      if (knownCalls.has(m.message.tool_call_id)) return null
      return <OrphanTool key={m.id} msg={m} canEdit={canEdit} />
    }
    return (
      <div key={m.id} className="flex items-center gap-1.5 py-1 text-[12px] text-subtle">
        system <ApiInfo code={messageText(m.message.content)} />
      </div>
    )
  }
  const oldCount = oldMsgs.filter((m) => !isDisplayOnly(m.meta)).length
  // o que está montado: as linhas da janela (as compactadas visíveis vêm antes das ativas)
  const oldInRows = showOld ? oldMsgs.length : 0
  const winOld = rows.slice(view.start, Math.max(view.start, Math.min(view.end, oldInRows)))
  const winActive = rows.slice(Math.max(view.start, oldInRows), view.end)
  // o divisor fica entre as compactadas e as ativas: montado quando essa posição está na janela
  const showDivider = oldMsgs.length > 0 && view.start <= oldInRows && view.end >= oldInRows

  // ---- separadores de dia (sobre as mensagens que de fato aparecem) ----
  const now = useToday()
  const starts = useMemo(() => {
    const shown = (showOld ? messages : messages.slice(Math.max(boundary, 0))).filter(
      (m) => !(m.message.role === 'tool' && knownCalls.has(m.message.tool_call_id))
    )
    return dayStarts(shown)
  }, [messages, boundary, showOld, knownCalls])
  const renderItem = (m: StoredMessage, old: boolean): ReactNode => {
    const el = renderMessage(m, old)
    if (!el) return null
    // outras mensagens com versões (erro, sintética…): ‹ i/n › numa linha pequena acima (fora do
    // grupo de hover da mensagem: fica sempre visível)
    const row = siblings.has(m.id) && !nativeSwitcher(m) ? ctx.switcher(m, false) : null
    return (
      <div key={m.id} data-row={m.id}>
        {starts.has(m.id) && <DaySeparator ts={m.createdAt} now={now} />}
        {/* dentro da linha (como o do dia): a âncora da janela e o trilho não mudam */}
        {switches.has(m.id) && (
          <ModelSwitch msg={m} listed={ctx.modelNames.get(m.meta.model ?? '')} />
        )}
        {row && <div className="flex justify-start pt-1">{row}</div>}
        {el}
      </div>
    )
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scroller}
        onScroll={onScroll}
        data-chat-scroller
        data-testid="chat-scroller"
        className="@container scroll-fade-top absolute inset-0 scroll-pt-6 scroll-pb-[calc(var(--chat-bottom-inset,0px)+16px)] overflow-y-auto [scrollbar-gutter:stable]"
      >
        {/* o fim fica acima do composer flutuante (--chat-bottom-inset = altura da pilha de baixo);
            coluna estreita (chat no mínimo): margem menor, como o composer — à esquerda, mais larga: a
            coluna do trilho do agente (20 px) fica pendurada nela */}
        <div
          ref={inner}
          className="mx-auto w-full max-w-[1920px] pt-6 pr-8 pb-[calc(var(--chat-bottom-inset,140px)+24px)] pl-10 @max-[560px]:pr-3 @max-[560px]:pl-7"
        >
          {loaded && allMessages.length === 0 && !draft && !busy && empty}
          {view.start > 0 && (
            <div
              data-testid="older-messages"
              className="py-2 text-center text-[12px] text-faint select-none"
            >
              {view.start} {view.start === 1 ? 'mensagem anterior' : 'mensagens anteriores'} ↑
            </div>
          )}
          {winOld.length > 0 && (
            <div
              data-testid="compacted-old"
              className="opacity-[0.55] transition-opacity duration-200 hover:opacity-80"
            >
              {winOld.map((m) => renderItem(m, true))}
            </div>
          )}
          {showDivider && (
            <div data-testid="compaction-divider" className="chat-marker flex-wrap">
              <Layers className="size-3.5 shrink-0" />
              <span className="font-medium text-muted">Conversa compactada</span>
              <span className="text-faint">·</span>
              {oldCount} {oldCount === 1 ? 'mensagem resumida' : 'mensagens resumidas'}
              <span className="text-faint">·</span>
              não são mais enviadas à API
              <Button size="sm" variant="ghost" onClick={() => setShowOld((v) => !v)}>
                {showOld ? 'Ocultar' : 'Mostrar'}
              </Button>
            </div>
          )}
          {winActive.map((m) => renderItem(m, false))}
          {!view.attached && (
            <div
              data-testid="newer-messages"
              className="py-2 text-center text-[12px] text-faint select-none"
            >
              {rows.length - view.end}{' '}
              {rows.length - view.end === 1 ? 'mensagem mais nova' : 'mensagens mais novas'} ↓
            </div>
          )}
          {view.attached && compaction && <LiveCompaction state={compaction} />}
          {view.attached && draft && <DraftView draft={draft} ctx={ctx} />}
          {view.attached &&
            ctx.approvals
              .filter((a) => !knownCalls.has(a.toolCallId))
              .map((a) => (
                <OrphanApproval key={a.id} request={a} anchor={anchorId(sessionId, a.toolCallId)} />
              ))}
          {view.attached && loaded && (messages.length > 0 || busy) && (
            <Thinking visible={showThinking} />
          )}
          {view.attached && error && !persistedError && (
            <ErrorRow
              text={error}
              enter={error !== errorAtMount}
              onDismiss={() => dismissError(sessionId)}
              action={
                !readOnly && !busy && isContextLengthError(error) ? (
                  <CompactRetryButton sessionId={sessionId} />
                ) : undefined
              }
            />
          )}
        </div>
        <div ref={spacer} aria-hidden data-testid="branch-spacer" />
      </div>
      <div
        aria-hidden
        data-testid="sticky-day"
        data-show={sticky.show || undefined}
        className={cn(
          'pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center transition-opacity',
          sticky.show ? 'opacity-100 duration-150' : 'opacity-0 duration-500'
        )}
      >
        {sticky.label && (
          <DayPill
            label={sticky.label}
            className="bg-elevated/90 text-muted shadow-popover backdrop-blur-2xl"
          />
        )}
      </div>
      {(!atBottom || !view.attached) && (
        <button
          type="button"
          onClick={goToEnd}
          className="absolute bottom-[calc(var(--chat-bottom-inset,0px)+10px)] left-1/2 z-30 flex size-8 -translate-x-1/2 animate-pop-in items-center justify-center rounded-full bg-elevated/90 text-muted shadow-popover backdrop-blur-2xl hover:text-fg"
          aria-label="Ir para o fim"
          data-testid="scroll-to-bottom"
        >
          <ArrowDown className="size-4" />
        </button>
      )}
    </div>
  )
}
