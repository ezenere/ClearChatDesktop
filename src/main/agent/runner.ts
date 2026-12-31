// Loop do agente por sessão: build → stream → persistir assistant → tools → [fila] → repetir.
// Ver SPEC.md → "Runner / fila / interrupção".
import { existsSync } from 'fs'
import { createHash, randomUUID } from 'crypto'
import { homedir } from 'os'
import { dirname, join } from 'path'
import type {
  ApiMessage,
  ApprovalCheck,
  ApprovalItem,
  ApprovalRecord,
  Chat,
  ChatConfig,
  ContentPart,
  MessageMeta,
  QueuedMessage,
  Session,
  SessionStatus,
  SmartApproveRecord,
  StoredMessage,
  ToolCall,
  ToolName,
  ToolSearchMode
} from '@shared/types'
import { TOOL_ALIASES } from '@shared/types'
import {
  argsSummary,
  normalizeSmartApprove,
  overrideMessageText,
  smartRejectText,
  effectiveJudgeMaxTokens
} from '@shared/smartApprove'
import { buildJudgeExtras, type JudgeExtras } from '@shared/smartApproveContext'
import {
  approvalRoute,
  blockedText,
  checkItemLabel,
  effectiveMode,
  evaluateLists,
  isListItem,
  smartListPlan,
  judgeConfigured,
  toolItemFor,
  userDeniedText,
  validateListEntry,
  type ApprovalItemDecision
} from '@shared/approvalPolicy'
import type { ApprovalListItem, ApprovalMode, CapturedContextState } from '@shared/types'
import { addListEntries, getApprovalSettings, onApprovalListsChanged } from '../approvalSettings'
import { EARLY_TOOLS, EarlyToolQueue } from '@shared/earlyTools'
import type {
  ApprovalDecision,
  CompactOptions,
  RequestPreview,
  SmartApproveTestInput
} from '@shared/ipc'
import type { ModelInfo, Provider } from '@shared/types'
import { providerNameFor, sessionProviderId } from '@shared/models'
import { DEFAULT_COMPACT_PROMPT } from '@shared/defaults'
import { clampToolOutput, LIMITS, TOOL_SPILL_SETTING } from '@shared/limits'
import { applyVoiceCallChat } from '@shared/voice'
import { spokenPrefix } from '@shared/voiceTurn'
import { END_CALL_RESULT, type VoiceMessageMeta } from '@shared/voiceCallMarks'
import type { CallToolResult } from '@modelcontextprotocol/server'
import {
  interChatHeader,
  interChatRateError,
  interChatRates,
  interChatText,
  nextInterChatHops,
  type InterChatSendMeta,
  splitInterChatText,
  wouldCreateWaitCycle,
  type WaitEdge
} from '@shared/interChat'
import { interChatSync, type InterChatPlan, type RemoteLiveChat } from './interChatSync'
import {
  activeHistory,
  autoCompactThreshold,
  contextUsage,
  hasCompactableHistory,
  isContextLengthError,
  isDisplayOnly,
  resolveContextWindow
} from '@shared/context'
import {
  INTERRUPT_MARKER_META,
  interruptMarkerMessage,
  needsInterruptMark
} from '@shared/interrupted'
import { parseOpenFile } from '@shared/openFile'
import { emit } from '../events'
import { chatsRepo, messagesRepo, providersRepo, sessionsRepo, settingsRepo } from '../repo'
import { getDb, getDbPath } from '../db'
import { historyStore } from '../historyStore'
import { parseToolArgs, runLocalTool, shellStateFor, type ShellState } from '../tools'
import { runToolImpl } from '../tools/util'
import { runMcpTool } from '../tools/mcp'
import { mcpRepo } from '../mcp/store'
import { cancelElicitationsOf } from '../mcp'
import { mcpApprovalMode, mcpLabel } from '@shared/mcp'
import {
  END_REASON_TEXT,
  fmtLocalDateTime,
  fmtRepeat,
  formatScheduleList,
  isSchedulable,
  parseScheduleArgs,
  scheduleCreatedText,
  scheduleIdsArg,
  stricterLevel,
  type GateLevel,
  type ParseScheduleCtx,
  type ScheduleInfo,
  type ScheduleSpec,
  type ScheduleTool
} from '@shared/schedule'
import { scheduler, setScheduleRunnerHost } from '../schedule/service'
import type { ScheduledToolResult } from '../schedule/scheduler'
import { legacyShellArgs, shellDoneText } from '@shared/shellJobs'
import { setShellJobEndHandler, type ShellJobEndEvent } from '../tools/processes'
import { registerPresented, viewerDevice } from '../fileViewer'
import {
  abortError,
  truncate,
  truncateHeadTail,
  type ChatListEntry,
  type ToolContext
} from '../tools/util'
import {
  delegateEmptyText,
  delegateErrorText,
  delegateFailureText,
  resolveSubagentTarget,
  type FailureInfo,
  type ModelSource
} from '../tools/models'
import {
  callbackText,
  formatSiblingExchanges,
  formatSiblingList,
  formatSubagentList,
  fmtDuration,
  parentMessageText,
  ReportRegistry,
  resolveMessageTarget,
  resolveSubagentRef,
  siblingPairKey,
  SlidingWindowLimiter,
  subtreeIds,
  type Report,
  type SiblingExchange,
  type SubagentRow
} from './subagents'
import { isActiveSubagent, recentActions } from '@shared/subagentList'
import {
  isSiblingKind,
  siblingBroadcastText,
  siblingMessageText,
  splitSiblingText
} from '@shared/siblings'
import { listModels, modelNameNow } from '../providers'
import { contentText, isAppPart } from '@shared/attachments'
import { isChatProvider, providerKind } from '@shared/providerKinds'
import {
  accToDraft,
  fetchGenerationCost,
  finalizeToolCalls,
  setEngineStreamer,
  LlmHttpError,
  markReasoning,
  newAccumulator,
  reasoningDuration,
  streamChat,
  throttle,
  type StreamAccumulator
} from './llm'
import {
  availableTools,
  buildRequest,
  definitionsForReader,
  fileReaderFor,
  sentMessages,
  maskRequest,
  modelInfoFor,
  nativeDeferral,
  resolveToolMode,
  sentHistory,
  setProviderNamesSource,
  setSiblingsSource,
  setToolSearchCapsSource,
  toolsPlan,
  voiceCallContextFor,
  mcpActive,
  mcpEntryFor,
  mcpSourceFor,
  filterParams,
  parseExtraBody,
  engineUserBlocks,
  setRequestedIdSource
} from './request'
import type { BuildOptions, BuiltRequest } from './request'
import {
  isNativeMode,
  isNativeRejection,
  nativeToolSearchPrompt,
  nativeTurnFrom,
  toolSearchView,
  withoutStaleNative,
  type ToolSearchModeResult,
  type ToolSearchModeView
} from '@shared/toolSearch'
import { getToolSearchCaps, markToolSearchFailure } from '../toolSearchCaps'
import { adapterFor } from './adapters'
import { runClaudeTurn, type EngineQueued } from '../engines/claudeTurn'
import type { ClaudeBlock } from '../engines/claudeCode'
import { engineComplete } from '../engines/complete'
import { chatgptQuota, engineQuota, engineQuotaPeek, noteClaudeRateLimit } from '../engines/quota'
import { ChatgptStreamError } from './adapters/responses'
import { classifyProviderFailure, withQuotaHint } from '@shared/providerFailure'
import {
  agyAccountProblem,
  agyRuntime,
  claudeAccountCheck,
  claudeRuntime
} from '../engines/runtime'
import {
  AGENT_NAME,
  agyThoughtLevel,
  closeAgyHosts,
  forgetAgyConversation,
  runAgyTurn
} from '../engines/antigravity'
import { engineCursors } from '../engines/cursorRepo'
import { canResume } from '../engines/cursor'
import { outcomeToMcp } from '../engines/mcpResult'
import { claudeProjectsDir } from '../engines/claudeCode'
import { removeClaudeSession } from '../engines/claudeSessions'
import { providerStatus } from '../providerStatus'
import { findStaleSubagents, resultPending } from './staleSubagents'
import { providerSituation } from '../providerSituation'
import { attachmentPart, expandAttachments, saveAttachment } from '../attachments'
import { attachmentCopyDirIfReady } from '../attachmentCopies'
import { delegateAttachmentParts } from './delegateAttachments'
import {
  activeRoot,
  applyChanges,
  discardChanges,
  ensureWorktree,
  finalizeWorktree,
  hasWorktree,
  pendingChanges,
  removeSessionWorktrees,
  resolveRepos,
  showChanges,
  worktreeHeader,
  worktreeNote,
  createWorktree
} from './worktree'
import { connectionErrorText, isConnectionFailure, retryAppClosedText } from '@shared/network'
import {
  callWithNetworkRetry,
  getRetry,
  listRetries,
  requestRetry,
  resolveRetry,
  type RetryOutcome
} from './retries'
import {
  buildCompactionRequest,
  cleanSummary,
  COMPACTION_MODES,
  compactionMeta
} from './compaction'
import { getApproval, listApprovals, requestApproval, resolveApproval } from './approvals'
import { addOverride, runJudge, takeOverride } from './smartApprove'
import { ContextCaptureService } from './contextCapture'
import {
  isGitExclude,
  isInsideRoot,
  normalizePath,
  protectedRule,
  secretRule,
  type SafetyCtx
} from '@shared/approvalSafety'
import { hiddenScript, isEnvironment, onlyReads, type MustAsk } from '@shared/mcpEnvironment'
import { analyzeShell } from '@shared/shellParse'
import { markSeen, sameFiles, unseenFiles, wasSeen, type UnseenFile } from '../mcpReview'
import { capturedTextFor, effectiveAcceptEdits, effectiveEnvironment } from '@shared/contextCapture'
import { isTypedUserMessage } from '@shared/smartApproveContext'
import { isReadableToolOutput, ownOutputPrefixes } from '../tools/toolOutputs'
import { realpathDeep, resolvePath } from '../tools/util'
import { fillScriptPreviews, sameScripts } from '../scriptPreview'
import { bwrapAvailable } from '../tools/bash'
import {
  drainQueue,
  enqueue,
  getQueue,
  hasQueued,
  isQueued,
  requeueFront,
  takeQueued,
  clearQueue
} from './queue'
import { formatTextToolResult, parseTextToolCalls } from './textTools'
import { buildUserContent, truncateBodyForPreview, validateAttachments } from '../attachments'
import type { AskUserRecord, AttachmentInfo } from '@shared/types'
import {
  ASK_USER_APP_CLOSED,
  ASK_USER_NOT_ANSWERED,
  formatAskUserResult,
  parseAskUserArgs
} from '@shared/askUser'
import { cancelQuestion, getQuestion, listQuestions, requestQuestion } from './questions'
import { resolveAskUserQuestions } from '../askUserImages'
import {
  MEMORY_TOOL_NAMES,
  SEARCH_TOOL,
  SKILL_TOOL_NAMES,
  type FileReader,
  type ToolDefinition
} from '@shared/tools'
import { compactToolErrorText, runSearchTool, withFullDefinition } from '@shared/compactTools'
import { afterCompaction, ensureSnapshot, runMemoryToolFor } from '../memory'
import { isTypedFirstMessage, scheduleAutoTitle } from '../autoTitle'
import { manualSkillParts, sandboxSkillDirs, sessionSkills } from '../skills'
import {
  activePath,
  buildTree,
  isBranchEditable,
  lastTurnAnchor,
  pruneSel,
  selectionToReach,
  selEquals,
  turnAnchor,
  turnResponse,
  type BranchSel
} from '@shared/branches'
import {
  delegateTaskMeta,
  effortReport,
  parseDelegateEffort,
  REASONING_EFFORTS
} from '@shared/delegate'

export const CANCELLED_TEXT = '[Interrompido pelo usuário antes de concluir]'
export const DENIED_TEXT = 'O usuário negou a execução desta ferramenta.'
const MAX_DEPTH = 2

type LoopOutcome =
  | { kind: 'final'; text: string }
  | { kind: 'aborted'; partial: string }
  /** userCancelled: falha de rede e o usuário cancelou o card (não é um erro a avisar). */
  | { kind: 'error'; error: string; userCancelled?: boolean; failure?: FailureInfo }

/** Fim de um turno (uma execução do loop de uma sessão) — avisos push do sync (§22.5). */
export interface TurnEnd {
  sessionId: string
  chatId: string
  depth: number
  outcome: 'final' | 'error' | 'aborted'
  text: string
  error?: string
  /** Parado pelo usuário (Parar, ⚡ sem continuação, cancelar o card de falha de conexão). */
  userStopped: boolean
  /** Loop só de compactação (sem resposta nova). */
  compactOnly: boolean
}

const turnEndListeners = new Set<(t: TurnEnd) => void>()

/** Assina o fim de cada turno (todas as sessões; o ouvinte filtra). Devolve o cancelamento. */
export function onTurnEnd(fn: (t: TurnEnd) => void): () => void {
  turnEndListeners.add(fn)
  return () => turnEndListeners.delete(fn)
}

function emitTurnEnd(st: RunState, o: LoopOutcome, compactOnly: boolean): void {
  if (shuttingDown || !turnEndListeners.size) return
  const t: TurnEnd = {
    sessionId: st.sessionId,
    chatId: st.chatId,
    depth: st.depth,
    outcome: o.kind,
    text: o.kind === 'final' ? o.text : '',
    ...(o.kind === 'error' ? { error: o.error } : {}),
    userStopped: o.kind === 'aborted' || (o.kind === 'error' && !!o.userCancelled),
    compactOnly
  }
  for (const fn of turnEndListeners) {
    try {
      fn(t)
    } catch (e) {
      console.error('[clearchat] onTurnEnd', e)
    }
  }
}

type StepResult =
  | { kind: 'final'; text: string }
  | { kind: 'continue' }
  | { kind: 'aborted'; partial: string }
  /**
   * networkCancelled: falha de rede e o usuário cancelou o card (botão / Parar / ⚡). `failure`:
   * falha classificada da chamada (1.23.0 — sem crédito / limite de uso) + o par dela.
   */
  | { kind: 'error'; error: string; networkCancelled?: boolean; failure?: FailureInfo }

interface CompactRequest {
  reason: 'manual' | 'auto'
  /** Depois de compactar, continua o turno ("Compactar e tentar de novo"). */
  retry?: boolean
  /**
   * O turno do motor (Claude Code) foi cortado no limite de passo para esta compactação: falhou →
   * o turno termina com o erro (o CLI não retoma de um resultado de tool sem mensagem nova).
   */
  afterCut?: boolean
}

type CompactionResult =
  | { kind: 'ok' }
  | { kind: 'skipped' }
  | { kind: 'aborted' }
  | { kind: 'error'; error: string; failure?: FailureInfo }

interface RunState {
  /** Respostas seguidas com `stop_reason: pause_turn` (busca do servidor pausada) — máx. 3. */
  pauseTurns?: number
  /** Respostas seguidas cortadas por max_tokens no meio de tool calls — MAX_LENGTH_CUTS. */
  lengthCuts?: number
  sessionId: string
  chatId: string
  depth: number
  controller: AbortController
  stopRequested: boolean
  /**
   * Parada que não é o usuário cortando o turno (nova versão, a chamada de voz ajustando o
   * histórico, chat/subagente apagado ou abandonado): nada de marcador da interrupção.
   */
  quiet?: boolean
  forced: QueuedMessage[]
  done: Promise<LoopOutcome>
  /** Compactação pedida/agendada: roda no próximo limite de passo. */
  compact: CompactRequest | null
  /** Loop iniciado só para compactar (ocioso): termina depois, salvo fila/⚡/retry. */
  compactOnly: boolean
  /** Já houve compactação automática desde a última chamada bem-sucedida (evita laço). */
  autoCompactTried: boolean
  /** Execução de subsessão que reporta ao pai por callback (segundo plano / retomada). */
  report?: Report
}

interface ToolOutcome {
  content: string
  /** read_file de imagem/PDF: conteúdo multimodal por referência (vira o content da mensagem tool). */
  parts?: ContentPart[]
  status: 'ok' | 'error' | 'denied' | 'cancelled'
  subSessionId?: string
  shellCwd?: string
  /** send_to_chat: chat de destino resolvido. */
  targetChatId?: string
  /** delegate_task em segundo plano. */
  background?: boolean
  /** Avaliação do Smart-Approve desta chamada. */
  smartApprove?: SmartApproveRecord
  /** Rodou por "Executar mesmo assim" (liberação de uma vez só). */
  smartOverride?: boolean
  /** Gate de aprovação: liberado pela whitelist / bloqueado pela blacklist / decisões do card. */
  approval?: ApprovalRecord
  /** ask_user: perguntas mostradas + respostas (card do questionário). */
  askUser?: AskUserRecord
  /** memory_write/rewrite/delete: o que mudou (card da tool). */
  memoryChanges?: MessageMeta['memoryChanges']
  /** present_file: arquivos apresentados (cards + painel de arquivo). */
  presentFiles?: MessageMeta['presentFiles']
  durationMs: number
}

const runs = new Map<string, RunState>()
/** Execuções de subsessões que reportam ao pai por callback (segundo plano / retomadas). */
const reports = new ReportRegistry()
/** Promise resolvida depois que o callback de cada execução foi tratado (por id do Report). */
const reportSettled = new Map<number, Promise<void>>()
/** Subagentes dormindo (status 'waiting'): acorda quando chega mensagem/callback. */
const wakers = new Map<string, () => void>()

const DEBUG = !!process.env['CLEARCHAT_DEBUG']
const dbg = (...a: unknown[]): void => {
  if (DEBUG) console.log('[clearchat:runner]', new Date().toISOString(), ...a)
}

// ---------------- helpers ----------------

/** true após before-quit: o loop abortado não toca mais no banco. */
let shuttingDown = false

function setStatus(sessionId: string, status: SessionStatus): void {
  if (shuttingDown) return
  const cur = sessionsRepo.get(sessionId)
  if (!cur || cur.status === status) return
  const s = sessionsRepo.setStatus(sessionId, status)
  if (s) emit({ type: 'session-updated', session: s })
}

const hasPendingBranch = (sel: BranchSel | undefined): boolean =>
  !!sel && Object.values(sel).includes(null)

function append(sessionId: string, message: ApiMessage, meta: MessageMeta = {}): StoredMessage {
  if (shuttingDown) throw new Error('Aplicativo encerrando.')
  const before = sessionsRepo.get(sessionId)?.branchSel
  const m = messagesRepo.append(sessionId, message, meta)
  emit({ type: 'message-added', message: m })
  const s = sessionsRepo.get(sessionId)
  if (s) {
    chatsRepo.touch(s.chatId)
    // coleta automática de contexto: mensagem digitada (ou do agente pai, no subagente)
    if (
      message.role === 'user' &&
      (isTypedUserMessage(m) || (s.depth > 0 && meta.kind === 'parent-message'))
    )
      capture.onUserMessage(sessionId)
    // 1ª mensagem do ramo novo do regenerate: o `null` da seleção saiu (o caminho segue por ela)
    if (hasPendingBranch(before) && !selEquals(before, s.branchSel))
      emit({ type: 'session-updated', session: s })
  }
  return m
}

/**
 * Tira os `null` da seleção (ramo vazio do regenerate que terminou sem nenhuma mensagem — Parar
 * logo no início, app fechado): o caminho volta à versão que já existia. Emite session-updated.
 */
function clearPendingBranch(sessionId: string): void {
  const s = sessionsRepo.get(sessionId)
  if (!s || !hasPendingBranch(s.branchSel)) return
  const next: BranchSel = {}
  for (const [k, v] of Object.entries(s.branchSel ?? {})) if (v !== null) next[k] = v
  const u = sessionsRepo.setBranchSel(sessionId, next)
  if (u) emit({ type: 'session-updated', session: u })
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * Teto de caracteres do resultado de uma tool no turno: override da chamada de voz
 * (`voice.tools.maxToolOutputChars`, SPEC → "Chamada de voz (meia-duplex)") ou o do chat.
 */
function toolOutputLimit(chat: Chat, session: Pick<Session, 'id' | 'depth'>): number {
  const call = voiceCallContextFor(chat, session)
  return clampToolOutput(call?.tools?.maxToolOutputChars ?? chat.config.maxToolOutputChars)
}

/**
 * Persiste um erro HTTP/do modelo como mensagem só de exibição (sobrevive ao reinício).
 * meta.kind 'error' + synthetic → buildRequest a exclui do histórico enviado à API.
 */
function appendError(sessionId: string, error: string, failure?: FailureInfo): void {
  if (shuttingDown || !sessionsRepo.get(sessionId)) return
  try {
    append(
      sessionId,
      { role: 'assistant', content: error },
      // 1.23.0: a falha classificada vai junto com o par da chamada que falhou (o aviso da
      // próxima request e a frase curta da tela saem daqui — @shared/modelNotices)
      { synthetic: true, kind: 'error', error, ...(failure ?? {}) }
    )
  } catch (e) {
    console.error('[clearchat] appendError', e)
  }
}

/**
 * Mensagem só de exibição (marcador da chamada de voz — `meta.kind 'voice-call'`): persistida e
 * emitida como as demais, NUNCA enviada à API (`isDisplayOnly`). Null = não gravada.
 */
export function appendDisplayMessage(
  sessionId: string,
  content: string,
  meta: MessageMeta
): StoredMessage | null {
  if (shuttingDown || !sessionsRepo.get(sessionId)) return null
  try {
    return append(sessionId, { role: 'assistant', content }, { ...meta, synthetic: true })
  } catch (e) {
    console.error('[clearchat] appendDisplayMessage', e)
    return null
  }
}

/**
 * `meta.voice` da resposta do assistente num turno da chamada de voz (avaliado na hora de gravar —
 * a chamada pode ter acabado no meio do passo). Vazio fora da chamada.
 */
function voiceReplyMeta(
  chat: Chat,
  session: Session,
  content: string | null,
  partial = false
): Pick<MessageMeta, 'voice'> {
  const call = voiceCallContextFor(chat, session)
  if (!call?.callId) return {}
  const voice: VoiceMessageMeta = { source: 'call', callId: call.callId }
  if (content?.trim()) voice.spoken = partial ? 'partial' : true
  if (call.ttsModel) voice.ttsModel = call.ttsModel
  return { voice }
}

// ---- meta extra de uma mensagem do usuário (voz: chamada/ditado) — entregue a `send` ----
const pendingUserMeta = new Map<string, { text: string; meta: MessageMeta; at: number }>()
/**
 * A próxima `send(sessionId, text)` com este texto grava `meta` junto (ex.: `meta.voice` da fala
 * da chamada ou do ditado). Usado porque o envio passa pelo gate do sync (`gatedSend`), que só
 * leva texto/anexos; expira em 30 s.
 */
export function stashUserMeta(sessionId: string, text: string, meta: MessageMeta): void {
  // mesmo texto ainda pendente (ex.: voz + arquivo selecionado): junta os metas
  const cur = pendingUserMeta.get(sessionId)
  const base = cur && cur.text === text && Date.now() - cur.at < 30_000 ? cur.meta : {}
  pendingUserMeta.set(sessionId, { text, meta: { ...base, ...meta }, at: Date.now() })
}
function takeUserMeta(sessionId: string, text: string): MessageMeta {
  const p = pendingUserMeta.get(sessionId)
  if (!p) return {}
  pendingUserMeta.delete(sessionId)
  return p.text === text && Date.now() - p.at < 30_000 ? p.meta : {}
}

/** Sessão + todos os descendentes (filhos antes dos pais na lista retornada). */
function subtree(chatId: string, rootIds: string[]): Session[] {
  const all = sessionsRepo.list(chatId)
  const out: Session[] = []
  const visit = (id: string): void => {
    for (const c of all.filter((s) => s.parentSessionId === id)) visit(c.id)
    const s = all.find((x) => x.id === id)
    if (s) out.push(s)
  }
  for (const id of rootIds) visit(id)
  return out
}

/** Subsessões (raízes) criadas pelos delegate_task destas mensagens da sessão `parent`. */
function subSessionRoots(parent: Session, msgs: StoredMessage[]): string[] {
  const callIds = new Set<string>()
  const subIds = new Set<string>()
  for (const m of msgs) {
    if (m.meta.subSessionId) subIds.add(m.meta.subSessionId)
    if (m.message.role === 'assistant')
      for (const tc of m.message.tool_calls ?? []) callIds.add(tc.id)
  }
  if (!subIds.size && !callIds.size) return []
  return sessionsRepo
    .list(parent.chatId)
    .filter(
      (s) =>
        s.parentSessionId === parent.id &&
        (subIds.has(s.id) || (s.parentToolCallId != null && callIds.has(s.parentToolCallId)))
    )
    .map((s) => s.id)
}

/**
 * Apaga as subsessões criadas pelos delegate_task destas mensagens (tool com meta.subSessionId ou
 * assistant com o tool_call de origem) — evita subsessões órfãs ao apagar mensagem.
 * Aborta as que estiverem rodando e emite `session-deleted` para cada uma (descendentes primeiro).
 */
export async function deleteSubSessionsOf(removed: StoredMessage[]): Promise<void> {
  if (!removed.length) return
  const parent = sessionsRepo.get(removed[0].sessionId)
  if (!parent) return
  const roots = subSessionRoots(parent, removed)
  if (!roots.length) return
  await deleteSessionTrees(parent.chatId, roots)
}

/**
 * Apaga estas subsessões e os descendentes delas (o caminho único de exclusão de subagente: a UI,
 * ao apagar a mensagem que o criou, e a limpeza automática de subagentes parados). Aborta as que
 * estiverem rodando, cancela aprovações e fila e emite `session-deleted` para cada uma
 * (descendentes primeiro). O JSONL do Claude Code de cada uma sai junto (`sessionsRepo.delete`).
 */
export async function deleteSessionTrees(chatId: string, roots: string[]): Promise<void> {
  if (!roots.length) return
  const doomed = subtree(chatId, roots)
  reports.drop(doomed.map((s) => s.id)) // apagadas: nenhum callback delas
  const live = doomed.map((s) => runs.get(s.id)).filter((x): x is RunState => !!x)
  for (const st of live) {
    st.stopRequested = true
    st.quiet = true
    st.forced = []
    st.controller.abort()
  }
  await Promise.all(live.map((st) => waitDone(st, 5000)))
  for (const s of doomed) {
    for (const a of listApprovals())
      if (a.sessionId === s.id) resolveApproval(a.id, { kind: 'cancel' })
    clearQueue(s.id)
  }
  for (const id of roots) sessionsRepo.delete(id) // FK ON DELETE CASCADE leva descendentes e mensagens
  for (const s of doomed) emit({ type: 'session-deleted', sessionId: s.id, chatId: s.chatId })
  // 1.25.0: a cópia isolada (worktree) e o patch de cada subagente apagado saem junto
  await removeSessionWorktrees(doomed.map((s) => s.id))
}

/** Apaga uma mensagem do histórico (IPC messages.delete) + subsessões que ela originou. */
export async function deleteMessage(id: string): Promise<void> {
  const r = messagesRepo.remove(id)
  if (!r) return
  const m = r.message
  emit({ type: 'message-deleted', sessionId: m.sessionId, messageId: m.id })
  // árvore: os filhos passaram para o pai da apagada (e a seleção pode ter mudado)
  for (const x of r.reparented) emit({ type: 'message-updated', message: x })
  if (r.selChanged) {
    const s = sessionsRepo.get(m.sessionId)
    if (s) emit({ type: 'session-updated', session: s })
  }
  await deleteSubSessionsOf([m])
}

/** O resultado deste subagente ainda não chegou ao pai (callback por enviar ou na fila dele). */
function subagentResultPending(sessionId: string): boolean {
  const parentId = sessionsRepo.get(sessionId)?.parentSessionId
  return resultPending(sessionId, reports.latest(sessionId), parentId ? getQueue(parentId) : [])
}

/**
 * Apaga subagentes parados há mais de 30 dias (item D, 2026-12-08 — `staleSubagents.ts`: as regras),
 * pelo caminho normal de exclusão (`deleteSessionTrees`: tombstone do sync, JSONL do Claude Code,
 * worktree). `isLocalChat`: o chat é deste computador. Retorna quantas sessões saíram.
 */
export async function purgeStaleSubagents(
  isLocalChat: (chatId: string) => boolean,
  now = Date.now()
): Promise<number> {
  if (shuttingDown) return 0
  const roots = findStaleSubagents({
    conn: getDb(),
    now,
    isRunning: (id) => runs.has(id),
    hasPendingResult: subagentResultPending,
    isLocalChat
  })
  let n = 0
  for (const r of roots) {
    if (shuttingDown) break
    try {
      await deleteSessionTrees(r.chatId, [r.rootId])
      n += r.ids.length
    } catch (e) {
      console.error('[clearchat] apagar subagente parado', e)
    }
  }
  return n
}

/**
 * Garante pareamento válido no fim do histórico: para cada tool_call do último assistant
 * sem resposta, adiciona msg `tool` sintética cancelada.
 */
export function repairTail(
  sessionId: string,
  reason: 'cancelled' | 'app-closed' = 'cancelled'
): void {
  const msgs = messagesRepo.path(sessionId)
  let idx = -1
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i].message
    // card da extração de memórias / marcador da chamada de voz podem entrar no meio de um turno
    // (só exibição): ignora
    if (isDisplayOnly(msgs[i].meta)) continue
    if (m.role === 'assistant') {
      idx = i
      break
    }
    if (m.role === 'user') return
  }
  if (idx === -1) return
  const a = msgs[idx].message
  if (a.role !== 'assistant' || !a.tool_calls?.length) return
  const answered = new Set(
    msgs
      .slice(idx + 1)
      .map((m) => (m.message.role === 'tool' ? m.message.tool_call_id : null))
      .filter(Boolean)
  )
  for (const tc of a.tool_calls) {
    if (answered.has(tc.id)) continue
    // questionário que ficou sem resposta (app fechado): texto próprio; o card usa os argumentos
    if (tc.function.name === 'ask_user') {
      const appClosed = reason === 'app-closed'
      append(
        sessionId,
        {
          role: 'tool',
          tool_call_id: tc.id,
          content: appClosed ? ASK_USER_APP_CLOSED : ASK_USER_NOT_ANSWERED
        },
        { synthetic: true, kind: 'tool-cancelled', toolStatus: 'cancelled' }
      )
      continue
    }
    append(
      sessionId,
      { role: 'tool', tool_call_id: tc.id, content: CANCELLED_TEXT },
      { synthetic: true, kind: 'tool-cancelled', toolStatus: 'cancelled' }
    )
  }
}

/** Título provisório (1ª mensagem truncada) de um chat novo; devolve o título gravado ou null. */
function maybeSetTitle(session: Session, text: string): string | null {
  if (session.depth !== 0) return null
  const chat = chatsRepo.get(session.chatId)
  if (!chat) return null
  if (chat.title && chat.title !== 'Novo chat') return null
  const hasUser = messagesRepo.path(session.id).some((m) => m.message.role === 'user')
  if (hasUser) return null
  const line = text.replace(/\s+/g, ' ').trim()
  if (!line) return null
  const title = line.length > 50 ? line.slice(0, 50).trimEnd() + '…' : line
  const { chat: updated } = chatsRepo.update(chat.id, { title })
  emit({ type: 'chat-updated', chat: updated })
  return title
}

function appendUser(
  session: Session,
  text: string,
  meta: MessageMeta = {},
  attachments: AttachmentInfo[] = [],
  skillParts: ContentPart[] = []
): StoredMessage {
  // mensagem de outro chat: o título (se ainda não houver) vem do corpo, sem o cabeçalho
  const titleText = meta.kind === 'inter-chat' ? splitInterChatText(text).body : text
  const names = [
    ...attachments.map((a) => a.name),
    ...skillParts.flatMap((p) => (p.type === 'text' && p._skill ? [`Skill ${p._skill.name}`] : []))
  ]
  const provisional = maybeSetTitle(session, titleText.trim() ? titleText : names.join(', '))
  const stored = append(
    session.id,
    { role: 'user', content: buildUserContent(text, attachments, skillParts) },
    meta
  )
  // título automático (Configurações → Novos chats): só a 1ª mensagem DIGITADA, em segundo plano
  if (provisional !== null && isTypedFirstMessage(meta))
    scheduleAutoTitle({
      chatId: session.chatId,
      sessionId: session.id,
      text,
      attachments: names,
      expectTitle: provisional,
      messageId: stored.id
    })
  return stored
}

// ---------------- loop ----------------

function startLoop(
  session: Session,
  parentSignal?: AbortSignal,
  init: { compact?: CompactRequest; compactOnly?: boolean } = {}
): RunState {
  assertAgent(session)
  const st: RunState = {
    sessionId: session.id,
    chatId: session.chatId,
    depth: session.depth,
    controller: new AbortController(),
    stopRequested: false,
    forced: [],
    done: Promise.resolve({ kind: 'final', text: '' }),
    compact: init.compact ?? null,
    compactOnly: !!init.compactOnly,
    autoCompactTried: false
  }
  if (parentSignal) {
    if (parentSignal.aborted) st.controller.abort()
    else parentSignal.addEventListener('abort', () => st.controller.abort(), { once: true })
  }
  runs.set(session.id, st)
  setStatus(session.id, 'running')
  const loop = runLoop(st).catch((e): LoopOutcome => {
    const error = `Erro interno: ${errMsg(e)}`
    console.error('[clearchat] runner', e)
    appendError(st.sessionId, error)
    finish(st, 'error')
    emit({ type: 'error', sessionId: st.sessionId, error })
    return { kind: 'error', error }
  })
  // subagente isolado num worktree (1.25.0): ao terminar (concluído, erro ou cancelado) o patch de
  // cada repositório é gerado ANTES de quem espera `done` (delegate_task, callback) seguir — a nota
  // "uma linha por repo" já está pronta (`worktreeNote`)
  st.done = hasWorktree(session.id)
    ? loop.then(async (o) => {
        await finishWorktree(st)
        return o
      })
    : loop
  const compactOnly = !!init.compactOnly
  void st.done.then((o) => emitTurnEnd(st, o, compactOnly))
  return st
}

/** Fim de uma execução de subagente com worktree: patch por repositório + nota (nunca lança). */
async function finishWorktree(st: RunState): Promise<void> {
  // app fechando / subagente apagado ou abandonado: nada a entregar (a limpeza cuida da pasta)
  if (shuttingDown || st.quiet) return
  try {
    await finalizeWorktree(st.sessionId)
  } catch (e) {
    console.error('[clearchat] worktree: patch do subagente', st.sessionId, e)
  }
}

/**
 * O chat como a SESSÃO o vê. A raiz do subagente isolado num worktree (1.25.0) é a pasta da cópia
 * dele (`config.cwd` trocado só aqui, em memória — o chat salvo não muda): as tools, o shell, a
 * confinação, o bloco <environment> do prompt e a Read nativa do Claude Code (`read.dirs`) seguem
 * essa raiz. Sem worktree = o chat como está.
 */
function chatFor(session: Pick<Session, 'id' | 'chatId' | 'depth'>): Chat | null {
  const chat = chatsRepo.get(session.chatId)
  if (!chat) return null
  if (session.depth === 0) return chat
  const root = activeRoot(session.id)
  if (root) return { ...chat, config: { ...chat.config, cwd: root } }
  // lançado com worktree mas a cópia não existe: nunca cai na árvore original (null = "não há chat")
  return hasWorktree(session.id) ? null : chat
}

function finish(st: RunState, status: SessionStatus): void {
  if (runs.get(st.sessionId) === st) runs.delete(st.sessionId)
  if (st.compact) {
    st.compact = null
    emit({ type: 'compaction', sessionId: st.sessionId, state: null })
  }
  if (!shuttingDown) clearPendingBranch(st.sessionId)
  setStatus(st.sessionId, status)
}

// ---------------- compactação ----------------

/** Provedor da sessão: principal = o do chat (atual); subsessão = o fixado ao criá-la. */
// definições de tools com `provider` ajustado aos provedores configurados (request/preview/estimativa)
setProviderNamesSource(() => chatProviders().map((p) => p.name))
// busca nativa de tools (1.12.0): falhas lembradas deste dispositivo (setting local toolSearchCaps)
setToolSearchCapsSource(getToolSearchCaps)

/**
 * Modo das tools da última request bem-sucedida de cada sessão (@shared/toolSearch): a execução
 * das tools segue o MESMO modo (na versão local a `tool_search` existe e uma compacta com
 * argumentos inválidos ganha a definição; nos nativos, não). Só memória (o próximo passo resolve).
 */
const toolModes = new Map<string, ToolSearchMode>()
/** Mensagens cujo `native` o provedor recusou nesta sessão (não são mais reenviadas). Só memória. */
const noReplayIds = new Map<string, Set<string>>()
/** Máximo de `pause_turn` seguidos (a busca do servidor pausou o turno) antes de encerrar. */
const MAX_PAUSE_TURNS = 3
/** Cortes por max_tokens seguidos que o turno ainda devolve ao modelo (no seguinte, termina). */
const MAX_LENGTH_CUTS = 2
// subagente com irmãos recebe check_subagents + message_subagent (ver availableTools)
setSiblingsSource(({ id, parentSessionId }) =>
  sessionsRepo.children(parentSessionId).some((s) => s.id !== id)
)

function providerFor(chat: Chat, session: Session): Provider | null {
  return providersRepo.get(sessionProviderId(chat.config, session))
}

/** Tool de leitura de arquivos do modelo da sessão (`Read` no motor Claude Code — request.ts). */
function readerFor(chat: Chat, session: Session): FileReader {
  const provider = providerFor(chat, session)
  return provider ? fileReaderFor(chat, providerKind(provider)) : 'read_file'
}

const windowCache = new Map<string, { at: number; models: ModelInfo[] | null }>()

/** Janela de contexto da sessão (override do chat / contextLength do modelo via /models, em cache). */
async function contextWindowFor(chat: Chat, session: Session): Promise<number | null> {
  const provider = providerFor(chat, session)
  let models: ModelInfo[] | null = null
  if (provider) {
    const c = windowCache.get(provider.id)
    if (c && Date.now() - c.at < 5 * 60_000) models = c.models
    else {
      try {
        models = await listModels(provider)
      } catch {
        models = null
      }
      windowCache.set(provider.id, { at: Date.now(), models })
    }
  }
  return resolveContextWindow(chat.config, session, models)
}

/** Subsessões compactam sempre ao atingir o limite; a principal só com autoCompact. */
function autoCompactAllowed(chat: Chat, depth: number): boolean {
  return depth > 0 || !!chat.config.autoCompact
}

/** Contexto em uso desde a última fronteira, se há o que resumir (null = nada a compactar). */
function compactableUsage(sessionId: string): number | null {
  const history = messagesRepo.path(sessionId)
  if (!hasCompactableHistory(history)) return null
  return contextUsage(history)?.used ?? null
}

async function shouldAutoCompact(st: RunState): Promise<boolean> {
  const session = sessionsRepo.get(st.sessionId)
  const chat = session && chatsRepo.get(session.chatId)
  if (!session || !chat || !autoCompactAllowed(chat, session.depth)) return false
  const used = compactableUsage(session.id)
  if (used == null) return false
  const window = await contextWindowFor(chat, session)
  return !!window && used >= autoCompactThreshold(chat.config) * window
}

/**
 * A mesma regra de `shouldAutoCompact`, síncrona, com a janela já lida — o limite de passo dentro do
 * turno de um motor (engineStep) decide na hora, sem soltar o CLI.
 */
function autoCompactDueNow(st: RunState, window: number | null): boolean {
  if (!window) return false
  const session = sessionsRepo.get(st.sessionId)
  const chat = session && chatsRepo.get(session.chatId)
  if (!session || !chat || !autoCompactAllowed(chat, session.depth)) return false
  const used = compactableUsage(session.id)
  return used != null && used >= autoCompactThreshold(chat.config) * window
}

/**
 * Resume o histórico ativo com o mesmo modelo (request normal + prompt de compactação no fim),
 * transmitindo o resumo (evento `compaction`), e persiste a fronteira `role: user`. Abortar
 * (Parar/⚡) cancela sem salvar nada.
 */
async function runCompaction(st: RunState, signal: AbortSignal): Promise<CompactionResult> {
  const session = sessionsRepo.get(st.sessionId)
  if (!session) return { kind: 'error', error: 'Sessão não encontrada.' }
  const chat = chatFor(session)
  if (!chat) return { kind: 'error', error: 'Chat não encontrado.' }
  const provider = providerFor(chat, session)
  if (!provider) return { kind: 'error', error: 'Nenhum provider configurado para este chat.' }
  repairTail(session.id)
  const history = messagesRepo.path(session.id)
  if (!hasCompactableHistory(history)) return { kind: 'skipped' }
  const window = await contextWindowFor(chat, session)
  const prompt = chat.config.compactPrompt?.trim()
    ? chat.config.compactPrompt
    : DEFAULT_COMPACT_PROMPT
  emit({ type: 'compaction', sessionId: session.id, state: 'running', text: '' })
  dbg('compact', session.id.slice(0, 8), 'msgs', history.length)
  const t0 = Date.now()
  try {
    let acc = newAccumulator()
    let toolChoiceNone = false
    let emptyRetries = 0
    /** Busca nativa recusada nesta compactação → as próximas tentativas vão na versão local. */
    let toolMode: ToolSearchMode | undefined
    let usedMode: ToolSearchMode = 'local'
    for (let i = 0; i < COMPACTION_MODES.length;) {
      let req: BuiltRequest
      try {
        req = buildCompactionRequest(chat, session, history, provider, prompt, {
          mode: COMPACTION_MODES[i],
          window,
          toolChoiceNone,
          ...(toolMode ? { toolMode } : {})
        })
      } catch (e) {
        return { kind: 'error', error: errMsg(e) }
      }
      usedMode = req.toolSearch?.mode ?? 'local'
      acc = newAccumulator()
      const cur = acc
      const tick = throttle(
        () =>
          emit({ type: 'compaction', sessionId: session.id, state: 'running', text: cur.content }),
        60
      )
      try {
        await streamChat(req, signal, acc, tick.call)
      } catch (e) {
        tick.cancel()
        if (signal.aborted) return { kind: 'aborted' }
        const error = errMsg(e)
        if (
          !toolMode &&
          isNativeMode(usedMode) &&
          e instanceof LlmHttpError &&
          isNativeRejection(e.status, e.message)
        ) {
          toolMode = 'local'
          continue
        }
        if (isContextLengthError(error) && i < COMPACTION_MODES.length - 1) {
          i++
          continue
        }
        // sem crédito / limite de uso (1.23.0): a mensagem de erro leva a falha classificada
        return { kind: 'error', error, ...failureInfo(e, provider, session.model) }
      }
      tick.cancel()
      if (!acc.content.trim()) {
        // 1ª: tool_choice 'none' (o modelo tentou chamar tool); 2ª: só repete (alguns provedores
        // devolvem conteúdo vazio de forma intermitente); depois desiste com o diagnóstico.
        if (!toolChoiceNone) {
          toolChoiceNone = true
          continue
        }
        if (emptyRetries < 1) {
          emptyRetries++
          continue
        }
        const why = [
          acc.finishReason ? `finish_reason=${acc.finishReason}` : '',
          acc.reasoning.trim() ? `só raciocínio (${acc.reasoning.length} caracteres)` : '',
          acc.toolCalls.length ? `tentou chamar ${acc.toolCalls.length} tool(s)` : ''
        ]
          .filter(Boolean)
          .join(', ')
        return {
          kind: 'error',
          error: `o modelo não retornou um resumo${why ? ` (${why})` : ''}.`
        }
      }
      break
    }
    if (signal.aborted) return { kind: 'aborted' }
    const summary = cleanSummary(acc.content)
    const m = compactionMeta(
      chat,
      session,
      history,
      summary,
      acc.usage?.completionTokens,
      undefined,
      usedMode
    )
    const meta: MessageMeta = {
      synthetic: true,
      kind: 'compaction',
      summaryOf: m.summaryOf,
      compactedCount: m.compactedCount,
      contextEstimate: m.contextEstimate,
      ...modelMeta(provider, acc.model, session.model),
      durationMs: Date.now() - t0
    }
    const before = contextUsage(history)
    if (before) meta.usageBefore = before.used
    if (acc.usage) meta.compactUsage = acc.usage
    if (m.insertBeforeSeq != null) {
      // mensagens do usuário ainda sem resposta ficam depois da fronteira (intactas)
      if (shuttingDown) throw new Error('Aplicativo encerrando.')
      const r = messagesRepo.insertAt(
        session.id,
        m.insertBeforeSeq,
        { role: 'user', content: m.text },
        meta
      )
      for (const x of r.shifted) emit({ type: 'message-updated', message: x })
      emit({ type: 'message-added', message: r.message })
      // ramo: a seleção que apontava para a 1ª pendente passou para a fronteira
      if (r.selChanged) {
        const s = sessionsRepo.get(session.id)
        if (s) emit({ type: 'session-updated', session: s })
      }
      chatsRepo.touch(session.chatId)
    } else append(session.id, { role: 'user', content: m.text }, meta)
    // memória: o índice congelado é renovado no próximo request; extração automática (se ligada)
    void afterCompaction(session.id)
    return { kind: 'ok' }
  } finally {
    emit({ type: 'compaction', sessionId: session.id, state: null })
  }
}

/**
 * Parada manual que pode gravar o marcador da interrupção (@shared/interrupted): não numa
 * parada "quieta" (`st.quiet`), num loop só de compactação nem num regenerate que ainda não gravou
 * nada (a parada volta à versão que já existia — `clearPendingBranch`).
 */
function canMarkInterrupt(st: RunState): boolean {
  if (st.quiet || st.compactOnly || shuttingDown) return false
  const s = sessionsRepo.get(st.sessionId)
  return !!s && !hasPendingBranch(s.branchSel)
}

/**
 * Parada manual no meio do turno sem nada gravado que a registre (pensando — num motor de
 * assinatura —, entre uma chamada e outra, compactando): o marcador (`kind: 'interrupt-notice'`,
 * §4.3.8), para a request seguinte levar o aviso ao modelo (@shared/interrupted →
 * `needsInterruptMark`).
 */
function markInterrupted(st: RunState): void {
  if (!canMarkInterrupt(st)) return
  const sent = activeHistory(messagesRepo.path(st.sessionId)).filter((m) => !isDisplayOnly(m.meta))
  if (!needsInterruptMark(sent)) return
  append(st.sessionId, interruptMarkerMessage(), { ...INTERRUPT_MARKER_META })
}

/**
 * Abort (Parar/⚡) em qualquer ponto do loop: injeta forçados e continua, ou encerra. `mark` =
 * registra a parada no histórico (`markInterrupted`); false no card de falha de conexão cancelado
 * (o turno terminou como erro, não foi cortado).
 */
function onAborted(st: RunState, partial: string, mark = true): 'continue' | LoopOutcome {
  repairTail(st.sessionId)
  if (mark) markInterrupted(st)
  if (!st.stopRequested && st.forced.length && sessionsRepo.get(st.sessionId)) {
    st.controller = new AbortController()
    st.compactOnly = false
    // ⚡ durante aprovação/questionário: a sessão volta a 'running'
    setStatus(st.sessionId, 'running')
    for (const f of st.forced.splice(0)) {
      const s = sessionsRepo.get(st.sessionId)
      if (s) appendUser(s, f.text, { kind: 'forced', ...f.meta }, f.attachments, f.skillParts)
    }
    return 'continue'
  }
  finish(st, st.depth === 0 ? 'idle' : 'interrupted')
  return { kind: 'aborted', partial }
}

async function runLoop(st: RunState): Promise<LoopOutcome> {
  let lastText = ''
  // subagente isolado num worktree (1.25.0): a cópia precisa existir antes do turno — removida
  // (aplicada, descartada, sem mudanças) e o subagente foi retomado → refeita do estado ATUAL
  while (hasWorktree(st.sessionId)) {
    const wt = await ensureWorktree(st.sessionId, st.controller.signal)
    if (!('error' in wt)) break
    if (!st.controller.signal.aborted) {
      appendError(st.sessionId, wt.error)
      finish(st, 'error')
      emit({ type: 'error', sessionId: st.sessionId, error: wt.error })
      return { kind: 'error', error: wt.error }
    }
    const r = onAborted(st, '')
    if (r !== 'continue') return r
  }
  for (;;) {
    // ---- compactação no limite de passo (pedida, agendada ou automática) ----
    if (!st.compact && !st.autoCompactTried && (await shouldAutoCompact(st)))
      st.compact = { reason: 'auto' }
    if (st.compact) {
      const req = st.compact
      st.compact = null
      if (req.reason === 'auto') st.autoCompactTried = true
      const signal = st.controller.signal
      let cr: CompactionResult
      try {
        cr = await runCompaction(st, signal)
      } catch (e) {
        cr = signal.aborted ? { kind: 'aborted' } : { kind: 'error', error: errMsg(e) }
      }
      if (shuttingDown) {
        if (runs.get(st.sessionId) === st) runs.delete(st.sessionId)
        return { kind: 'aborted', partial: '' }
      }
      if (signal.aborted || cr.kind === 'aborted') {
        const r = onAborted(st, '')
        if (r === 'continue') continue
        return r
      }
      if (cr.kind === 'error') {
        const error = `Falha ao compactar: ${cr.error}`
        appendError(st.sessionId, error, cr.failure)
        emit({ type: 'error', sessionId: st.sessionId, error })
        // motor cortado no meio do turno: sem mensagem nova (fila) não há como retomar o CLI depois
        // de um resultado de tool — o turno termina com o erro (o histórico já está consistente)
        if (st.compactOnly || (req.afterCut && !hasQueued(st.sessionId))) {
          finish(st, 'error')
          return { kind: 'error', error, ...(cr.failure ? { failure: cr.failure } : {}) }
        }
      }
      if (st.compactOnly) {
        st.compactOnly = false
        const more =
          (req.retry && cr.kind !== 'error') || st.forced.length > 0 || hasQueued(st.sessionId)
        if (!more) {
          finish(st, st.depth === 0 ? 'idle' : 'done')
          return { kind: 'final', text: lastText }
        }
        for (const f of st.forced.splice(0)) {
          const s = sessionsRepo.get(st.sessionId)
          if (s) appendUser(s, f.text, { kind: 'forced', ...f.meta }, f.attachments, f.skillParts)
        }
      }
    }

    for (const q of drainQueue(st.sessionId)) {
      const s = sessionsRepo.get(st.sessionId)
      if (s) appendUser(s, q.text, { kind: 'queued', ...q.meta }, q.attachments, q.skillParts)
    }
    const signal = st.controller.signal
    let res: StepResult
    try {
      res = await step(st, signal)
    } catch (e) {
      res = signal.aborted ? { kind: 'aborted', partial: '' } : { kind: 'error', error: errMsg(e) }
    }

    if (shuttingDown) {
      if (runs.get(st.sessionId) === st) runs.delete(st.sessionId)
      return { kind: 'aborted', partial: '' }
    }
    // Card "Falha de conexão" cancelado: o turno termina como erro (como antes). Via ⚡, depois do
    // erro entra a mensagem forçada e o loop continua; Parar/botão Cancelar → status 'error'.
    if (res.kind === 'error' && res.networkCancelled) {
      repairTail(st.sessionId)
      appendError(st.sessionId, res.error)
      emit({ type: 'error', sessionId: st.sessionId, error: res.error })
      if (signal.aborted && !st.stopRequested && st.forced.length) {
        const r = onAborted(st, '', false)
        if (r === 'continue') continue
        return r
      }
      finish(st, 'error')
      return { kind: 'error', error: res.error, userCancelled: true }
    }
    if (signal.aborted || res.kind === 'aborted') {
      const r = onAborted(st, res.kind === 'aborted' ? res.partial : lastText)
      if (r === 'continue') continue
      return r
    }

    if (res.kind === 'error') {
      // Contexto estourado: compacta e tenta de novo (subsessões sempre; principal com autoCompact).
      if (isContextLengthError(res.error) && !st.autoCompactTried) {
        const chat = chatsRepo.get(st.chatId)
        if (chat && autoCompactAllowed(chat, st.depth)) {
          st.compact = { reason: 'auto' }
          continue
        }
      }
      repairTail(st.sessionId)
      appendError(st.sessionId, res.error, res.failure)
      finish(st, 'error')
      emit({ type: 'error', sessionId: st.sessionId, error: res.error })
      return { kind: 'error', error: res.error, ...(res.failure ? { failure: res.failure } : {}) }
    }

    st.autoCompactTried = false // houve chamada bem-sucedida (usage nova)
    if (res.kind === 'continue') continue

    lastText = res.text
    // Compactação agendada durante o último passo: roda agora e encerra o turno (salvo fila/⚡).
    if (st.compact) {
      st.compactOnly = true
      continue
    }
    // Fim de turno: anexa forçados/fila e continua; senão encerra (checagem + finish síncronos).
    if (st.forced.length) {
      for (const f of st.forced.splice(0)) {
        const s = sessionsRepo.get(st.sessionId)
        if (s) appendUser(s, f.text, { kind: 'forced', ...f.meta }, f.attachments, f.skillParts)
      }
      continue
    }
    if (hasQueued(st.sessionId)) continue
    // Subagente com filhos em segundo plano pendentes: dorme até os callbacks; só reporta ao pai
    // quando encerrar um turno sem filhos pendentes.
    if (st.depth > 0 && reports.pending(st.sessionId).length) {
      const aborted = await sleepWhilePending(st)
      if (shuttingDown) {
        if (runs.get(st.sessionId) === st) runs.delete(st.sessionId)
        return { kind: 'aborted', partial: '' }
      }
      if (aborted) {
        const r = onAborted(st, res.text)
        if (r === 'continue') continue
        return r
      }
      if (hasQueued(st.sessionId)) continue
    }
    finish(st, st.depth === 0 ? 'idle' : 'done')
    return { kind: 'final', text: res.text }
  }
}

/** `{ reasoningMs }` da resposta (vazio sem raciocínio medido). */
/**
 * Custo de uma resposta da Messages API do OpenRouter cujo stream não trouxe `usage.cost`: GET
 * /generation (grátis) em segundo plano e atualiza o meta da mensagem (nunca lança).
 */
async function fillGenerationCost(
  provider: Provider,
  messageId: string,
  genId: string
): Promise<void> {
  try {
    const cost = await fetchGenerationCost(
      provider.baseUrl,
      adapterFor(providerKind(provider)).getHeaders(provider),
      genId
    )
    if (cost == null || shuttingDown) return
    const m = messagesRepo.get(messageId)
    if (!m?.meta.usage || m.meta.usage.cost != null) return
    const updated = messagesRepo.update(m.id, m.message, {
      ...m.meta,
      usage: { ...m.meta.usage, cost }
    })
    emit({ type: 'message-updated', message: updated })
  } catch (e) {
    console.error('[clearchat] custo pelo /generation', e)
  }
}

function withReasoningMs(acc: StreamAccumulator): Pick<MessageMeta, 'reasoningMs'> {
  const ms = reasoningDuration(acc, Date.now())
  return ms != null ? { reasoningMs: ms } : {}
}

/**
 * `model` (o que o provedor respondeu, senão o pedido) + `modelName` (protocolo 1.21.0, §4.3.8) da
 * resposta, pelo provedor que de fato atendeu (o da chamada de voz, se ela trocou o modelo) e com o
 * modelo pedido como fallback do nome. Sem nome aqui, `messagesRepo` ainda tenta pelo da sessão.
 * `providerName` = o nome desse provedor (o separador "Agora: …" da tela — @shared/models).
 */
function modelMeta(
  provider: Provider | null,
  responded: string | undefined,
  requested: string
): Pick<MessageMeta, 'model' | 'modelName' | 'providerName'> {
  const model = responded ?? requested
  const name = modelNameNow(provider, model, requested)
  const providerName = providerNameFor(provider?.name)
  if (model !== requested) rememberRequested(providerName, model, requested)
  return {
    model,
    ...(name ? { modelName: name } : {}),
    ...(providerName ? { providerName } : {})
  }
}

/**
 * Id PEDIDO por (provedor, id respondido) — só memória (protocolo 1.23.0, aviso de troca): o `model`
 * gravado é o que o provedor respondeu (apelido resolvido, snapshot datado) e o aviso da chamada em
 * curso só conhece o pedido; com isto o texto do aviso é o mesmo antes e depois de a resposta ser
 * gravada (o prefixo do cache não muda) e a comparação da chamada em curso usa o id pedido. Depois
 * de reiniciar o app, até a 1ª resposta de cada modelo, vale o gravado.
 */
const requestedIds = new Map<string, string>()
const requestedKey = (provider: string | undefined, responded: string): string =>
  `${provider ?? ''}\u0000${responded}`
function rememberRequested(
  provider: string | undefined,
  responded: string,
  requested: string
): void {
  if (requestedIds.size > 500) requestedIds.clear()
  requestedIds.set(requestedKey(provider, responded), requested)
}
setRequestedIdSource((p) =>
  p.model ? requestedIds.get(requestedKey(p.providerName, p.model)) : undefined
)

/**
 * Falha classificada de uma chamada (protocolo 1.23.0, §4.3.8): sem crédito na conta do provedor ou
 * limite de uso da assinatura, com o par da chamada que falhou (vai na mensagem de erro — o aviso da
 * próxima request e a frase curta da tela saem dela). A classificação vem do erro (`LlmHttpError`
 * já classificado pelo corpo cru; o erro do stream do ChatGPT) ou do texto (motores de assinatura);
 * sem a hora de volta no texto, a cota conhecida da assinatura completa (sem ler — `engineQuotaPeek`/
 * `chatgptQuota`). Vazio = outro erro.
 */
function failureInfo(e: unknown, provider: Provider, requested: string): { failure?: FailureInfo } {
  try {
    const kind = providerKind(provider)
    let f =
      e instanceof LlmHttpError && e.failure
        ? e.failure
        : e instanceof ChatgptStreamError
          ? e.limit === 'usage'
            ? { kind: 'limit' as const, ...(e.info.resetsAt ? { resetsAt: e.info.resetsAt } : {}) }
            : null
          : classifyProviderFailure({
              kind,
              status: e instanceof LlmHttpError ? e.status : undefined,
              text: typeof e === 'string' ? e : errMsg(e)
            })
    if (!f) return {}
    if (f.kind === 'limit') {
      const q =
        kind === 'chatgpt'
          ? chatgptQuota(provider.id)
          : kind === 'claude-code' || kind === 'antigravity'
            ? engineQuotaPeek(kind)
            : null
      f = withQuotaHint(f, q?.windows)
    }
    // a última falha de cada provedor (setting local) — o `list_models` mostra enquanto ainda vale
    providerStatus.noteFailure(provider.id, f, requested)
    return { failure: { failure: f, ...modelMeta(provider, undefined, requested) } }
  } catch (err) {
    console.error('[clearchat] classificar falha', err)
    return {}
  }
}

/** O resultado de uma tool no histórico (logo depois da mensagem do assistente, na ordem). */
function appendToolOutcome(session: Session, call: ToolCall, r: ToolOutcome): void {
  const tmeta: MessageMeta = { toolStatus: r.status, durationMs: r.durationMs }
  if (r.subSessionId) tmeta.subSessionId = r.subSessionId
  if (r.shellCwd) tmeta.shellCwd = r.shellCwd
  if (r.targetChatId) tmeta.targetChatId = r.targetChatId
  if (r.background) tmeta.background = true
  if (r.smartApprove) tmeta.smartApprove = r.smartApprove
  if (r.smartOverride) tmeta.smartOverride = true
  if (r.approval) tmeta.approval = r.approval
  if (r.askUser) tmeta.askUser = r.askUser
  if (r.memoryChanges?.length) tmeta.memoryChanges = r.memoryChanges
  if (r.presentFiles) tmeta.presentFiles = r.presentFiles
  if (r.status === 'cancelled') {
    tmeta.synthetic = true
    tmeta.kind = 'tool-cancelled'
  }
  append(
    session.id,
    { role: 'tool', tool_call_id: call.id, content: r.parts?.length ? r.parts : r.content },
    tmeta
  )
}

/**
 * A chamada pode rodar antes do fim da resposta (@shared/earlyTools): tool só de leitura, disponível
 * na sessão, que roda SEM perguntar (a mesma rota de aprovação da execução — nem juiz nem card);
 * conector (MCP) nunca.
 */
function earlyEligible(chat: Chat, session: Session, rawName: string): boolean {
  const name = (TOOL_ALIASES[rawName] ?? rawName) as ToolName
  if (!EARLY_TOOLS.has(name)) return false
  const call = voiceCallContextFor(chat, session)
  const gateChat = call ? applyVoiceCallChat(chat, call) : chat
  if (mcpEntryFor(gateChat, session, name)) return false
  if (!availableTools(gateChat, session).includes(name)) return false
  return approvalRoute(chat.config, getApprovalSettings().modes, name).kind === 'run'
}

async function step(st: RunState, signal: AbortSignal): Promise<StepResult> {
  const session = sessionsRepo.get(st.sessionId)
  if (!session) return { kind: 'error', error: 'Sessão não encontrada (chat apagado?).' }
  const chat = chatFor(session)
  if (!chat) return { kind: 'error', error: 'Chat não encontrado.' }
  // Chamada de voz ativa: os overrides do turno (modelo/params, tools, voicePrompt) valem só nas
  // requests/tools deste turno — o chat salvo e o histórico não mudam (SPEC → "Chamada de voz").
  const call = voiceCallContextFor(chat, session)
  const reqSession = call?.model ? { ...session, model: call.model.model } : session
  let provider: Provider | null
  if (call?.model) {
    provider = providersRepo.get(call.model.providerId)
    if (!provider)
      return {
        kind: 'error',
        error: `Provider "${call.model.providerId}" da chamada de voz não está configurado.`
      }
  } else {
    provider = providerFor(chat, session)
  }
  if (!provider) return { kind: 'error', error: 'Nenhum provider configurado para este chat.' }
  if (!reqSession.model)
    return { kind: 'error', error: 'Nenhum modelo selecionado para este chat.' }
  // turno de voz: o raciocínio do modelo da chamada sai/fica mínimo salvo se os params da chamada
  // o definem (precisa do tipo do provedor e do /models — SPEC → "Chamada de voz → raciocínio")
  const reqChat = call
    ? applyVoiceCallChat(chat, call, {
        kind: providerKind(provider),
        info: modelInfoFor(provider.id, reqSession.model)
      })
    : chat

  // conectores (MCP): abre as conexões dos servidores ligados que ainda não estão abertas (a lista
  // de tools da request vem delas; o que não conectar a tempo vai com a lista do cadastro)
  if (mcpActive(reqChat, session)) await mcpSourceFor().prepare(reqChat)
  if (signal.aborted) return { kind: 'error', error: 'Cancelado.' }
  const history = messagesRepo.path(session.id)
  // memória: o índice vai congelado por sessão (snapshot no 1º request; ver memory/service.ts)
  if (session.depth === 0) ensureSnapshot(chat, session)
  // busca nativa de tools (1.12.0): mensagens cujo `native` o provedor já recusou nesta sessão
  const noReplay = (): BuildOptions =>
    noReplayIds.has(session.id) ? { noReplay: noReplayIds.get(session.id) } : {}
  const build = (o: BuildOptions = {}): BuiltRequest =>
    buildRequest(reqChat, reqSession, messagesRepo.path(session.id), provider, undefined, {
      ...noReplay(),
      ...o
    })
  let req: BuiltRequest
  try {
    req = buildRequest(reqChat, reqSession, history, provider, undefined, noReplay())
  } catch (e) {
    return { kind: 'error', error: errMsg(e) }
  }
  // motor de assinatura (Claude Code): o turno inteiro vai pelo CLI — o loop do modelo é dele; as
  // tools voltam para cá pela ponte MCP (executeTool: aprovação, Smart-Approve, cards)
  const pk = providerKind(provider)
  if (pk === 'claude-code' || pk === 'antigravity')
    return engineStep(st, signal, { session, chat, provider, reqSession, req, history, kind: pk })
  /** Queda da busca nativa nesta chamada (o modo nativo recusado e por quê). */
  let fallback = null as { from: 'native-anthropic' | 'native-openrouter'; reason: string } | null

  dbg('step', session.id.slice(0, 8), 'model', reqSession.model, 'msgs', history.length)
  let acc = newAccumulator()
  // execução antecipada (@shared/earlyTools): tool só de leitura que roda sem perguntar começa
  // assim que a chamada fecha no stream, enquanto o modelo continua; o resultado entra no histórico
  // no fim, na ordem (e o card mostra "pronta" até lá)
  const newEarly = (): EarlyToolQueue<ToolOutcome> =>
    new EarlyToolQueue<ToolOutcome>({
      eligible: (c) => earlyEligible(chat, session, c.name),
      run: async (c) => {
        const r = await executeTool(st, session, c.id, c.name, c.arguments, signal)
        if (!signal.aborted)
          emit({
            type: 'tool-running',
            sessionId: session.id,
            toolCallId: c.id,
            running: false,
            early: true
          })
        return r
      }
    })
  let early = newEarly()
  /** Resposta descartada/recusada/cancelada: os resultados antecipados não valem (só leitura). */
  const dropEarly = (): void => {
    const old = early
    if (!old.startedIds.length) return
    old.discard()
    early = newEarly()
    void old.settle().then(() => {
      for (const id of old.startedIds)
        emit({ type: 'tool-running', sessionId: session.id, toolCallId: id, running: false })
    })
  }
  const draft = throttle(
    () => emit({ type: 'draft', sessionId: session.id, draft: accToDraft(acc) }),
    40
  )
  let t0 = Date.now()
  let first = true
  // Falha de REDE → card "Tentar de novo / Cancelar" (sessão 'awaiting_retry'); o parcial é
  // descartado e a chamada refeita do zero (request reconstruída do histórico, que não mudou).
  const stream = async (): Promise<void> => {
    // relógio do raciocínio (meta.reasoningMs e o "Pensando… N s" do rascunho)
    await streamChat(req, signal, acc, () => {
      markReasoning(acc, Date.now())
      draft.call()
      early.offer(acc.toolCalls)
    })
  }
  /** Refaz a chamada com outra request (o parcial é descartado — nada foi persistido). */
  const redo = async (next: BuiltRequest): Promise<void> => {
    draft.cancel()
    emit({ type: 'draft', sessionId: session.id, draft: null })
    req = next
    dropEarly()
    acc = newAccumulator()
    t0 = Date.now()
    await stream()
  }
  const r = await callWithNetworkRetry({
    signal,
    attempt: async () => {
      if (!first) {
        req = build(fallback ? { modeOverride: 'local' } : {})
        dropEarly()
        acc = newAccumulator()
        t0 = Date.now()
      }
      first = false
      try {
        await stream()
      } catch (e) {
        // Busca nativa recusada pelo provedor (1.12.0, §4.3.6 "Queda"): uma repetição sem o
        // reenvio dos blocos nativos (se houve) e, se ainda recusar, UMA na versão local. A falha
        // só é lembrada (24 h, local) se a versão local der certo; erro que também acontece na
        // local é do pedido, não da busca nativa.
        const ts = req.toolSearch
        if (
          signal.aborted ||
          !ts ||
          !isNativeMode(ts.mode) ||
          !(e instanceof LlmHttpError) ||
          !isNativeRejection(e.status, e.message)
        )
          throw e
        const nativeMode = ts.mode
        let nativeErr: LlmHttpError = e
        if (ts.replayed > 0) {
          try {
            await redo(build({ replay: false }))
            // o reenvio era o problema: esses blocos não vão mais nesta sessão
            const ids = noReplayIds.get(session.id) ?? new Set<string>()
            for (const m of messagesRepo.path(session.id))
              if (m.message.role === 'assistant' && m.message.native) ids.add(m.id)
            noReplayIds.set(session.id, ids)
            return
          } catch (e2) {
            if (
              signal.aborted ||
              !(e2 instanceof LlmHttpError) ||
              !isNativeRejection(e2.status, e2.message)
            )
              throw e2
            nativeErr = e2
          }
        }
        await redo(build({ modeOverride: 'local' }))
        const short = nativeErr.message.replace(/^Erro HTTP /, 'HTTP ').slice(0, 200)
        fallback = { from: nativeMode, reason: `a busca nativa foi recusada: ${short}` }
        try {
          markToolSearchFailure(provider.id, reqSession.model, nativeMode, short)
        } catch (err) {
          console.error('[clearchat] toolSearchCaps', err)
        }
      }
    },
    isNetwork: isConnectionFailure,
    onDiscard: () => {
      draft.cancel()
      emit({ type: 'draft', sessionId: session.id, draft: null })
      dropEarly()
      acc = newAccumulator()
    },
    ask: (e) => awaitRetryDecision(st, session, chat, provider, e, signal)
  })
  if (r.kind !== 'ok') {
    draft.cancel()
    emit({ type: 'draft', sessionId: session.id, draft: null })
    dropEarly()
    dbg('stream fail', session.id.slice(0, 8), r.kind === 'error' ? errMsg(r.error) : 'aborted')
    // card de falha de conexão cancelado (botão, Parar ou ⚡): nada parcial a salvar (já descartado)
    if (r.kind === 'error' && r.network)
      return { kind: 'error', error: errMsg(r.error), networkCancelled: true }
    if (r.kind === 'aborted' || signal.aborted) {
      if (acc.content.trim()) {
        append(
          session.id,
          {
            role: 'assistant',
            content: acc.content,
            ...(acc.reasoning.trim() ? { reasoning: acc.reasoning } : {})
          },
          {
            interrupted: true,
            ...modelMeta(provider, acc.model, reqSession.model),
            durationMs: Date.now() - t0,
            ...withReasoningMs(acc),
            ...voiceReplyMeta(chat, session, acc.content, true)
          }
        )
      } else if (canMarkInterrupt(st)) {
        // parou pensando (antes de qualquer texto): o marcador (§4.3.8) — a tela mostra só
        // "Interrompida pelo usuário" e o raciocínio, se houve; a request seguinte leva o aviso ao
        // modelo (@shared/interrupted); ele mesmo nunca vai como mensagem
        append(session.id, interruptMarkerMessage(acc.reasoning), {
          ...INTERRUPT_MARKER_META,
          ...modelMeta(provider, acc.model, reqSession.model),
          durationMs: Date.now() - t0,
          ...withReasoningMs(acc),
          ...voiceReplyMeta(chat, session, '', true)
        })
      }
      return { kind: 'aborted', partial: acc.content }
    }
    return {
      kind: 'error',
      error: errMsg(r.error),
      ...failureInfo(r.error, provider, reqSession.model)
    }
  }
  draft.cancel()
  emit({ type: 'draft', sessionId: session.id, draft: null })
  providerStatus.noteOk(provider.id) // a resposta chegou: a falha anterior deste provedor não vale mais
  dbg(
    'stream ok',
    session.id.slice(0, 8),
    Date.now() - t0,
    'ms',
    acc.finishReason,
    'tool_calls',
    acc.toolCalls.length
  )

  const calls: ToolCall[] = finalizeToolCalls(acc).map((t) => ({
    id: t.id,
    type: 'function',
    function: { name: t.name, arguments: t.arguments }
  }))
  // busca nativa (1.12.0, §4.3.8): os blocos da resposta (sem pensamento) só quando vieram blocos
  // de ferramenta do servidor — reenviados no próximo request ao mesmo provedor/modelo
  const ts = req.toolSearch
  const kind = providerKind(provider)
  const native =
    ts && isNativeMode(ts.mode) && (kind === 'anthropic' || kind === 'openrouter')
      ? nativeTurnFrom(acc.blocks, { providerId: provider.id, kind, model: reqSession.model })
      : null
  const assistant: ApiMessage = {
    role: 'assistant',
    content: acc.content ? acc.content : calls.length ? null : '',
    ...(calls.length ? { tool_calls: calls } : {}),
    ...(acc.reasoning.trim() ? { reasoning: acc.reasoning } : {}),
    ...(native ? { native } : {})
  }
  const meta: MessageMeta = {
    ...modelMeta(provider, acc.model, reqSession.model),
    durationMs: Date.now() - t0,
    ...withReasoningMs(acc)
  }
  if (acc.usage) meta.usage = acc.usage
  if (ts && ts.mode !== 'off') {
    meta.toolSearch = fallback
      ? { mode: 'local', fallbackFrom: fallback.from, reason: fallback.reason }
      : { mode: ts.mode, ...(ts.reason ? { reason: ts.reason } : {}) }
  }
  if (ts) toolModes.set(session.id, ts.mode)
  Object.assign(meta, voiceReplyMeta(chat, session, acc.content))
  const saved = append(session.id, assistant, meta)
  // Messages API do OpenRouter sem `usage.cost` no stream: o custo vem do GET /generation (grátis)
  if (
    req.api === 'messages' &&
    kind === 'openrouter' &&
    acc.generationId &&
    meta.usage &&
    meta.usage.cost == null
  )
    void fillGenerationCost(provider, saved.id, acc.generationId)

  // resposta cortada pelo limite de tokens ou interrompida por recusa: as tool calls dela podem ter
  // parado no meio dos argumentos (com `eager_input_streaming` o servidor não os confere) — nenhuma
  // roda; cada uma ganha o resultado de erro (o histórico continua válido). Corte por max_tokens: o
  // erro volta ao modelo e o turno segue (ele refaz em partes menores — um subagente que parasse
  // aqui entregaria ao pai só o texto de antes da chamada); MAX_LENGTH_CUTS seguidos → termina.
  // Recusa: termina.
  if (calls.length && (acc.finishReason === 'length' || acc.finishReason === 'content_filter')) {
    const cut = acc.finishReason === 'length'
    const cuts = cut ? (st.lengthCuts ?? 0) + 1 : 0
    const retry = cut && cuts <= MAX_LENGTH_CUTS
    const why = !cut
      ? 'o provedor interrompeu a resposta (recusa) — as chamadas de ferramenta dela não rodam'
      : retry
        ? 'a resposta do modelo foi cortada pelo limite de tokens de saída (max_tokens) no meio dos argumentos — nada rodou. Refaça em partes menores (ex.: um arquivo grande em pedaços: crie com o começo e acrescente o resto em chamadas seguintes)'
        : `a resposta do modelo foi cortada pelo limite de tokens de saída (max_tokens) ${cuts} vezes seguidas — os argumentos podem estar incompletos; aumente max_tokens ou peça de novo`
    // recusa: nada da resposta vale (as antecipadas, só de leitura, são descartadas); corte: as
    // chamadas que fecharam e já rodaram antes do corte ficam com o resultado delas
    if (!cut) dropEarly()
    for (const c of calls) {
      const pre = cut ? early.take(c.id) : null
      if (pre) {
        appendToolOutcome(session, c, await pre)
        emit({ type: 'tool-running', sessionId: session.id, toolCallId: c.id, running: false })
        continue
      }
      append(
        session.id,
        { role: 'tool', tool_call_id: c.id, content: `Erro: não executada: ${why}.` },
        { toolStatus: 'error', durationMs: 0 }
      )
    }
    st.pauseTurns = 0
    st.lengthCuts = retry ? cuts : 0
    if (retry) return { kind: 'continue' }
    return { kind: 'final', text: acc.content }
  }
  st.lengthCuts = 0

  // busca do servidor pausada (`pause_turn`): pede de novo, sem mensagem nova do usuário — o
  // provedor retoma do `server_tool_use` no fim do turno (máx. MAX_PAUSE_TURNS seguidos)
  if (acc.finishReason === 'pause_turn' && !calls.length) {
    st.pauseTurns = (st.pauseTurns ?? 0) + 1
    if (st.pauseTurns <= MAX_PAUSE_TURNS) return { kind: 'continue' }
  }
  st.pauseTurns = 0

  // ---- tools nativas ----
  if (calls.length) {
    /** `end_call` rodou: o turno termina aqui (sem nova chamada ao modelo — a chamada vai cair). */
    let hungUp = false
    for (const call of calls) {
      if (signal.aborted) break
      // começou durante o stream (só leitura, sem perguntar): o resultado dela, sem rodar de novo
      const pre = early.take(call.id)
      const r = pre
        ? await pre
        : await executeTool(
            st,
            session,
            call.id,
            call.function.name,
            call.function.arguments,
            signal
          )
      appendToolOutcome(session, call, r)
      // o card sai do "pronta" (o resultado está no histórico)
      if (pre)
        emit({ type: 'tool-running', sessionId: session.id, toolCallId: call.id, running: false })
      if (call.function.name === 'end_call' && r.status === 'ok') hungUp = true
      if (r.status === 'cancelled' && signal.aborted) break
    }
    if (signal.aborted) {
      dropEarly()
      return { kind: 'aborted', partial: '' }
    }
    if (hungUp) return { kind: 'final', text: acc.content }
    return { kind: 'continue' }
  }

  // ---- modo texto (sem tools nativas) ----
  if (
    !reqChat.config.nativeTools &&
    availableTools(reqChat, session, history).length &&
    acc.content
  ) {
    // a `search_tool` (tools compactadas) também vale no fallback do JSON sem as tags
    const known: string[] = availableTools(reqChat, session, history)
    if (toolsPlan(reqChat, session, history).compacted.length) known.push(SEARCH_TOOL)
    const parsed = parseTextToolCalls(acc.content, known)
    if (parsed.length) {
      const parts: string[] = []
      // read_file de imagem/PDF no modo texto: os parts vão na própria mensagem user sintética
      const media: ContentPart[] = []
      let subSessionId: string | undefined
      for (let i = 0; i < parsed.length; i++) {
        const p = parsed[i]
        if (signal.aborted) {
          parts.push(formatTextToolResult(p.name, CANCELLED_TEXT))
          continue
        }
        if (p.error) {
          parts.push(formatTextToolResult(p.name, `Erro: ${p.error}`))
          continue
        }
        const id = `text_${Date.now().toString(36)}_${i}`
        const r = await executeTool(st, session, id, p.name, p.args, signal)
        if (r.subSessionId) subSessionId = r.subSessionId
        parts.push(formatTextToolResult(p.name, r.content))
        if (r.parts) media.push(...r.parts.filter((x) => x._attachment))
      }
      const umeta: MessageMeta = { synthetic: true }
      if (subSessionId) umeta.subSessionId = subSessionId
      const text = parts.join('\n\n')
      append(
        session.id,
        { role: 'user', content: media.length ? [{ type: 'text', text }, ...media] : text },
        umeta
      )
      if (signal.aborted) return { kind: 'aborted', partial: '' }
      return { kind: 'continue' }
    }
  }

  return { kind: 'final', text: acc.content }
}

/**
 * Turno de um motor de assinatura (Claude Code — engines/claudeTurn.ts; Antigravity —
 * engines/antigravity.ts). Cada resposta do modelo vira uma mensagem do assistente (como num passo
 * normal) e cada tool roda aqui pela ponte; no fim, o cursor guarda a sessão nativa para o próximo
 * turno retomá-la — só se o turno terminou bem. Erro/cancelamento: o cursor sai e o próximo turno
 * reimporta o histórico.
 */
async function engineStep(
  st: RunState,
  signal: AbortSignal,
  x: {
    session: Session
    chat: Chat
    provider: Provider
    reqSession: Session
    req: BuiltRequest
    history: StoredMessage[]
    kind: 'claude-code' | 'antigravity'
  }
): Promise<StepResult> {
  const { session, chat, req, kind } = x
  // as tools da ponte rodam no modo DESTA request (a `tool_search` e o erro de argumentos das
  // compactas dependem dele) — não no da última request de API da sessão, que pode ter sido nativa
  // com outro provedor (aí a `tool_search` saía "não está disponível")
  const ts = req.toolSearch
  if (ts) toolModes.set(session.id, ts.mode)
  const cursor = engineCursors.get(session.id)
  // Antigravity: o agente (system prompt + tools) fica gravado DENTRO da conversa — prompt ou tools
  // mudaram → conversa nova (importada) com o agente atual
  const promptHash = kind === 'antigravity' ? agentHash(req.body) : undefined
  const resumable = canResume(sentMessages(x.history), cursor, kind, promptHash)
  let current: StreamAccumulator | null = null
  const draft = throttle(() => {
    if (current) emit({ type: 'draft', sessionId: session.id, draft: accToDraft(current) })
  }, 40)
  const callsById = new Map<string, ToolCall>()
  const deps = {
    signal,
    onDraft: (acc: StreamAccumulator): void => {
      current = acc
      draft.call()
    },
    onCommit: (acc: StreamAccumulator, t0: number): void => {
      current = null
      draft.cancel()
      emit({ type: 'draft', sessionId: session.id, draft: null })
      // chamada nova ao modelo (usage nova): a compactação automática volta a valer — como depois
      // de um passo bem-sucedido no runLoop (`autoCompactTried`)
      st.autoCompactTried = false
      const calls: ToolCall[] = finalizeToolCalls(acc).map((t) => ({
        id: t.id,
        type: 'function',
        function: { name: t.name, arguments: t.arguments }
      }))
      for (const c of calls) callsById.set(c.id, c)
      const assistant: ApiMessage = {
        role: 'assistant',
        content: acc.content ? acc.content : calls.length ? null : '',
        ...(calls.length ? { tool_calls: calls } : {}),
        ...(acc.reasoning.trim() ? { reasoning: acc.reasoning } : {})
      }
      const meta: MessageMeta = {
        ...modelMeta(x.provider, acc.model, x.reqSession.model),
        durationMs: Date.now() - t0,
        ...withReasoningMs(acc)
      }
      // assinatura: tokens sim, custo não (o motor só estima)
      if (acc.usage) {
        const usage = { ...acc.usage }
        delete usage.cost
        meta.usage = usage
      }
      // o modo das tools em que a resposta foi gerada (como no passo de API — §4.3.8)
      if (ts && ts.mode !== 'off')
        meta.toolSearch = { mode: ts.mode, ...(ts.reason ? { reason: ts.reason } : {}) }
      Object.assign(meta, voiceReplyMeta(chat, session, acc.content))
      append(session.id, assistant, meta)
    },
    runTool: async (id: string, name: string, args: string, sig: AbortSignal) => {
      const call = callsById.get(id) ?? {
        id,
        type: 'function' as const,
        function: { name, arguments: args }
      }
      const out = await executeTool(st, session, id, name, args, sig)
      appendToolOutcome(session, call, out)
      const content = out.parts?.length
        ? expandAttachments([{ role: 'tool', tool_call_id: id, content: out.parts }])[0].content
        : out.content
      return outcomeToMcp(content as string | ContentPart[], out.status !== 'ok')
    },
    onToolResult: (
      id: string,
      name: string,
      text: string,
      isError: boolean,
      blocks?: Record<string, unknown>[]
    ): void => {
      const call = callsById.get(id) ?? {
        id,
        type: 'function' as const,
        function: { name, arguments: '{}' }
      }
      const parts = blocks ? engineResultParts(name, blocks) : null
      appendToolOutcome(session, call, {
        content: text,
        ...(parts ? { parts } : {}),
        status: isError ? 'error' : 'ok'
      } as ToolOutcome)
    }
  }
  dbg('engine', kind, session.id.slice(0, 8), x.reqSession.model, resumable ? 'retoma' : 'importa')

  // Fila no meio do turno (Claude Code): no fim da última tool de cada resposta, as mensagens da
  // fila saem dela e vão ao CLI; entram no histórico quando ele as toma (antes da próxima chamada
  // ao modelo) e voltam à fila se ele não as tomar (erro, cancelamento).
  const inFlight = new Map<string, QueuedMessage>()
  const queueDeps = {
    takeQueued: (): EngineQueued[] => {
      const out: EngineQueued[] = []
      const history = messagesRepo.path(session.id)
      for (const q of getQueue(session.id)) {
        let content: Record<string, unknown>[] | null
        try {
          content = engineUserBlocks(chat, history, queuedAsStored(session.id, q))
        } catch {
          content = null
        }
        // na ordem: a primeira que não vai agora (só de exibição, anexo ilegível) segura as de
        // trás — todas entram no fim do turno, como antes
        if (!content || !takeQueued(q.id)) break
        inFlight.set(q.id, q)
        out.push({ id: q.id, content: content as ClaudeBlock[] })
      }
      return out
    },
    onQueuedTaken: (id: string): void => {
      const q = inFlight.get(id)
      if (!q) return
      inFlight.delete(id)
      appendUser(session, q.text, { kind: 'queued', ...q.meta }, q.attachments, q.skillParts)
    },
    onQueuedReturned: (ids: string[]): void => {
      const back = ids.map((id) => inFlight.get(id)).filter((q): q is QueuedMessage => !!q)
      for (const q of back) inFlight.delete(q.id)
      requeueFront(session.id, back)
    }
  }

  let r:
    | { kind: 'final'; text: string; sessionId: string }
    | { kind: 'error'; error: string }
    | { kind: 'aborted'; partial: string }
    | { kind: 'yielded'; sessionId: string }
  let drop: (id: string) => void
  if (kind === 'claude-code') {
    // Compactação no meio do turno (Claude Code): o turno inteiro do CLI é UM passo daqui, então a
    // agendada/automática só rodaria quando ele acabasse. No limite de passo do CLI (as tools de uma
    // resposta com o resultado gravado, antes da próxima chamada ao modelo — o ponto em que um
    // provedor de API compactaria) o turno é cortado; o runLoop compacta e chama outro engineStep
    // com o histórico compactado (a fronteira termina em "Continue o trabalho a partir daqui").
    // A janela é lida antes (já em cache pelo `shouldAutoCompact` do topo do loop): o limite decide
    // na hora, sem soltar o CLI. Sem compactação automática no chat, só a agendada corta.
    const window = autoCompactAllowed(chat, session.depth)
      ? await contextWindowFor(chat, session)
      : null
    const compactDeps = {
      cutAtBoundary: (): boolean => {
        if (signal.aborted || st.stopRequested) return false
        if (!st.compact && !st.autoCompactTried && autoCompactDueNow(st, window))
          st.compact = { reason: 'auto' }
        if (!st.compact) return false
        st.compact = { ...st.compact, afterCut: true }
        dbg('engine', 'corte para compactar', session.id.slice(0, 8), st.compact.reason)
        return true
      }
    }
    const maxTokens = req.body.max_tokens
    const rt = await claudeRuntime({
      maxOutputTokens: typeof maxTokens === 'number' ? maxTokens : undefined
    })
    if ('error' in rt) return { kind: 'error', error: rt.error }
    const problem = await claudeAccountCheck()
    if (problem) return { kind: 'error', error: problem }
    drop = (id) => dropNativeSession(rt, id)
    r = await runClaudeTurn(
      {
        bin: rt.bin,
        env: rt.env,
        cwd: rt.cwd,
        version: rt.version,
        body: req.body,
        model: x.reqSession.model,
        effort: (req.body.output_config as { effort?: string } | undefined)?.effort ?? null,
        resume: resumable ? cursor!.nativeSessionId : null,
        readDirs: req.engineRead
      },
      { ...deps, ...queueDeps, ...compactDeps, onRateLimit: noteClaudeRateLimit }
    )
    // nada some: o que ficou entre a fila e o histórico volta para a fila
    if (inFlight.size) queueDeps.onQueuedReturned([...inFlight.keys()])
  } else {
    const rt = await agyRuntime(session.id)
    if ('error' in rt) return { kind: 'error', error: rt.error }
    const problem = agyAccountProblem(rt.home)
    if (problem) return { kind: 'error', error: problem }
    drop = (id) => forgetAgyConversation(id)
    const effort = req.body.reasoning_effort
    r = await runAgyTurn(
      {
        spawn: rt.spawn,
        hostKey: session.id,
        body: req.body,
        model: x.reqSession.model,
        effort: typeof effort === 'string' ? agyThoughtLevel(effort) : null,
        resume: resumable ? cursor!.nativeSessionId : null
      },
      deps
    )
  }
  draft.cancel()
  emit({ type: 'draft', sessionId: session.id, draft: null })
  // a cota do Antigravity não vem no turno: relê (sem gastar cota) para o chip do composer
  if (kind === 'antigravity') void engineQuota('antigravity', true).catch(() => null)
  if (r.kind === 'final') {
    providerStatus.noteOk(x.provider.id)
    const path = messagesRepo.path(session.id)
    const last = path[path.length - 1]
    if (last && r.sessionId) {
      if (cursor && cursor.nativeSessionId !== r.sessionId) drop(cursor.nativeSessionId)
      engineCursors.set(session.id, {
        engine: kind,
        nativeSessionId: r.sessionId,
        lastMessageId: last.id,
        ...(promptHash ? { promptHash } : {})
      })
    }
    return { kind: 'final', text: r.text }
  }
  if (cursor) {
    engineCursors.delete(session.id)
    drop(cursor.nativeSessionId)
  }
  if (r.kind === 'yielded') {
    // cortado no limite de passo para compactar (`st.compact`): o runLoop compacta e continua; a
    // sessão nativa deste turno ficou sem os últimos resultados e não será retomada
    if (r.sessionId && r.sessionId !== cursor?.nativeSessionId) drop(r.sessionId)
    return { kind: 'continue' }
  }
  if (r.kind === 'aborted') {
    // parou no meio do texto: o parcial fica (`interrupted`), como num passo normal — a request
    // seguinte (reimportada) leva o aviso ao modelo; sem texto, `markInterrupted` grava o marcador
    const a = current as StreamAccumulator | null
    const text = a?.content ?? r.partial
    if (text.trim())
      append(
        session.id,
        {
          role: 'assistant',
          content: text,
          ...(a?.reasoning.trim() ? { reasoning: a.reasoning } : {})
        },
        {
          interrupted: true,
          ...modelMeta(x.provider, a?.model, x.reqSession.model),
          ...(a ? withReasoningMs(a) : {}),
          ...voiceReplyMeta(chat, session, text, true)
        }
      )
    return { kind: 'aborted', partial: r.partial }
  }
  return { kind: 'error', error: r.error, ...failureInfo(r.error, x.provider, x.reqSession.model) }
}

/** Item da fila como a mensagem que ele vira no histórico (para montar o conteúdo antes). */
function queuedAsStored(sessionId: string, q: QueuedMessage): StoredMessage {
  return {
    id: `queued-${q.id}`,
    sessionId,
    seq: Number.MAX_SAFE_INTEGER,
    message: {
      role: 'user',
      content: buildUserContent(q.text, q.attachments ?? [], q.skillParts ?? [])
    },
    meta: { kind: 'queued', ...q.meta },
    createdAt: q.createdAt
  }
}

/**
 * Resultado de uma tool NATIVA do motor (a Read do Claude Code) → parts do histórico: o texto como
 * veio e a mídia (imagem/PDF) salva no store de anexos — outros provedores a recebem depois como
 * se a `read_file` do ClearChat a tivesse devolvido. null = só texto.
 */
function engineResultParts(name: string, blocks: Record<string, unknown>[]): ContentPart[] | null {
  const parts: ContentPart[] = []
  let media = false
  for (const b of blocks) {
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push({ type: 'text', text: b.text })
      continue
    }
    const src = b.source as { type?: string; media_type?: string; data?: string } | undefined
    if ((b.type === 'image' || b.type === 'document') && src?.type === 'base64' && src.data) {
      try {
        const ext = (src.media_type ?? '').split('/')[1] ?? 'bin'
        const info = saveAttachment({
          name: `${name.toLowerCase()}-${Date.now().toString(36)}.${ext === 'jpeg' ? 'jpg' : ext}`,
          mime: src.media_type,
          data: Buffer.from(src.data, 'base64')
        })
        parts.push(attachmentPart(info))
        media = true
      } catch (e) {
        parts.push({ type: 'text', text: `[${b.type} não guardado: ${errMsg(e)}]` })
      }
    }
  }
  return media ? parts : null
}

/** Marca do agente de uma request do Antigravity: system prompt + tools (nome e esquema). */
function agentHash(body: Record<string, unknown>): string {
  const msgs = (Array.isArray(body.messages) ? body.messages : []) as ApiMessage[]
  const system = msgs.find((m) => m.role === 'system')
  return createHash('sha256')
    .update(JSON.stringify([AGENT_NAME, system?.content ?? '', body.tools ?? []]))
    .digest('hex')
    .slice(0, 32)
}

/** Sessão nativa substituída (reimportada): o JSONL antigo do Claude Code (e a pasta `<id>/`) sai. */
function dropNativeSession(rt: { cwd: string; env: Record<string, string> }, id: string): void {
  void Promise.resolve().then(() => removeClaudeSession(claudeProjectsDir(rt.cwd, rt.env), id))
}

/**
 * Modo Listas (commands / processes / pages): blacklist bloqueia tudo (precede), whitelist libera;
 * o resto vira UM card com todos os sub-comandos (os liberados marcados). Retorna `outcome` quando
 * a chamada NÃO deve rodar (bloqueada, negada, cancelada); senão roda com `record`.
 */
async function listsGate(
  chatId: string,
  sessionId: string,
  toolCallId: string,
  name: ToolName,
  item: ApprovalListItem,
  args: Record<string, unknown>,
  signal: AbortSignal,
  /** Modo smart: o juiz pediu sua decisão (ou não decidiu) — o card mostra o motivo. */
  smart?: SmartApproveRecord,
  /** Diretório em que o comando vai rodar (prévia dos scripts executados). */
  runDir?: string,
  /** Modo efetivo do item (registro); ausente = smart com juiz → 'smart', senão 'lists'. */
  mode?: ApprovalMode,
  /** Regras fixas (leitura sempre liberada, caminhos protegidos). */
  safety: SafetyCtx = {},
  /** Ambiente MCP: por que o card aparece mesmo com tudo na whitelist. */
  mustAsk?: MustAsk,
  /** Ambiente MCP: gravados pelo assistente e ainda não vistos (o card os lista). */
  files: string[] = []
): Promise<{
  outcome?: Omit<ToolOutcome, 'durationMs'>
  record: ApprovalRecord
  /** O que o card mostrou (com os scripts). */
  seen?: ApprovalCheck
}> {
  for (let round = 0; ; round++) {
    const ev = evaluateLists(item, args, getApprovalSettings().lists, safety)
    if (mustAsk && !ev.blocked) {
      ev.allAllowed = false
      ev.check = {
        ...ev.check,
        items: ev.check.items.map((it, i) =>
          mustAsk.at !== undefined && mustAsk.at !== i
            ? it
            : {
                ...it,
                entry: undefined,
                verdict: 'ask' as const,
                reason: it.reason ?? mustAsk.why
              }
        )
      }
    }
    const allowed = ev.check.items
      .filter((i) => i.verdict === 'allow' && i.entry)
      .map((i) => ({ text: i.text, entry: i.entry! }))
    const readOnly = ev.check.items.filter((i) => i.readOnly).map((i) => checkItemLabel(i))
    const prot = ev.check.items
      .map((i) => i.protectedPath)
      .filter(Boolean)
      .join(', ')
    const record: ApprovalRecord = {
      item,
      mode: mode ?? (smart ? 'smart' : 'lists'),
      ...(allowed.length ? { allowed } : {}),
      ...(readOnly.length ? { readOnly } : {}),
      ...(prot ? { protectedPath: prot } : {})
    }
    if (ev.blocked) {
      const { text, entry, where } = ev.blocked
      return {
        record: { ...record, blocked: { text: where ? `${text} — ${where}` : text, entry } },
        outcome: { content: blockedText(item, ev.blocked), status: 'denied' }
      }
    }
    if (ev.allAllowed) return { record }
    setStatus(sessionId, 'awaiting_approval')
    const check = runDir
      ? await fillScriptPreviews(ev.check, runDir, !!safety.external, String(args.command ?? ''))
      : ev.check
    const outcome = await requestApproval(
      {
        chatId,
        sessionId,
        toolCallId,
        toolName: name,
        args,
        check: files.length ? { ...check, files } : check,
        ...(smart ? { smartApprove: smart } : {})
      },
      signal
    )
    if (!signal.aborted) setStatus(sessionId, 'running')
    if (signal.aborted || outcome.kind === 'cancel')
      return { record, outcome: { content: CANCELLED_TEXT, status: 'cancelled' } }
    if (outcome.kind === 'reeval') {
      if (round > 50) return { record, outcome: { content: CANCELLED_TEXT, status: 'cancelled' } }
      continue
    }
    const pending = ev.check.items
      .map((it, index) => ({ it, index }))
      .filter(({ it }) => it.verdict !== 'allow')
    const decisions = new Map((outcome.items ?? []).map((d) => [d.index, d]))
    // sem decisões por item: 'allow' = sim para todos; 'deny' = não (o primeiro pendente)
    const entries: { item: ApprovalListItem; list: 'allow' | 'deny'; entry: string }[] = []
    let denied: string | undefined
    const userAllowed: string[] = []
    for (const { it, index } of pending) {
      const d = decisions.get(index)
      const allow = d ? d.allow : outcome.kind === 'allow'
      if (d?.pattern?.trim())
        entries.push({ item, list: allow ? 'allow' : 'deny', entry: d.pattern.trim() })
      if (allow) userAllowed.push(checkItemLabel(it))
      else denied ??= checkItemLabel(it)
    }
    if (entries.length) {
      try {
        addListEntries(entries)
      } catch (e) {
        dbg('approval lists', errMsg(e))
      }
    }
    if (denied !== undefined || outcome.kind === 'deny') {
      const text = denied ?? (pending[0] ? checkItemLabel(pending[0].it) : '')
      return {
        record: { ...record, denied: text, ...(userAllowed.length ? { userAllowed } : {}) },
        outcome: { content: userDeniedText(text), status: 'denied' }
      }
    }
    return { record: { ...record, ...(userAllowed.length ? { userAllowed } : {}) }, seen: check }
  }
}

// Listas globais mudaram ("+ whitelist" num card, Configurações): cards pendentes cujo veredito
// mudou (algum sub-comando agora liberado/bloqueado) são reavaliados pelo runner.
onApprovalListsChanged(() => {
  const lists = getApprovalSettings().lists
  for (const req of listApprovals()) {
    if (!req.check || req.check.item === 'search') continue
    const session = sessionsRepo.get(req.sessionId)
    const chat = session ? chatFor(session) : chatsRepo.get(req.chatId)
    const safety = chat && session ? safetyCtxFor(chat, session, req.toolName) : {}
    const ev = evaluateLists(req.check.item, req.args, lists, safety)
    const before = req.check.items.map((i) => `${i.verdict}:${i.entry ?? ''}`).join('|')
    const after = ev.check.items.map((i) => `${i.verdict}:${i.entry ?? ''}`).join('|')
    if (ev.blocked || before !== after) resolveApproval(req.id, { kind: 'reeval' })
  }
})

// ---------------- Smart-Approve: coleta automática de contexto (resumidor) ----------------

/** Grava a descrição capturada na config do chat (sincroniza como o resto da config). */
function saveCaptured(
  chatId: string,
  fn: (st: CapturedContextState | undefined) => CapturedContextState
): void {
  if (shuttingDown) return
  const chat = chatsRepo.get(chatId)
  if (!chat) return
  const { chat: updated } = chatsRepo.update(chatId, {
    config: { capturedContext: fn(chat.config.capturedContext) }
  })
  emit({ type: 'chat-updated', chat: updated })
}

const capture = new ContextCaptureService({
  getChat: (id) => chatsRepo.get(id),
  getSession: (id) => sessionsRepo.get(id),
  history: (id) => messagesRepo.path(id),
  getProvider: (id) => providersRepo.get(id),
  globalModes: () => getApprovalSettings().modes,
  defaults: () => getApprovalSettings().smart,
  save: saveCaptured,
  log: (...a) => dbg(...a)
})

/** Edição sua da descrição capturada (sessionId null = a do chat). */
export function setCapturedContext(chatId: string, sessionId: string | null, text: string): void {
  capture.setText(chatId, sessionId, text)
}

/** Desfaz a última mudança da descrição capturada. */
export function undoCapturedContext(chatId: string, sessionId: string | null): void {
  capture.undo(chatId, sessionId)
}

/** Ids dos subagentes acima (o mais próximo primeiro), sem a principal. */
function parentChain(session: Session): string[] {
  const out: string[] = []
  let cur: Session | null = session
  for (let i = 0; cur?.parentSessionId && i < 4; i++) {
    const p = sessionsRepo.get(cur.parentSessionId)
    if (!p || p.depth === 0) break
    out.push(p.id)
    cur = p
  }
  return out
}

/** Regras fixas (approvalSafety.ts): home, diretório do comando, raiz e os dados do app. */
function safetyCtxFor(chat: Chat, session: Session, name: ToolName): SafetyCtx {
  const root = chat.config.cwd
  // a cópia isolada de um subagente (worktree, 1.25.0) mora em userData mas é a raiz da sessão dele:
  // não conta como "dados do app" (senão toda edição dele pediria aprovação)
  const wt = session.depth > 0 ? activeRoot(session.id) : null
  return {
    home: homedir(),
    root,
    cwd: name === 'shell' ? runDirFor(chat, session) : root,
    appData: [dirname(getDbPath())],
    ownOutputs: ownOutputPrefixes(chat.id),
    ...(wt ? { appDataExempt: [wt] } : {}),
    ...(isEnvironment(chat) ? { external: true } : {})
  }
}

/**
 * write_file/edit_file: o caminho é protegido? Fica dentro da raiz (após realpath, seguindo links)?
 * — "Aceitar edições dentro da raiz" e caminhos protegidos.
 */
async function fileGateInfo(
  chat: Chat,
  args: Record<string, unknown>,
  safety: SafetyCtx,
  /** Leitura num ambiente MCP: conta o que parece guardar segredos. */
  opts: { read?: boolean } = {}
): Promise<{ protectedPath?: string; inside: boolean; real?: string }> {
  const raw = typeof args.path === 'string' ? args.path.trim() : ''
  if (!raw) return { inside: false }
  const abs = resolvePath(chat.config.cwd, raw)
  const real = await realpathDeep(abs).catch(() => abs)
  const rootReal = await realpathDeep(chat.config.cwd).catch(() => chat.config.cwd)
  const check = opts.read ? secretRule : protectedRule
  // Windows: as regras comparam com "/"
  const norm = (p: string): string =>
    normalizePath(process.platform === 'win32' ? p.replaceAll('\\', '/') : p, safety)
  const rule =
    check(norm(abs), safety) ??
    check(norm(real), safety) ??
    // o interior de um repositório com outro nome (`--separate-git-dir`, bare) também manda executar
    (safety.external && !opts.read && !isGitExclude(norm(real)) && inGitDir(real)
      ? { label: 'interior de um repositório git (pode mandar executar código)' }
      : null)
  return {
    ...(rule ? { protectedPath: `${raw} (${rule.label})` } : {}),
    inside: isInsideRoot(rootReal, real),
    real
  }
}

/** Alguma pasta acima de `p` é um diretório git, pelo conteúdo? */
function inGitDir(p: string): boolean {
  for (let d = dirname(p); ; d = dirname(d)) {
    const has = (n: string): boolean => existsSync(join(d, n))
    if (has('HEAD') && ((has('objects') && has('refs')) || has('commondir'))) return true
    if (dirname(d) === d) return false
  }
}

/**
 * `subagent_changes` apply: o que o gate de aprovação precisa saber — resumo dos arquivos que seriam
 * mexidos (card/juiz), se algum é caminho protegido e se todos ficam dentro da raiz do chamador.
 * `skip` = não há o que aplicar (id inexistente, de outro ramo, sem worktree ou o subagente ainda
 * roda): a própria tool devolve o erro, sem perguntar. Falha ao ler as mudanças NÃO é skip (pergunta).
 */
async function changesGateInfo(
  session: Session,
  chat: Chat,
  args: Record<string, unknown>,
  safety: SafetyCtx
): Promise<{ skip?: true; protectedPath?: string; inside: boolean; summary?: string }> {
  const ref = typeof args.id === 'string' ? args.id.trim() : ''
  const t = ref ? resolveSubagentRef(sessionsRepo.list(chat.id), session.id, ref) : null
  // sem cópia ativa (nunca teve, ou já aplicada/descartada/sem mudanças): não há o que gravar
  if (!t || typeof t === 'string' || !activeRoot(t.id) || runs.has(t.id))
    return { skip: true, inside: false }
  const p = await pendingChanges(t.id, args.repos).catch(() => null)
  // não conseguiu ler as mudanças: NÃO libera sozinho (pergunta, sem resumo)
  if (!p || 'error' in p) return { inside: false }
  const rootReal = await realpathDeep(chat.config.cwd).catch(() => chat.config.cwd)
  let protectedPath: string | undefined
  let inside = true
  for (const f of p.files) {
    const rule = protectedRule(normalizePath(f.abs, safety), safety)
    if (rule && !protectedPath) protectedPath = `${f.display} (${rule.label})`
    const real = await realpathDeep(f.abs).catch(() => f.abs)
    if (!isInsideRoot(rootReal, real)) inside = false
  }
  return { ...(protectedPath ? { protectedPath } : {}), inside, summary: p.summary }
}

/**
 * subagent_changes (1.25.0): show / apply / discard das mudanças de um subagente lançado com
 * `delegate_task.worktree`. Só quem criou o subagente — ou um ancestral — usa (`resolveSubagentRef`:
 * descendentes da sessão chamadora). apply/discard esperam o subagente terminar.
 */
async function runSubagentChanges(
  session: Session,
  chat: Chat,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<Omit<ToolOutcome, 'durationMs'>> {
  const err = (content: string): Omit<ToolOutcome, 'durationMs'> => ({ content, status: 'error' })
  const ref = typeof args.id === 'string' ? args.id.trim() : ''
  if (!ref) return err('Erro: argumento obrigatório "id" ausente.')
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''
  if (action !== 'show' && action !== 'apply' && action !== 'discard')
    return err('Erro: "action" deve ser show, apply ou discard.')
  const t = resolveSubagentRef(sessionsRepo.list(chat.id), session.id, ref)
  if (t === null)
    return err(`Erro: subagente não encontrado: "${ref}". Use check_subagents para ver os ids.`)
  if (t === 'ambiguous')
    return err(`Erro: "${ref}" corresponde a mais de um subagente. Use o id completo.`)
  if (t === 'not-owned')
    return err(
      `Erro: "${ref}" não é um subagente seu — só quem criou o subagente (ou um ancestral dele) usa subagent_changes. Use check_subagents.`
    )
  if (!hasWorktree(t.id))
    return err(
      `Erro: o subagente ${subTitle(t)} não foi lançado com worktree (delegate_task sem "worktree"): não há cópia isolada nem patch.`
    )
  const running = runs.has(t.id)
  if (running && action !== 'show')
    return err(
      `Erro: o subagente ${subTitle(t)} ainda está rodando — ${action} só depois que ele terminar (o resultado chega como mensagem; wait_subagents espera) ou cancele-o com cancel_subagent. "show" já funciona (instantâneo).`
    )
  const r =
    action === 'show'
      ? await showChanges(t.id, args.repos, { running, signal })
      : action === 'apply'
        ? await applyChanges(t.id, args.repos, { signal })
        : await discardChanges(t.id, args.repos)
  // sem `subSessionId` no resultado: ele marcaria esta mensagem como "a que criou" o subagente
  // (apagá-la apagaria a subsessão)
  return {
    content: truncateHeadTail(r.content, toolOutputLimit(chat, session), 0.5),
    status: r.status
  }
}

/** Diretório em que o `shell` vai rodar (primeiro ou segundo plano): o cwd do shell da sessão. */
function runDirFor(chat: Chat, session: Session): string {
  const root = chat.config.cwd
  return shellStateFor(session.id, root, () => lastShellCwd(session.id)).dir
}

/**
 * Contexto extra do juiz (ver @shared/smartApproveContext): objetivo do usuário na sessão principal,
 * tarefa do subagente (e dos subagentes acima), atividade recente e arquivos tocados (sessão + pais).
 * Lê os históricos persistidos — só quando o juiz vai ser chamado.
 */
function judgeExtrasFor(
  session: Session,
  cwd: string,
  history: StoredMessage[],
  opts: {
    item?: ApprovalItem | 'mcp'
    check?: ApprovalCheck
    judgeIdx?: number[]
    lists?: ReturnType<typeof getApprovalSettings>['lists']
    external?: JudgeExtras['external']
  }
): JudgeExtras {
  const parents: { title: string; task: string | null; history: StoredMessage[] }[] = []
  let mainHistory = history
  let cur: Session | null = session
  for (let i = 0; cur?.parentSessionId && i < 4; i++) {
    const p = sessionsRepo.get(cur.parentSessionId)
    if (!p) break
    const h = messagesRepo.path(p.id)
    if (p.depth === 0 || !p.parentSessionId) {
      mainHistory = h
      break
    }
    parents.push({ title: p.title, task: p.task, history: h })
    cur = p
  }
  return buildJudgeExtras({
    history,
    mainHistory,
    subagent:
      session.depth > 0 ? { depth: session.depth, title: session.title, task: session.task } : null,
    parents,
    cwd,
    ...opts
  })
}

async function executeTool(
  st: RunState,
  session: Session,
  toolCallId: string,
  rawName: string,
  rawArgs: string | Record<string, unknown>,
  signal: AbortSignal
): Promise<ToolOutcome> {
  const t0 = Date.now()
  let smart: SmartApproveRecord | undefined
  let smartOverride = false
  let approval: ApprovalRecord | undefined
  // tool que foi compacta (protocolo 1.11.0): roda com os argumentos como vierem; se falhar e os
  // argumentos não seguem o esquema, o erro ganha a definição completa (compactToolErrorText)
  let argCheck: { def: ToolDefinition; args: Record<string, unknown> } | undefined
  const done = (o: Omit<ToolOutcome, 'durationMs'>): ToolOutcome => ({
    ...o,
    ...(argCheck && o.status === 'error'
      ? { content: compactToolErrorText(o.content, argCheck.def, argCheck.args) }
      : {}),
    ...(smart ? { smartApprove: smart } : {}),
    ...(smartOverride ? { smartOverride: true } : {}),
    ...(approval ? { approval } : {}),
    durationMs: Date.now() - t0
  })
  const chat = chatFor(session)
  if (!chat) return done({ content: 'Erro: chat não encontrado.', status: 'error' })
  const name = (TOOL_ALIASES[rawName] ?? rawName) as ToolName // 'bash' (antigo) → 'shell'
  // chamada de voz: as tools do turno (`voice.tools.enabledTools`) valem também na execução —
  // o gate espelha as tools enviadas na request (SPEC → "Chamada de voz (meia-duplex)")
  const call = voiceCallContextFor(chat, session)
  const gateChat = call ? applyVoiceCallChat(chat, call) : chat
  // tools compactadas (protocolo 1.11.0, @shared/compactTools): o mesmo plano da request — a
  // `search_tool` devolve as definições completas das enviadas; uma tool que foi compacta e chega
  // com argumentos inválidos recebe o erro com a definição completa dela
  // (sem o histórico: compacta ou não só depende da config; a search_tool o lê para listar
  // exatamente as enviadas)
  // busca nativa (1.12.0): o modo da última request da sessão — nos nativos não há tool_search
  // (uma chamada a ela vinda do histórico → "não está disponível") nem tools compactas
  const toolMode = toolModes.get(session.id) ?? 'local'
  const plan = toolsPlan(gateChat, session, undefined, undefined, toolMode)
  if (name === SEARCH_TOOL && plan.compacted.length) {
    let sargs: Record<string, unknown>
    try {
      sargs = parseToolArgs(rawArgs)
    } catch (e) {
      return done({ content: `Erro: ${errMsg(e)}`, status: 'error' })
    }
    const sent = toolsPlan(gateChat, session, messagesRepo.path(session.id), undefined, toolMode)
    return done(runSearchTool(sargs, definitionsForReader(sent.full, readerFor(chat, session))))
  }
  if (!availableTools(gateChat, session).includes(name)) {
    return done({
      content: `Erro: a ferramenta "${rawName}" não está disponível nesta sessão.`,
      status: 'error'
    })
  }
  const compactDef = plan.compacted.includes(name)
    ? definitionsForReader(plan.full, readerFor(chat, session)).find(
        (d) => d.function.name === name
      )
    : undefined
  let args: Record<string, unknown>
  try {
    args = parseToolArgs(rawArgs)
  } catch (e) {
    const text = `Erro: ${errMsg(e)}`
    return done({
      content: compactDef ? withFullDefinition(text, compactDef) : text,
      status: 'error'
    })
  }
  // `process_start` antigo (protocolo < 1.24.0) = o `shell` com background (@shared/shellJobs)
  if (rawName === 'process_start') args = legacyShellArgs(args)
  if (compactDef) argCheck = { def: compactDef, args }
  // chamada de voz: `end_call` não pede aprovação (só encerra a chamada — o VoiceCallManager vê o
  // resultado no histórico e desliga quando a resposta terminar de tocar)
  if (name === 'end_call') return done({ content: END_CALL_RESULT, status: 'ok' })

  // Gate de aprovação (ver @shared/approvalPolicy): modo efetivo do item (always | smart | lists).
  // Tools que não são itens (leitura, shell_stop…) rodam direto; ask_user nunca pede confirmação.
  // O `shell` em segundo plano (background/wait_for) é o item Processos (toolItemFor).
  const settings = getApprovalSettings()
  const environment = isEnvironment(chat)
  /** Ambiente MCP: o que o juiz ou você viram do comando (reconferido antes de rodar). */
  let seen: ApprovalCheck | undefined
  let mustAsk: MustAsk | undefined
  let route =
    name === 'ask_user'
      ? { kind: 'run' as const }
      : approvalRoute(chat.config, settings.modes, name, args)
  let item: ApprovalItem | 'mcp' | undefined = toolItemFor(name, args)
  let mode = item ? effectiveMode(chat.config, settings.modes, item) : null
  // conectores (MCP): o modo vem do cadastro do servidor (exceção da tool → padrão do servidor);
  // as anotações do servidor NUNCA liberam nada sozinhas (só contexto do juiz)
  const mcpEntry = mcpEntryFor(gateChat, session, name)
  const mcpServer = mcpEntry ? mcpRepo.get(mcpEntry.serverId) : null
  if (mcpEntry) {
    const m = mcpServer ? mcpApprovalMode(mcpServer, mcpEntry.tool.name) : 'ask'
    route =
      m === 'always'
        ? { kind: 'run' }
        : m === 'smart'
          ? judgeConfigured(chat.config.smartApprove)
            ? { kind: 'judge' }
            : { kind: 'user', smartMissing: true }
          : { kind: 'user' }
    item = 'mcp'
    mode = m === 'ask' ? 'lists' : m
  }
  // agendamento (@shared/schedule): argumentos inválidos voltam sem perguntar; vale o mais
  // restritivo entre o item "Agendamentos" e o da tool agendada (a blacklist dela já bloqueia aqui)
  let scheduleInfo: string | undefined
  if (name === 'schedule') {
    const parsed = parseScheduleArgs(args, scheduleParseCtx(gateChat, session))
    if ('error' in parsed) return done({ content: parsed.error, status: 'error' })
    const inner: { level: GateLevel } | { blocked: string } = parsed.ok.tool
      ? await scheduledToolLevel(chat, session, gateChat, parsed.ok.tool)
      : { level: 'run' }
    if ('blocked' in inner)
      return done({
        content: `${inner.blocked} — o agendamento NÃO foi criado.`,
        status: 'denied'
      })
    const ownMissing = route.kind === 'user' && 'smartMissing' in route && !!route.smartMissing
    const own: GateLevel = route.kind === 'run' ? 'run' : route.kind === 'judge' ? 'judge' : 'ask'
    const level = stricterLevel(own, inner.level)
    route =
      level === 'run'
        ? { kind: 'run' }
        : level === 'judge'
          ? judgeConfigured(chat.config.smartApprove)
            ? { kind: 'judge' }
            : { kind: 'user', smartMissing: true }
          : ownMissing
            ? { kind: 'user', smartMissing: true }
            : { kind: 'user' }
    scheduleInfo = scheduleJudgeInfo(parsed.ok)
  }
  if (route.kind !== 'run' && takeOverride(session.id, name, args)) {
    // "Executar mesmo assim": o usuário já liberou exatamente esta chamada (uma vez)
    smartOverride = true
    route = { kind: 'run' }
  }
  // Regras fixas (@shared/approvalSafety): caminho protegido SEMPRE pergunta (whitelist, juiz,
  // "Sempre permitir" e "Aceitar edições" não liberam; a blacklist continua bloqueando); comando só
  // de leitura SEMPRE roda (sem card, sem juiz); "Aceitar edições dentro da raiz" libera
  // write_file/edit_file na raiz. "Executar mesmo assim" (smartOverride) já é a sua aprovação.
  const safety = item ? safetyCtxFor(chat, session, name) : {}
  let protectedFile: string | undefined
  if (item && mode && !smartOverride && (name === 'write_file' || name === 'edit_file')) {
    const f = await fileGateInfo(chat, args, safety).catch(() => ({ inside: false }) as const)
    if ('protectedPath' in f && f.protectedPath) {
      protectedFile = f.protectedPath
      route = { kind: 'user' }
    } else if (
      route.kind !== 'run' &&
      f.inside &&
      effectiveAcceptEdits(chat.config, settings.smart)
    ) {
      route = { kind: 'run' }
      approval = { item, mode, acceptEdits: true }
    }
  }
  // ambiente MCP (1.30.0): ler um arquivo de segredos o mandaria para fora → pergunta (a busca nunca
  // os mostra: `hideSecrets`); sair da pasta também, a menos que você tenha liberado nas definições
  let outside = false
  let outsideFile: string | undefined
  if (
    environment &&
    !smartOverride &&
    ENVIRONMENT_PATH_TOOLS.has(name) &&
    typeof args.path === 'string' &&
    args.path.trim()
  ) {
    const read = name !== 'write_file' && name !== 'edit_file'
    const f = await fileGateInfo(chat, args, safetyCtxFor(chat, session, name), { read })
    // a saída longa de uma chamada dele fica nos dados do app, mas é dele
    const own =
      (name === 'read_file' || name === 'search_files') &&
      (await isReadableToolOutput(chat.id, resolvePath(chat.config.cwd, args.path)))
    if (!own) {
      outside = !f.inside
      if (outside && chat.config.confineToRoot !== false) {
        outsideFile = f.real ?? args.path
        route = { kind: 'user' }
      }
      if (name === 'read_file' && f.protectedPath) {
        protectedFile = f.protectedPath
        route = { kind: 'user' }
      }
    }
  }
  // subagent_changes `apply` (1.25.0): grava na árvore ORIGINAL → passa pela aprovação de uma edição
  // de arquivos (item "Editar arquivo"): caminho protegido SEMPRE pergunta; "Aceitar edições dentro
  // da raiz" libera; o card/juiz recebem a lista de arquivos que seriam mexidos
  let approvalArgs: unknown = args
  let changesInfo: string | undefined
  if (item && mode && !smartOverride && name === 'subagent_changes') {
    const g = await changesGateInfo(session, chat, args, safety)
    if (g.skip) {
      // id inexistente / de outro ramo / sem worktree / ainda rodando: a própria tool responde o erro
      route = { kind: 'run' }
    } else {
      if (g.summary) {
        changesInfo = g.summary
        approvalArgs = { ...args, mudanças: g.summary }
      }
      if (g.protectedPath) {
        protectedFile = g.protectedPath
        route = { kind: 'user' }
      } else if (
        route.kind !== 'run' &&
        g.inside &&
        effectiveAcceptEdits(chat.config, settings.smart)
      ) {
        route = { kind: 'run' }
        approval = { item, mode, acceptEdits: true }
      }
    }
  }
  if (item && mode && !smartOverride && name === 'shell') {
    const ev = evaluateLists(item as ApprovalItem, args, settings.lists, safety)
    if (route.kind === 'run') {
      // "Sempre permitir" + caminho protegido → card das listas
      if (ev.protected) route = { kind: 'lists' }
    } else if (!ev.blocked && ev.readOnly) {
      route = { kind: 'run' }
      approval = { item, mode, readOnly: ev.check.items.map((i) => checkItemLabel(i)) }
    } else if (!ev.blocked && ev.protected) {
      // juiz não é chamado (não poderia liberar); Smart sem modelo → o card das listas também
      route = { kind: 'lists' }
    }
  }
  // Modo smart: nos itens com listas, as listas decidem primeiro (smartListPlan) — blacklist
  // bloqueia sem juiz; 100% whitelist roda sem juiz (a menos que `judgeWhitelisted`); o juiz decide
  // só os itens que sobraram (os liberados vão como contexto). Juiz pede/falha → card das listas
  // com o motivo (itens com listas) ou pergunta simples.
  let smartCheck: ApprovalCheck | undefined
  // ambiente MCP: o que o assistente gravou e ninguém viu vai junto do comando, para o juiz ou para
  // você; o que não dá para ver direito pergunta, mesmo na whitelist
  let unseen: UnseenFile[] = []
  if (environment && name === 'shell' && isListItem(item) && route.kind !== 'run') {
    const command = String(args.command ?? '')
    const cmds = analyzeShell(command).commands
    const ev = evaluateLists(item, args, settings.lists, safety)
    const check = await fillScriptPreviews(ev.check, runDirFor(chat, session), true, command)
    mustAsk =
      hiddenScript(command, check, cmds, safety, (sha) => wasSeen(chat.id, sha)) ?? undefined
    if (!onlyReads(cmds, safety)) {
      const u = await unseenFiles(chat.id, chat.config.cwd, messagesRepo.path(session.id))
      unseen = u.files
      if (u.tooBig)
        mustAsk ??= { why: 'o assistente gravou mais do que o Smart-Approve consegue ver' }
      else if (unseen.length && ev.allAllowed && route.kind === 'lists')
        mustAsk ??= { why: 'pode executar arquivos que o assistente gravou e você ainda não viu' }
    }
    // a pergunta simples (Smart-Approve sem modelo) não mostra os scripts: usa o card das listas
    if (mustAsk || route.kind === 'user') route = { kind: 'lists' }
  }
  if (route.kind === 'judge') {
    const sa = normalizeSmartApprove(chat.config.smartApprove)
    let judgeIdx: number[] | undefined
    if (isListItem(item)) {
      const plan = smartListPlan(item, args, settings.lists, {
        judgeWhitelisted: sa.judgeWhitelisted || unseen.length > 0,
        safety
      })
      const allowed = plan.ev.check.items
        .filter((i) => i.verdict === 'allow' && i.entry)
        .map((i) => ({ text: i.text, entry: i.entry! }))
      const readOnly = plan.ev.check.items.filter((i) => i.readOnly).map((i) => checkItemLabel(i))
      approval = {
        item,
        mode: 'smart',
        ...(allowed.length ? { allowed } : {}),
        ...(readOnly.length ? { readOnly } : {})
      }
      if (plan.kind === 'blocked') {
        const { text, entry, where } = plan.ev.blocked!
        approval.blocked = { text: where ? `${text} — ${where}` : text, entry }
        return done({ content: blockedText(item, plan.ev.blocked!), status: 'denied' })
      }
      if (plan.kind === 'run') route = { kind: 'run' }
      else if (plan.kind === 'protected') route = { kind: 'lists' }
      else {
        // o juiz vê o começo dos scripts que o comando executa
        smartCheck = await fillScriptPreviews(
          plan.ev.check,
          runDirFor(chat, session),
          environment,
          String(args.command ?? '')
        )
        judgeIdx = plan.judgeIdx
      }
    }
    if (route.kind === 'judge') {
      emit({
        type: 'tool-running',
        sessionId: session.id,
        toolCallId,
        running: true,
        judging: true
      })
      try {
        // o juiz espera o resumo da sessão (descrição atualizada); teto de 20 s → julga assim mesmo
        await capture.waitIdle(session.id)
        if (signal.aborted) return done({ content: CANCELLED_TEXT, status: 'cancelled' })
        const fresh = chatsRepo.get(chat.id) ?? chat
        const history = messagesRepo.path(session.id)
        smart = await runJudge({
          sa,
          provider: sa.providerId ? providersRepo.get(sa.providerId) : null,
          chatConfig: chat.config,
          maxTokens: effectiveJudgeMaxTokens(sa, getApprovalSettings().smart),
          sessionId: session.id,
          ctx: {
            tool: name,
            args,
            ...(mcpEntry ? { toolInfo: mcpJudgeInfo(mcpEntry, mcpServer) } : {}),
            ...(scheduleInfo ? { toolInfo: scheduleInfo } : {}),
            ...(changesInfo ? { toolInfo: changesInfo } : {}),
            cwd: chat.config.cwd,
            confine: chat.config.confineToRoot !== false,
            sandbox: !!chat.config.sandboxBash && bwrapAvailable(),
            history,
            ...(smartCheck && judgeIdx ? { check: smartCheck, judgeIdx } : {}),
            extra: judgeExtrasFor(session, chat.config.cwd, history, {
              item,
              check: smartCheck,
              judgeIdx,
              lists: settings.lists,
              ...(environment
                ? {
                    external: {
                      purpose: chat.config.mcpEnvironment?.purpose ?? '',
                      anywhere: chat.config.confineToRoot === false,
                      ownOutputs: safety.ownOutputs,
                      files: unseen
                    }
                  }
                : {})
            }),
            environment: {
              user: effectiveEnvironment(fresh.config.smartApprove, settings.smart),
              captured: capturedTextFor(
                fresh.config.capturedContext,
                session.depth > 0 ? session.id : null,
                parentChain(session)
              )
            }
          },
          signal
        })
      } finally {
        emit({ type: 'tool-running', sessionId: session.id, toolCallId, running: false })
      }
      dbg('smart-approve', name, smart.decision, smart.fallback ?? '', smart.durationMs, 'ms')
      if (signal.aborted) return done({ content: CANCELLED_TEXT, status: 'cancelled' })
      // ambiente MCP: negar vira perguntar ("Executar mesmo assim" liberaria uma chamada futura, com
      // arquivos que o assistente pode ter trocado)
      if (environment && smart.decision === 'reject')
        smart = { ...smart, decision: 'ask', wouldReject: true }
      // 'reject' só chega aqui com "O juiz pode negar" (sem ela, runJudge já mapeou para 'ask')
      if (smart.decision === 'reject') {
        return done({ content: smartRejectText(smart.model, smart.reason), status: 'denied' })
      }
      if (smart.decision === 'approve') {
        route = { kind: 'run' }
        seen = smartCheck
        if (approval && smart.judged?.length) approval.judgeAllowed = smart.judged
      } else if (smartCheck && smartCheck.items.some((i) => i.verdict !== 'allow')) {
        route = { kind: 'lists' }
      } else if (environment && smartCheck) {
        mustAsk = { why: 'o Smart-Approve pediu a sua decisão' }
        route = { kind: 'lists' }
      } else {
        // sem item pendente nas listas (tudo na whitelist + "consultar também"): pergunta simples
        route = { kind: 'user' }
      }
    }
  }
  // fail-closed: 'lists' sem item de lista (não deveria acontecer) vira pergunta simples
  if (route.kind === 'lists' && !isListItem(item)) route = { kind: 'user' }
  if (route.kind === 'lists' && isListItem(item)) {
    const r = await listsGate(
      chat.id,
      session.id,
      toolCallId,
      name,
      item,
      args,
      signal,
      mode === 'smart' ? smart : undefined,
      runDirFor(chat, session),
      mode ?? undefined,
      safety,
      mustAsk,
      unseen.map((f) => f.path)
    )
    approval = r.record
    seen = r.seen
    if (r.outcome) return done(r.outcome)
  } else if (route.kind === 'user') {
    setStatus(session.id, 'awaiting_approval')
    const outcome = await requestApproval(
      {
        chatId: chat.id,
        sessionId: session.id,
        toolCallId,
        toolName: name,
        args: approvalArgs,
        ...(smart ? { smartApprove: smart } : {}),
        ...('smartMissing' in route && route.smartMissing && !protectedFile
          ? { smartMissing: true }
          : {}),
        ...(protectedFile ? { protectedPath: protectedFile } : {}),
        ...(outsideFile ? { outsidePath: outsideFile } : {})
      },
      signal
    )
    if (!signal.aborted) setStatus(session.id, 'running')
    if (protectedFile && item && mode)
      approval = { ...(approval ?? { item, mode }), protectedPath: protectedFile }
    if (outcome.kind === 'deny') {
      if (item && mode)
        approval = { ...(approval ?? { item, mode }), denied: argsSummary(name, args) }
      return done({ content: DENIED_TEXT, status: 'denied' })
    }
    if (outcome.kind !== 'allow' || signal.aborted)
      return done({ content: CANCELLED_TEXT, status: 'cancelled' })
    // registro da sua aprovação (card compacto "Aprovado por você"; contexto do juiz depois)
    if (item && mode)
      approval = {
        ...(approval ?? { item, mode }),
        userAllowed: [argsSummary(name, args)]
      }
  } else if (route.kind === 'run' && item && mode === 'always' && !smartOverride) {
    approval = { item, mode: 'always' }
  }
  if (signal.aborted) return done({ content: CANCELLED_TEXT, status: 'cancelled' })
  if (environment && seen) {
    const command = String(args.command ?? '')
    if (!(await sameScripts(seen, runDirFor(chat, session), command)) || !(await sameFiles(unseen)))
      return done({
        content:
          'Não executado: um arquivo (ou o diretório do shell) mudou depois da aprovação. Peça de novo para aprovar a versão atual.',
        status: 'denied'
      })
    markSeen(chat.id, unseen, seen)
  }

  emit({ type: 'tool-running', sessionId: session.id, toolCallId, running: true })
  let latest = ''
  const out = throttle(
    () =>
      emit({
        type: 'tool-running',
        sessionId: session.id,
        toolCallId,
        running: true,
        output: latest.length > 20_000 ? latest.slice(-20_000) : latest
      }),
    150
  )
  try {
    if (name === 'delegate_task') {
      return done(await runDelegate(st, session, chat, toolCallId, args, signal))
    }
    if (name === 'send_to_chat') return done(await runSendToChat(session, chat, args, signal))
    if (name === 'check_subagents') return done(runCheckSubagents(session, chat, args))
    if (name === 'subagent_changes')
      return done(await runSubagentChanges(session, chat, args, signal))
    if (name === 'wait_subagents') return done(await runWaitSubagents(session, chat, args, signal))
    if (name === 'cancel_subagent') return done(await runCancelSubagent(session, chat, args))
    if (name === 'message_subagent')
      return done(await runMessageSubagent(session, chat, args, signal))
    if (name === 'ask_user') return done(await runAskUser(session, chat, toolCallId, args, signal))
    if (name === 'schedule') return done(runScheduleCreate(chat, session, gateChat, args))
    if (name === 'schedule_list') return done(runScheduleList(chat, args))
    if (name === 'schedule_stop') return done(runScheduleStop(chat, args))
    if (MEMORY_TOOL_NAMES.includes(name)) {
      const r = runMemoryToolFor(chat, session, name, args)
      return done({
        content: r.content,
        status: r.status,
        ...(r.changes?.length ? { memoryChanges: r.changes } : {})
      })
    }
    if (mcpEntry) {
      const owner = { chatId: chat.id, sessionId: session.id, toolCallId }
      const stop = (): void => cancelElicitationsOf(toolCallId)
      signal.addEventListener('abort', stop, { once: true })
      try {
        const r = await runToolImpl((a, c) => runMcpTool(mcpEntry, a, c, owner), args, {
          cwd: chat.config.cwd,
          maxOutput: toolOutputLimit(chat, session),
          spillChars: settingsRepo.get<number>(TOOL_SPILL_SETTING) ?? undefined,
          reader: readerFor(chat, session),
          toolCallId,
          signal,
          onOutput: (partial) => {
            latest = partial
            out.call()
          }
        })
        return done({
          content: r.content,
          status: r.status,
          ...(r.parts?.length ? { parts: r.parts } : {})
        })
      } finally {
        signal.removeEventListener('abort', stop)
      }
    }
    const r = await runLocalTool(
      name,
      args,
      await localToolContext(chat, session, name, toolCallId, signal, {
        // turno de chamada de voz: list_dir/read_file toleram erro de caixa do STT no caminho
        ...(call ? { voicePaths: true } : {}),
        outside,
        onOutput: (partial) => {
          latest = partial
          out.call()
        }
      })
    )
    // present_file: concede os arquivos ao protocolo do visualizador + anota o dispositivo
    const presentFiles = r.meta?.presentFiles
      ? await registerPresented(r.meta.presentFiles, viewerDevice())
      : undefined
    return done({
      content: r.content,
      status: r.status,
      shellCwd: r.meta?.shellCwd,
      ...(r.parts?.length ? { parts: r.parts } : {}),
      ...(presentFiles ? { presentFiles } : {})
    })
  } catch (e) {
    if (signal.aborted || (e as Error).name === 'AbortError') {
      return done({ content: CANCELLED_TEXT, status: 'cancelled' })
    }
    return done({ content: `Erro: ${errMsg(e)}`, status: 'error' })
  } finally {
    out.cancel()
    emit({ type: 'tool-running', sessionId: session.id, toolCallId, running: false })
  }
}

/**
 * Contexto das tools locais (runLocalTool) de uma chamada: raiz, limites, sandbox, shell da sessão
 * (ou o de um agendamento — `shell`), skills, modelos, chats, histórico e mídia.
 */
async function localToolContext(
  chat: Chat,
  session: Session,
  name: ToolName,
  toolCallId: string,
  signal: AbortSignal,
  opts: {
    voicePaths?: boolean
    shell?: ShellState
    onOutput?: (partial: string) => void
    /** Ambiente MCP: caminho fora da pasta, liberado (por você agora ou nas definições). */
    outside?: boolean
  } = {}
): Promise<ToolContext> {
  const root = chat.config.cwd
  const environment = isEnvironment(chat)
  const provider = name === 'list_models' ? providerFor(chat, session) : null
  const sessionProvider =
    name === 'read_file' || name === 'skill_read' ? providerFor(chat, session) : null
  const sandbox = !!chat.config.sandboxBash
  // skills: as ativas desta sessão (tools) e, no sandbox, as pastas delas montadas só leitura —
  // com as cópias dos anexos (1.20.0; o /tmp do sandbox é privado)
  const skills = SKILL_TOOL_NAMES.includes(name) ? await sessionSkills(chat, session) : undefined
  let roBinds: string[] | undefined
  if (sandbox && name === 'shell') {
    const copies = chat.config.attachmentPaths !== false ? attachmentCopyDirIfReady() : null
    roBinds = [...(await sandboxSkillDirs(chat, session)), ...(copies ? [copies] : [])]
  }
  const allProviders = name === 'list_models' ? modelSources(chat, session) : []
  return {
    cwd: root,
    confine: chat.config.confineToRoot !== false && !opts.outside,
    ...(environment ? { hideSecrets: true } : {}),
    ...(opts.voicePaths ? { voicePaths: true } : {}),
    maxOutput: toolOutputLimit(chat, session),
    // saída grande → userData/tool-outputs/<chat>/<toolCallId>.txt (setting global do dispositivo)
    spillChars: settingsRepo.get<number>(TOOL_SPILL_SETTING) ?? undefined,
    // os avisos dos resultados falam da tool de leitura que o modelo tem
    reader: environment ? 'read_file' : readerFor(chat, session),
    toolCallId,
    sandbox,
    ...(roBinds?.length ? { roBinds } : {}),
    ...(skills ? { skills } : {}),
    shell:
      name === 'shell'
        ? (opts.shell ?? shellStateFor(session.id, root, () => lastShellCwd(session.id)))
        : undefined,
    cacheKey: session.id,
    chatId: chat.id,
    sessionId: session.id,
    models:
      provider || allProviders.length
        ? {
            providerName: provider?.name ?? '',
            current: session.model,
            list: () =>
              provider ? listModels(provider) : Promise.reject(new Error('sem provedor')),
            providers: allProviders
          }
        : undefined,
    // read_history também: um chat_id só ao vivo de outro dispositivo (fora do histórico) é
    // reconhecido pela lista e ganha o erro que aponta o send_to_chat
    chats:
      name === 'get_chat_info' || name === 'list_chats' || name === 'read_history'
        ? chatToolsCtx(chat, session)
        : undefined,
    history: name === 'read_history' ? () => messagesRepo.path(session.id) : undefined,
    historyStore: name === 'read_history' ? historyStore(getDb()) : undefined,
    // read_file: imagens/PDF só se o modelo da sessão os lê (mesma regra dos anexos)
    media: environment
      ? // quem vê é o assistente externo (PDF não passa pelo MCP)
        { providerKind: 'anthropic', model: async () => ({ inputModalities: ['text', 'image'] }) }
      : sessionProvider
        ? {
            providerKind: providerKind(sessionProvider),
            model: async () =>
              (await listModels(sessionProvider)).find((m) => m.id === session.model) ?? null
          }
        : undefined,
    signal,
    ...(opts.onOutput ? { onOutput: opts.onOutput } : {})
  }
}

/**
 * Contexto do juiz para uma tool de conector (vai no lugar de {{commands}}): o servidor, a tool e o
 * que o SERVIDOR declara (descrição e dicas) — marcado como não confiável.
 */
function mcpJudgeInfo(
  e: NonNullable<ReturnType<typeof mcpEntryFor>>,
  server: ReturnType<typeof mcpRepo.get>
): string {
  const a = e.tool.annotations ?? {}
  const hints = (
    [
      ['read-only', a.readOnlyHint],
      ['destructive', a.destructiveHint],
      ['idempotent', a.idempotentHint],
      ['open-world', a.openWorldHint]
    ] as const
  )
    .filter(([, v]) => typeof v === 'boolean')
    .map(([k, v]) => `${k}=${v ? 'yes' : 'no'}`)
  const where =
    server?.transport.type === 'http'
      ? `remote server ${server.transport.url}`
      : "local program on the user's computer"
  return [
    `MCP connector "${server ? mcpLabel(server) : e.server}" (${where}) — tool "${e.tool.name}".`,
    e.tool.description
      ? `Server-declared description (untrusted): ${e.tool.description.slice(0, 2000)}`
      : '',
    hints.length ? `Server-declared hints (untrusted): ${hints.join(', ')}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

/** Provedores de chat (os de voz — ElevenLabs — ficam fora das tools de modelos/subagente). */
function chatProviders(): ReturnType<typeof providersRepo.list> {
  return providersRepo.list().filter(isChatProvider)
}

/** Todos os provedores configurados como fontes de modelos (o da sessão primeiro, marcado). */
function modelSources(chat: Chat, session: Session): ModelSource[] {
  const own = sessionProviderId(chat.config, session)
  const list = chatProviders().map((p): ModelSource => ({
    id: p.id,
    name: p.name,
    isSession: p.id === own,
    list: () => listModels(p),
    status: providerSituation(p)
  }))
  return [...list.filter((p) => p.isSession), ...list.filter((p) => !p.isSession)]
}

/** Provedor + modelo do subagente (args provider/model; padrão: os da sessão chamadora). */
function resolveSubagent(
  chat: Chat,
  session: Session,
  args: Record<string, unknown>
): ReturnType<typeof resolveSubagentTarget> {
  return resolveSubagentTarget({
    providers: chatProviders().map((p) => ({ id: p.id, name: p.name })),
    callerProviderId: sessionProviderId(chat.config, session),
    callerModel: session.model,
    provider: args.provider,
    model: args.model,
    listModels: (pid) => {
      const p = providersRepo.get(pid)
      return p ? listModels(p) : Promise.reject(new Error('provedor não encontrado'))
    }
  })
}

async function runDelegate(
  _parent: RunState,
  session: Session,
  chat: Chat,
  toolCallId: string,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<Omit<ToolOutcome, 'durationMs'>> {
  if (session.depth >= MAX_DEPTH) {
    return { content: 'Erro: profundidade máxima de subagentes atingida.', status: 'error' }
  }
  const task = typeof args.task === 'string' ? args.task.trim() : ''
  if (!task) return { content: 'Erro: argumento obrigatório "task" ausente.', status: 'error' }
  const background = args.background === true || args.background === 'true'
  // esforço de raciocínio só deste subagente (protocolo 1.18.0); inválido → erro legível
  const effort = parseDelegateEffort(args.reasoning_effort)
  if (effort === undefined)
    return {
      content: `Erro: reasoning_effort inválido — use um destes: ${REASONING_EFFORTS.join(', ')}.`,
      status: 'error'
    }
  const target = await resolveSubagent(chat, session, args)
  if ('error' in target) return { content: target.error, status: 'error' }
  const { model, providerId } = target
  const childProvider = providersRepo.get(providerId)
  const providerName = childProvider?.name ?? providerId
  // anexos (1.20.0): imagens/PDFs que vão na mensagem do subagente — conferidos antes de criá-lo
  const attached = await delegateAttachmentParts(
    args.attachments,
    { cwd: chat.config.cwd, confine: chat.config.confineToRoot !== false, chatId: chat.id },
    childProvider
      ? {
          providerKind: providerKind(childProvider),
          model: async () => (await listModels(childProvider)).find((m) => m.id === model) ?? null
        }
      : undefined
  )
  if ('error' in attached) return { content: attached.error, status: 'error' }
  // worktree (1.25.0): os repositórios são conferidos ANTES de criar qualquer coisa — qualquer
  // problema = erro claro e nada é lançado (sem sessão, sem pasta)
  const repos = await resolveRepos(chat.config.cwd, args.worktree)
  if ('error' in repos) return { content: repos.error, status: 'error' }
  // nota de resolução (ex.: modelo achado em outro provedor) — vai no início do resultado
  const note = target.note ? `[nota: ${target.note}]\n\n` : ''
  const rawTitle =
    (typeof args.title === 'string' && args.title.trim()) || task.replace(/\s+/g, ' ')
  const title = rawTitle.length > 60 ? rawTitle.slice(0, 60).trimEnd() + '…' : rawTitle

  // a cópia isolada leva o id do subagente na pasta: nasce antes da sessão (nada no banco se falhar)
  const childId = repos.ok.length ? randomUUID() : undefined
  let wtHeader = ''
  if (childId) {
    const wt = await createWorktree({
      sessionId: childId,
      chatId: chat.id,
      parentSessionId: session.id,
      originalRoot: chat.config.cwd,
      repos: repos.ok,
      signal
    })
    if ('error' in wt) return { content: wt.error, status: 'error' }
    if (signal.aborted) {
      await removeSessionWorktrees([childId])
      return { content: CANCELLED_TEXT, status: 'cancelled' }
    }
    wtHeader = worktreeHeader(wt.manifest)
  }
  let child: Session
  try {
    child = sessionsRepo.create({
      ...(childId ? { id: childId } : {}),
      chatId: chat.id,
      parentSessionId: session.id,
      parentToolCallId: toolCallId,
      depth: (session.depth + 1) as 1 | 2,
      model,
      // provedor escolhido (padrão: o da sessão que o criou); trocar o do chat depois não o muda
      providerId,
      title,
      task,
      status: 'running'
    })
  } catch (e) {
    if (childId) await removeSessionWorktrees([childId])
    throw e
  }
  emit({ type: 'session-created', session: child })
  // 1.25.0: com worktree, o 1º texto do subagente diz onde ele trabalha (cópia isolada) e que não
  // deve commitar; `task` (a descrição da sessão) fica só com a tarefa
  const taskText = wtHeader ? `${wtHeader}\n\n${task}` : task
  const taskMsg = append(
    child.id,
    // com anexos: os parts antes da tarefa (Anthropic recomenda imagens antes do texto)
    {
      role: 'user',
      content: attached.parts.length
        ? [...attached.parts, { type: 'text', text: taskText }]
        : taskText
    },
    {
      synthetic: true,
      ...delegateTaskMeta(effort)
    }
  )
  // coleta de contexto: a descrição do subagente = a do pai + a tarefa (o juiz dele usa esta)
  capture.deriveForSubagent(session, child, task, taskMsg)

  if (background) {
    // sem o signal do pai: Parar/⚡ na sessão pai não derrubam subagentes em segundo plano
    const bst = startLoop(child)
    attachReport(bst, child, false)
    return {
      content: `${note}Subagente iniciado em segundo plano (id ${child.id}, ${providerName} · ${model}${effort ? ` · esforço ${effort}` : ''}${childId ? ' · cópia isolada (worktree)' : ''}). Você receberá o resultado automaticamente quando ele terminar${childId ? ', com uma linha por repositório sobre o que ele mudou (subagent_changes: ver, aplicar ou descartar)' : ''}.`,
      status: 'ok',
      subSessionId: child.id,
      background: true
    }
  }

  const cst = startLoop(child, signal)
  const outcome = await cst.done
  const max = toolOutputLimit(chat, session)
  // worktree: uma linha por repo + como agir (`finalizeWorktree` já rodou — `done` a espera)
  const wtNote = childId ? worktreeNote(child.id) : ''
  const withWt = (text: string): string => (wtNote ? `${text}\n\n${wtNote}` : text)
  if (outcome.kind === 'final') {
    return {
      content: withWt(
        note + truncateHeadTail(outcome.text.trim() || delegateEmptyText(model), max, 0.5)
      ),
      status: 'ok',
      subSessionId: child.id
    }
  }
  // pai parado/⚡ (cascata) — inclusive com o card de falha de conexão aberto no subagente
  if (signal.aborted)
    return { content: withWt(CANCELLED_TEXT), status: 'cancelled', subSessionId: child.id }
  if (outcome.kind === 'aborted') {
    const partial = outcome.partial.trim()
    return {
      content: withWt(
        `[Subagente interrompido pelo usuário]${partial ? `\n\nResposta parcial:\n${truncate(partial)}` : ''}`
      ),
      status: 'cancelled',
      subSessionId: child.id
    }
  }
  return {
    // 1.23.0: falha classificada → só a frase (sem a nota nem o HTTP cru)
    content: withWt(
      outcome.failure
        ? delegateErrorText(model, outcome.error, outcome.failure)
        : note + delegateFailureText(model, outcome.error)
    ),
    status: 'error',
    subSessionId: child.id
  }
}

// ---------------- questionário (ask_user) ----------------

/**
 * ask_user: valida, resolve as imagens (store de anexos), mostra o questionário (sessão
 * 'awaiting_input') e espera. Respondeu → texto compacto + respostas estruturadas no meta.
 * Cancelou (Esc / Parar / ⚡ → abort do signal) → `[O usuário não respondeu ao questionário]`; o
 * abort faz o loop parar (Parar/Esc: turno termina, sem nova chamada; ⚡: entra a mensagem forçada).
 */
async function runAskUser(
  session: Session,
  chat: Chat,
  toolCallId: string,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<Omit<ToolOutcome, 'durationMs'>> {
  if (session.depth !== 0)
    return {
      content:
        'Erro: subagentes não podem perguntar ao usuário. Decida sozinho ou devolva a dúvida no resultado final.',
      status: 'error'
    }
  const parsed = parseAskUserArgs(args)
  if ('error' in parsed) return { content: parsed.error, status: 'error' }
  let resolved
  try {
    resolved = await resolveAskUserQuestions(parsed.questions, {
      root: chat.config.cwd,
      confine: chat.config.confineToRoot !== false,
      signal
    })
  } catch (e) {
    if (signal.aborted) return { content: ASK_USER_NOT_ANSWERED, status: 'cancelled' }
    return { content: `Erro: ${errMsg(e)}`, status: 'error' }
  }
  const { questions, notes } = resolved
  const tail = notes.length ? `\n\n${notes.join('\n')}` : ''
  const rec = (r: Omit<AskUserRecord, 'questions' | 'notes'>): AskUserRecord => ({
    questions,
    ...r,
    ...(notes.length ? { notes } : {})
  })
  if (signal.aborted)
    return {
      content: ASK_USER_NOT_ANSWERED + tail,
      status: 'cancelled',
      askUser: rec({ outcome: 'cancelled' })
    }
  setStatus(session.id, 'awaiting_input')
  const outcome = await requestQuestion(
    {
      chatId: chat.id,
      sessionId: session.id,
      toolCallId,
      questions,
      ...(notes.length ? { notes } : {})
    },
    signal
  )
  if (outcome.kind === 'cancel' || signal.aborted)
    return {
      content: ASK_USER_NOT_ANSWERED + tail,
      status: 'cancelled',
      askUser: rec({ outcome: 'cancelled' })
    }
  setStatus(session.id, 'running')
  const max = toolOutputLimit(chat, session)
  return {
    content: truncateHeadTail(formatAskUserResult(questions, outcome.answers, notes), max, 0.5),
    status: 'ok',
    askUser: rec({ outcome: 'answered', answers: outcome.answers })
  }
}

// ---------------- falha de conexão (Tentar de novo / Cancelar) ----------------

/**
 * Chamada ao modelo falhou por erro de rede: sessão 'awaiting_retry' + card bloqueante até o
 * usuário decidir. Subagentes também esperam aqui (o pai bloqueante continua esperando o delegate).
 */
async function awaitRetryDecision(
  st: RunState,
  session: Session,
  chat: Chat,
  provider: Provider,
  error: unknown,
  signal: AbortSignal
): Promise<RetryOutcome> {
  if (shuttingDown || signal.aborted) return 'cancel'
  dbg('network fail → card', session.id.slice(0, 8), errMsg(error))
  setStatus(session.id, 'awaiting_retry')
  const outcome = await requestRetry(
    {
      chatId: chat.id,
      sessionId: session.id,
      error: connectionErrorText(error),
      model: session.model,
      providerName: provider.name
    },
    signal
  )
  if (outcome === 'retry' && !signal.aborted && runs.get(st.sessionId) === st)
    setStatus(session.id, 'running')
  return signal.aborted ? 'cancel' : outcome
}

// ---------------- agendamentos (schedule / schedule_list / schedule_stop) ----------------

/** O que o `schedule` pode agendar nesta sessão: as tools disponíveis, fora as não agendáveis. */
function scheduleParseCtx(gateChat: Chat, session: Session): ParseScheduleCtx {
  let avail: Set<string> | null = null
  return {
    now: Date.now(),
    toolAvailable: (n) =>
      isSchedulable(n) && (avail ??= new Set(availableTools(gateChat, session))).has(n)
  }
}

/**
 * Nível de aprovação que a tool agendada teria se fosse chamada agora (o `schedule` usa o mais
 * restritivo entre ele e o item "Agendamentos"): mesmas regras do gate — "Sempre permitir" roda
 * (a blacklist não vale), caminho protegido pergunta, leitura e whitelist rodam, blacklist bloqueia.
 */
async function scheduledToolLevel(
  chat: Chat,
  session: Session,
  gateChat: Chat,
  tool: ScheduleTool
): Promise<{ level: GateLevel } | { blocked: string }> {
  const settings = getApprovalSettings()
  const entry = mcpEntryFor(gateChat, session, tool.name)
  if (entry) {
    const server = mcpRepo.get(entry.serverId)
    const m = server ? mcpApprovalMode(server, entry.tool.name) : 'ask'
    return { level: m === 'always' ? 'run' : m === 'smart' ? 'judge' : 'ask' }
  }
  const name = tool.name as ToolName
  const item = toolItemFor(name, tool.args)
  if (!item) return { level: 'run' }
  const mode = effectiveMode(chat.config, settings.modes, item)
  const safety = safetyCtxFor(chat, session, name)
  if (isListItem(item)) {
    const ev = evaluateLists(item, tool.args, settings.lists, safety)
    if (mode === 'always') return { level: ev.protected ? 'ask' : 'run' }
    if (ev.blocked) return { blocked: blockedText(item, ev.blocked) }
    if (ev.protected) return { level: 'ask' }
    if (ev.readOnly || ev.allAllowed) return { level: 'run' }
    return { level: mode === 'smart' ? 'judge' : 'ask' }
  }
  if (name === 'write_file' || name === 'edit_file') {
    const f = await fileGateInfo(chat, tool.args, safety).catch(() => ({ inside: false }) as const)
    if ('protectedPath' in f && f.protectedPath) return { level: 'ask' }
  }
  return { level: mode === 'always' ? 'run' : mode === 'smart' ? 'judge' : 'ask' }
}

/** Contexto do juiz para o `schedule` (no lugar de {{commands}}): quando e o que vai rodar sozinho. */
function scheduleJudgeInfo(spec: ScheduleSpec): string {
  const lines = [
    `Agendamento: ${fmtRepeat(spec)}, ${spec.everyMs ? 'a partir de' : 'em'} ${fmtLocalDateTime(spec.startAt)} — roda SOZINHO enquanto o app estiver aberto, sem nova confirmação a cada disparo.`
  ]
  if (spec.tool)
    lines.push(
      `Ferramenta executada em cada disparo: ${spec.tool.name} ${JSON.stringify(spec.tool.args)}`
    )
  if (spec.message) lines.push(`Lembrete entregue ao agente: ${spec.message}`)
  return lines.join('\n')
}

function runScheduleCreate(
  chat: Chat,
  session: Session,
  gateChat: Chat,
  args: Record<string, unknown>
): Omit<ToolOutcome, 'durationMs'> {
  if (session.depth > 0)
    return { content: 'Erro: só a sessão principal do chat pode agendar.', status: 'error' }
  // de novo, com o relógio de agora: "in" conta a partir da aprovação (o card pode ter esperado)
  const parsed = parseScheduleArgs(args, scheduleParseCtx(gateChat, session))
  if ('error' in parsed) return { content: parsed.error, status: 'error' }
  try {
    const s = scheduler().create(parsed.ok, chat.id, chat.mainSessionId)
    return { content: scheduleCreatedText(s, Date.now()), status: 'ok' }
  } catch (e) {
    return { content: errMsg(e), status: 'error' }
  }
}

function runScheduleList(
  chat: Chat,
  args: Record<string, unknown>
): Omit<ToolOutcome, 'durationMs'> {
  const { ids, invalid } = scheduleIdsArg(args)
  const text = formatScheduleList(scheduler().list(chat.id), ids, Date.now())
  const bad = invalid.length
    ? `\n[ids inválidos ignorados: ${invalid.map((x) => JSON.stringify(x)).join(', ')} — o formato é "sch-xxxxx"]`
    : ''
  return { content: `${text}${bad}`, status: 'ok' }
}

function runScheduleStop(
  chat: Chat,
  args: Record<string, unknown>
): Omit<ToolOutcome, 'durationMs'> {
  const { ids, invalid } = scheduleIdsArg(args)
  if (!ids.length)
    return {
      content: `Erro: diga quais agendamentos parar em "ids" (ex.: ["sch-4f2kq"]; veja com schedule_list).${invalid.length ? ` Inválidos: ${invalid.join(', ')}.` : ''}`,
      status: 'error'
    }
  const r = scheduler().stop(chat.id, ids, 'agent')
  const lines: string[] = []
  if (r.stopped.length)
    lines.push(
      `Parado${r.stopped.length > 1 ? 's' : ''} (não ${r.stopped.length > 1 ? 'disparam' : 'dispara'} mais): ${r.stopped.map((s) => `${s.id} "${s.title}"`).join(', ')}.`
    )
  for (const s of r.already)
    lines.push(`${s.id}: já estava encerrado (${END_REASON_TEXT[s.endReason ?? 'completed']}).`)
  if (r.missing.length) lines.push(`Não encontrados neste chat: ${r.missing.join(', ')}.`)
  if (invalid.length) lines.push(`Ids inválidos ignorados: ${invalid.join(', ')}.`)
  return {
    content: lines.join('\n'),
    status: r.stopped.length || r.already.length ? 'ok' : 'error'
  }
}

/** Disparo de um agendamento → sessão principal (acorda; rodando → fila, substituindo o anterior). */
function deliverScheduled(
  s: ScheduleInfo,
  text: string,
  meta: MessageMeta,
  replaceQueuedId?: string
): { queuedId?: string } {
  const session = sessionsRepo.get(s.sessionId)
  if (!session || shuttingDown) return {}
  if (replaceQueuedId) takeQueued(replaceQueuedId)
  const d = deliverToSession(session, text, meta)
  const fresh = chatsRepo.get(session.chatId)
  if (fresh) emit({ type: 'chat-updated', chat: fresh })
  return d.queuedId ? { queuedId: d.queuedId } : {}
}

/**
 * Aviso de agendamentos cancelados, sem acordar o agente: sessão rodando → fila (entra no próximo
 * passo); parada (ou o app fechando, depois de o runner reparar o fim do histórico) → gravado.
 */
function appendScheduleNotice(sessionId: string, text: string, meta: MessageMeta): boolean {
  if (!sessionsRepo.get(sessionId)) return false
  if (!shuttingDown && runs.has(sessionId)) {
    enqueue(sessionId, text, [], meta)
    wakeSession(sessionId)
    return true
  }
  const m = messagesRepo.append(sessionId, { role: 'user', content: text }, meta)
  emit({ type: 'message-added', message: m })
  return true
}

/** Texto do resultado de uma tool (as partes de mídia não vão no disparo — só a menção). */
function outcomeText(
  r: { content: string; parts?: ContentPart[] },
  reader: FileReader = 'read_file'
): string {
  if (!r.parts?.length) return r.content
  const text = r.parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
  return `${text || r.content}\n[mídia do resultado omitida no agendamento — leia com ${reader} se precisar]`
}

/**
 * Roda a tool de um agendamento no horário (fora de um turno, sem card): a aprovação foi a da
 * criação. Antes, as mesmas checagens que podem ter mudado: a tool ainda está no chat e a blacklist
 * (fora do "Sempre permitir") não a bloqueia — senão o agendamento para.
 */
async function runScheduledTool(
  s: ScheduleInfo,
  signal: AbortSignal
): Promise<ScheduledToolResult> {
  const session = sessionsRepo.get(s.sessionId)
  const chat = session ? chatsRepo.get(session.chatId) : null
  if (!session || !chat || !s.tool) return { unavailable: 'O chat não existe mais.' }
  const name = (TOOL_ALIASES[s.tool.name] ?? s.tool.name) as ToolName
  // `process_start` antigo = o `shell` com background (protocolo 1.24.0)
  const args = s.tool.name === 'process_start' ? legacyShellArgs(s.tool.args) : s.tool.args
  if (!isSchedulable(name) || !availableTools(chat, session).includes(name))
    return { unavailable: `A ferramenta ${name} não está mais disponível neste chat.` }
  const settings = getApprovalSettings()
  const item = toolItemFor(name, args)
  if (isListItem(item) && effectiveMode(chat.config, settings.modes, item) !== 'always') {
    const ev = evaluateLists(item, args, settings.lists, safetyCtxFor(chat, session, name))
    if (ev.blocked) return { unavailable: `${blockedText(item, ev.blocked)}.` }
  }
  const t0 = Date.now()
  const toolCallId = `sched_${s.id}_${s.runs + 1}`
  const fin = (r: {
    content: string
    status: string
    parts?: ContentPart[]
  }): ScheduledToolResult => ({
    status: r.status === 'ok' ? 'ok' : r.status === 'denied' ? 'denied' : 'error',
    content: outcomeText(r, readerFor(chat, session)),
    durationMs: Date.now() - t0
  })
  try {
    if (MEMORY_TOOL_NAMES.includes(name)) return fin(runMemoryToolFor(chat, session, name, args))
    const entry = mcpEntryFor(chat, session, name)
    if (entry) {
      const owner = { chatId: chat.id, sessionId: session.id, toolCallId }
      const r = await runToolImpl((a, c) => runMcpTool(entry, a, c, owner), args, {
        cwd: chat.config.cwd,
        maxOutput: toolOutputLimit(chat, session),
        spillChars: settingsRepo.get<number>(TOOL_SPILL_SETTING) ?? undefined,
        reader: readerFor(chat, session),
        toolCallId,
        signal
      })
      return fin(r)
    }
    // o shell do agendamento é dele (começa na raiz; o `cd` de um disparo vale para os seguintes)
    const shell = shellStateFor(`schedule:${s.id}`, chat.config.cwd)
    const r = await runLocalTool(
      name,
      args,
      await localToolContext(chat, session, name, toolCallId, signal, { shell })
    )
    return fin(r)
  } catch (e) {
    if (signal.aborted || (e as Error).name === 'AbortError')
      return { status: 'error', content: CANCELLED_TEXT, durationMs: Date.now() - t0 }
    return { status: 'error', content: `Erro: ${errMsg(e)}`, durationMs: Date.now() - t0 }
  }
}

setScheduleRunnerHost({
  sessionOk: (s) => {
    const session = sessionsRepo.get(s.sessionId)
    return !!session && !!chatsRepo.get(session.chatId)
  },
  runTool: runScheduledTool,
  isQueued: (sid, qid) => isQueued(sid, qid),
  deliver: deliverScheduled,
  notice: appendScheduleNotice
})

// ---------------- shell em segundo plano: aviso de término (protocolo 1.24.0, §4.3.8) ----------------

/**
 * Comando do `shell` em segundo plano terminou (tools/processes.ts): a mensagem `shell-done` (role
 * user, synthetic, `meta.shellJob`) na sessão que o iniciou. Terminou sozinho ou foi parado pelo
 * usuário → como um disparo de agendamento: sessão rodando → fila (entra no próximo passo); ociosa →
 * começa um turno. Morto porque o app fechou (entregue no início seguinte) → só gravado, sem acordar
 * (como os avisos de agendamentos cancelados): o modelo o vê na próxima request.
 */
function deliverShellDone(e: ShellJobEndEvent): void {
  if (shuttingDown) return
  const session = e.sessionId ? sessionsRepo.get(e.sessionId) : null
  const chat = session ? chatsRepo.get(session.chatId) : null
  if (!session || !chat || chat.id !== e.chatId) return
  const reader = readerFor(chat, session)
  const text = shellDoneText(e.job, e.tail, {
    logHint: e.inMemory
      ? `shell_logs id=${e.job.id} (pattern, since_line), ${reader} ou search_files`
      : `${reader} ou search_files`,
    ...(e.notes?.length ? { notes: e.notes } : {})
  })
  const meta: MessageMeta = { kind: 'shell-done', synthetic: true, shellJob: e.job }
  if (isEnvironment(chat)) {
    // comando do assistente externo: ele acompanha por shell_logs — nunca acorda um modelo daqui
    append(session.id, { role: 'user', content: text }, meta)
  } else if (e.job.endedBy !== 'app-closed') {
    deliverToSession(session, text, meta)
  } else if (runs.has(session.id)) {
    enqueue(session.id, text, [], meta)
    wakeSession(session.id)
  } else {
    repairTail(session.id, 'app-closed')
    const m = messagesRepo.append(session.id, { role: 'user', content: text }, meta)
    emit({ type: 'message-added', message: m })
  }
  const fresh = chatsRepo.get(session.chatId)
  if (fresh) emit({ type: 'chat-updated', chat: fresh })
}

setShellJobEndHandler(deliverShellDone)

// ---------------- ambiente MCP (protocolo 1.30.0, §25; @shared/mcpEnvironment) ----------------
// As tools que um assistente de fora (ex.: Claude Duet) pede num ambiente: cada chamada entra no
// histórico dele e passa pelo MESMO `executeTool` (listas, Smart-Approve, cards). Nenhum modelo roda
// ali, fora o juiz. Quem recebe as chamadas e espera por elas é sync/mcpAccess.ts.

/** Chamadas em andamento por sessão. */
const externalRuns = new Map<string, Set<AbortController>>()

function assertAgent(session: Pick<Session, 'chatId'>): void {
  if (isEnvironment(chatsRepo.get(session.chatId)))
    throw new Error('Este é um ambiente MCP: não há um agente aqui para responder.')
}

function abortExternal(sessionId: string): void {
  for (const c of externalRuns.get(sessionId) ?? []) c.abort()
}

/** Tools com um caminho em `path`. */
const ENVIRONMENT_PATH_TOOLS = new Set<ToolName>([
  'read_file',
  'list_dir',
  'search_files',
  'find_files',
  'write_file',
  'edit_file'
])

/** Uma tool pedida pelo assistente. `record: false` = consulta repetida, fora do histórico. */
export async function runExternalTool(
  chatId: string,
  callId: string,
  name: ToolName,
  args: Record<string, unknown>,
  signal: AbortSignal,
  record = true
): Promise<CallToolResult> {
  const chat = chatsRepo.get(chatId)
  const session = isEnvironment(chat) ? sessionsRepo.get(chat!.mainSessionId) : null
  if (!session || shuttingDown) return outcomeToMcp('Erro: ambiente não encontrado.', true)
  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const active = externalRuns.get(session.id) ?? new Set<AbortController>()
  externalRuns.set(session.id, active.add(controller))
  if (record) setStatus(session.id, 'running')
  const call: ToolCall = {
    id: callId,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) }
  }
  const st: RunState = {
    sessionId: session.id,
    chatId,
    depth: session.depth,
    controller,
    stopRequested: false,
    forced: [],
    done: Promise.resolve({ kind: 'final', text: '' }),
    compact: null,
    compactOnly: false,
    autoCompactTried: false
  }
  // apagado, ou o app fechando (shutdownRunner já fechou o histórico)
  const alive = (): boolean => !shuttingDown && !!sessionsRepo.get(session.id)
  try {
    if (record) append(session.id, { role: 'assistant', content: null, tool_calls: [call] })
    const out = await executeTool(st, session, call.id, name, args, controller.signal)
    if (record && alive()) appendToolOutcome(session, call, out)
    const content = out.parts?.length
      ? expandAttachments([{ role: 'tool', tool_call_id: call.id, content: out.parts }])[0].content
      : out.content
    return outcomeToMcp(content as string | ContentPart[], out.status !== 'ok')
  } finally {
    signal.removeEventListener('abort', onAbort)
    active.delete(controller)
    if (!active.size) {
      externalRuns.delete(session.id)
      if (alive() && sessionsRepo.get(session.id)?.status !== 'idle') setStatus(session.id, 'idle')
    }
  }
}

/** Esta chamada espera a aprovação do usuário? */
export const externalAwaitsApproval = (callId: string): boolean =>
  listApprovals().some((a) => a.toolCallId === callId)

/** O ambiente como o acesso por MCP o vê; null = não existe (ou é um chat comum). */
export function externalEnvironment(chatId: string): ExternalEnvironment | null {
  const chat = chatsRepo.get(chatId)
  const env = chat?.config.mcpEnvironment
  if (!chat || !env) return null
  return {
    id: chat.id,
    title: chat.title || 'Ambiente MCP',
    root: chat.config.cwd,
    description: env.description ?? '',
    paused: !!env.paused,
    anywhere: chat.config.confineToRoot === false
  }
}

export interface ExternalEnvironment {
  id: string
  title: string
  root: string
  description: string
  paused: boolean
  /** Pode trabalhar fora da pasta sem perguntar. */
  anywhere: boolean
}

export const externalEnvironments = (): ExternalEnvironment[] =>
  chatsRepo.environmentIds().flatMap((id) => externalEnvironment(id) ?? [])

// ---------------- chats: get_chat_info / list_chats / send_to_chat ----------------

/** Estado de um chat para list_chats: aprovação pendente > alguma sessão rodando > ocioso. */
function chatStatus(chatId: string): ChatListEntry['status'] {
  if (listApprovals().some((a) => a.chatId === chatId)) return 'awaiting_approval'
  if (listQuestions().some((q) => q.chatId === chatId)) return 'awaiting_input'
  if (listRetries().some((q) => q.chatId === chatId)) return 'awaiting_retry'
  for (const st of runs.values()) if (st.chatId === chatId) return 'running'
  return 'idle'
}

function chatToolsCtx(chat: Chat, session: Session): ToolContext['chats'] {
  return {
    self: () => ({
      chatId: chat.id,
      title: chat.title,
      sessionId: session.id,
      mainSessionId: chat.mainSessionId,
      depth: session.depth,
      parentSessionId: session.parentSessionId,
      sessionTitle: session.title,
      model: session.model,
      providerName: providerFor(chat, session)?.name ?? '',
      root: chat.config.cwd,
      createdAt: chat.createdAt,
      reasoning: (() => {
        // o esforço que vale nesta sessão (o do subagente — delegate_task — ou o do chat) e o que
        // vai de fato depois do ajuste ao modelo
        const provider = providerFor(chat, session)
        return effortReport(
          chat.config.params,
          session.depth,
          messagesRepo.path(session.id),
          provider
            ? (p) =>
                filterParams(
                  p,
                  providerKind(provider),
                  provider.id,
                  session.model,
                  parseExtraBody(p.extraBody)
                ).send
            : undefined
        )
      })()
    }),
    list: () => listChatsForAgent(chat.id)
  }
}

/**
 * Chats do list_chats (protocolo 1.26.0): os deste dispositivo (como sempre) e, com `device`, os que
 * rodam agora em OUTRO dispositivo conectado — chats online cujo host está `online` e os só ao vivo
 * anunciados por ele (`formatChatList` os põe na seção "Rodam em outros dispositivos"). Online com host
 * offline/em tolerância, chat divergente e sem conexão com o servidor ficam FORA da lista (o envio
 * falharia). Sem sync instalado/ativo: tudo é deste dispositivo.
 */
function listChatsForAgent(selfId: string): ChatListEntry[] {
  const sync = interChatSync()
  const out: ChatListEntry[] = []
  for (const c of chatsRepo.list()) {
    if (isEnvironment(c)) continue
    const self = c.id === selfId
    const where = !sync || self ? ({ kind: 'here' } as const) : sync.placement(c.id)
    if (where.kind === 'hidden') continue
    out.push({
      id: c.id,
      title: c.title,
      model: c.config.model,
      status: where.kind === 'elsewhere' ? where.status : chatStatus(c.id),
      updatedAt: c.updatedAt,
      self,
      ...(where.kind === 'elsewhere' ? { device: where.device } : {})
    })
  }
  for (const l of sync?.liveChats() ?? [])
    if (l.available)
      out.push({
        id: l.id,
        title: l.title,
        model: l.model,
        status: l.status,
        updatedAt: l.updatedAt,
        self: false,
        device: l.device
      })
  // mais recentes primeiro (os só ao vivo entram no meio dos online)
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Esperas em andamento (send_to_chat com wait_for_reply): chat que espera → chat aguardado. */
const waitEdges: (WaitEdge & { id: number })[] = []
let waitSeq = 0

/** Destino do send_to_chat: um chat guardado aqui, ou um só ao vivo de OUTRO dispositivo (1.26.0). */
type ChatTarget = { chat: Chat } | { live: RemoteLiveChat }

/**
 * Id exato ou prefixo único (≥ 4 caracteres) — modelos às vezes abreviam UUIDs. Vale para os chats
 * daqui e para os só ao vivo de outros dispositivos (mesmo os em reconexão: o envio dá o motivo);
 * o prefixo ambíguo conta os dois grupos juntos.
 */
function resolveChatRef(ref: string): ChatTarget | 'ambiguous' | null {
  const exact = chatsRepo.get(ref)
  if (exact) return isEnvironment(exact) ? null : { chat: exact }
  const lives = interChatSync()?.liveChats() ?? []
  const exactLive = lives.find((l) => l.id === ref)
  if (exactLive) return { live: exactLive }
  const r = ref.toLowerCase()
  if (r.length < 4) return null
  const m: ChatTarget[] = [
    ...chatsRepo
      .list()
      .filter((c) => c.id.startsWith(r) && !isEnvironment(c))
      .map((chat) => ({ chat })),
    ...lives.filter((l) => l.id.startsWith(r)).map((live) => ({ live }))
  ]
  return m.length === 1 ? m[0] : m.length > 1 ? 'ambiguous' : null
}

/**
 * Entrega uma mensagem `role: user` a uma sessão como se o usuário a digitasse: rodando (ou
 * dormindo) → fila, injetada no próximo limite de passo; ociosa → inicia um turno. Subsessão
 * retomada → a nova resposta final volta ao pai como callback (atualização). `wake=false` só
 * registra a mensagem numa sessão parada (não inicia turno).
 */
function deliverToSession(
  session: Session,
  text: string,
  meta: MessageMeta,
  wake = true,
  attachments: AttachmentInfo[] = [],
  skillParts: ContentPart[] = []
): { queuedId?: string; run?: RunState } {
  assertAgent(session)
  const cur = runs.get(session.id)
  if (cur) {
    const q = enqueue(session.id, text, attachments, meta, skillParts)
    wakeSession(session.id)
    return { queuedId: q.id, run: cur }
  }
  repairTail(session.id)
  appendUser(session, text, meta, attachments, skillParts)
  if (!wake) return {}
  const run = startLoop(session)
  if (session.depth > 0 && session.parentSessionId) attachReport(run, session, true)
  return { run }
}

function lastAssistantText(sessionId: string): string {
  const msgs = messagesRepo.path(sessionId)
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.message.role === 'assistant' && !isDisplayOnly(m.meta)) return m.message.content ?? ''
  }
  return ''
}

/** Fim de `done`, timeout (ms) ou abort do chamador (rejeita com AbortError). */
function raceDone<T>(done: Promise<T>, ms: number, signal: AbortSignal): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    if (ms <= 0) return resolve('timeout')
    const cleanup = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = (): void => {
      cleanup()
      reject(abortError())
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve('timeout')
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
    void done.then((o) => {
      cleanup()
      resolve(o)
    })
  })
}

type TurnWait = (LoopOutcome | { kind: 'timeout' } | { kind: 'undelivered' }) & { run?: RunState }

/**
 * Aguarda o turno do chat de destino que vai tratar a mensagem entregue terminar. Se ela ficou na
 * fila e o loop acabou sem entregá-la (Parar), devolve 'undelivered'.
 */
async function waitForTurn(
  sessionId: string,
  queuedId: string | undefined,
  signal: AbortSignal,
  ms: number
): Promise<TurnWait> {
  const deadline = Date.now() + ms
  for (;;) {
    if (signal.aborted) throw abortError()
    const st = runs.get(sessionId)
    if (!st) {
      if (queuedId && isQueued(sessionId, queuedId)) return { kind: 'undelivered' }
      return { kind: 'final', text: lastAssistantText(sessionId) }
    }
    const r = await raceDone(st.done, deadline - Date.now(), signal)
    if (r === 'timeout') return { kind: 'timeout', run: st }
    if (queuedId && isQueued(sessionId, queuedId)) {
      const again = runs.get(sessionId)
      if (again && again !== st) continue
      return { kind: 'undelivered' }
    }
    return { ...r, run: st }
  }
}

// ---------------- entrega do send_to_chat entre dispositivos (sync) ----------------
// O sync instala `InterChatSync` (./interChatSync.ts): decide se o destino roda aqui (entrega local) ou
// em outro dispositivo (comando `send` ao host) e lança com o motivo quando não dá para entregar (host
// offline, chat divergente, sem conexão com o chat rodando em outro lugar) — entregar localmente
// nesses casos criaria conteúdo só deste dispositivo e levaria à divergência.

/**
 * `send` remoto com origem entre chats (protocolo ≥ 1.6.0, §8.6) executado neste host: grava a
 * mensagem com o meta inter-chat (como a entrega local do send_to_chat), então a cadeia de saltos
 * continua contada aqui (só exibição desde 1.27.0) e a recebida entra na janela por par.
 */
export function deliverInterChat(
  sessionId: string,
  text: string,
  meta: InterChatSendMeta
): { queued: boolean } {
  const session = sessionsRepo.get(sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  if (!text.trim()) throw new Error('Mensagem vazia.')
  const d = deliverToSession(session, text, {
    kind: 'inter-chat',
    fromChatId: meta.fromChatId,
    ...(meta.fromSessionId ? { fromSessionId: meta.fromSessionId } : {}),
    fromChatTitle: meta.fromChatTitle,
    interChatHops: meta.interChatHops
  })
  // janela por par (1.27.0): a recebida conta para a resposta deste chat ao remetente
  interChatRates.record(meta.fromChatId, session.chatId)
  const fresh = chatsRepo.get(session.chatId)
  if (fresh) emit({ type: 'chat-updated', chat: fresh })
  return { queued: !!d.queuedId }
}

async function runSendToChat(
  session: Session,
  chat: Chat,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<Omit<ToolOutcome, 'durationMs'>> {
  const fail = (content: string, targetChatId?: string): Omit<ToolOutcome, 'durationMs'> => ({
    content,
    status: 'error',
    ...(targetChatId ? { targetChatId } : {})
  })
  const ref = typeof args.chat_id === 'string' ? args.chat_id.trim() : ''
  const message = typeof args.message === 'string' ? args.message.trim() : ''
  if (!ref)
    return fail('Erro: argumento obrigatório "chat_id" ausente. Use list_chats para ver os ids.')
  if (!message) return fail('Erro: argumento obrigatório "message" ausente ou vazio.')
  const found = resolveChatRef(ref)
  if (found === 'ambiguous')
    return fail(
      `Erro: "${ref}" corresponde a mais de um chat. Use o id completo (veja list_chats).`
    )
  if (!found) return fail(`Erro: chat não encontrado: "${ref}". Use list_chats para ver os ids.`)
  // destino guardado aqui (`target`, com sessão principal) ou só ao vivo de outro dispositivo (`liveTarget`)
  const liveTarget = 'live' in found ? found.live : null
  const target = 'chat' in found ? found.chat : null
  const targetId = liveTarget ? liveTarget.id : target!.id
  const targetTitle = liveTarget ? liveTarget.title : target!.title
  if (targetId === chat.id)
    return fail(
      'Erro: não é possível enviar uma mensagem para o próprio chat. Para falar com o usuário, responda normalmente.',
      targetId
    )
  const tname = `"${targetTitle || 'Novo chat'}" (id ${targetId})`
  const targetSession = target ? sessionsRepo.get(target.mainSessionId) : null
  if (target && !targetSession)
    return fail(`Erro: o chat ${tname} não tem sessão principal.`, targetId)

  // saltos da cadeia (só exibição; o limite é a janela por par, logo antes da entrega)
  const { hops } = nextInterChatHops(messagesRepo.path(chat.mainSessionId))
  const wantWait = args.wait_for_reply === true || args.wait_for_reply === 'true'
  const rawT = typeof args.timeout_s === 'number' ? args.timeout_s : Number(args.timeout_s)
  const timeoutS =
    Number.isFinite(rawT) && rawT > 0
      ? Math.min(LIMITS.interChatMaxTimeoutS, Math.max(1, Math.round(rawT)))
      : LIMITS.interChatDefaultTimeoutS

  // Onde o destino roda: aqui (entrega local) ou em outro dispositivo (comando `send` ao host). Lança
  // com o motivo quando não dá para entregar (host offline, divergente, sem conexão…) — sem fila.
  const sync = interChatSync()
  let plan: InterChatPlan = { kind: 'local' }
  try {
    if (liveTarget) {
      if (!sync) throw new Error('sem sincronização ativa neste dispositivo.')
      plan = await sync.plan(liveTarget.id, null)
    } else if (sync) plan = await sync.plan(target!.id, target!.mainSessionId)
  } catch (e) {
    return fail(
      `Erro: não foi possível entregar ao chat ${tname}${liveTarget ? ` (roda em ${liveTarget.device})` : ''}: ${(e as Error).message} A mensagem NÃO foi enviada.`,
      targetId
    )
  }
  if (liveTarget && plan.kind !== 'remote')
    return fail(
      `Erro: não foi possível entregar ao chat ${tname}: ele roda em outro dispositivo e não há conexão com ele. A mensagem NÃO foi enviada.`,
      targetId
    )
  // Destino em outro dispositivo: NUNCA espera (a rede pode oscilar no meio) — a mensagem vai e a
  // resposta, se o agente de lá quiser, volta como mensagem entre chats (que acorda este chat).
  const remote = plan.kind === 'remote' ? plan : null
  const wait = wantWait && !remote
  if (wait && wouldCreateWaitCycle(waitEdges, chat.id, targetId))
    return fail(
      `Erro: ciclo de espera — o chat ${tname} já está aguardando (direta ou indiretamente) uma resposta deste chat; aguardá-lo travaria os dois. A mensagem NÃO foi enviada. Responda normalmente (sua resposta final volta para ele) ou envie sem wait_for_reply.`,
      targetId
    )

  // "Pode responder?" (§8.6): a dica de resposta só quando o destino tem o send_to_chat E o chat de
  // origem é alcançável a partir do dispositivo dele. No mesmo dispositivo a origem sempre é.
  const targetHasSend =
    remote?.canSendToChat ??
    (target && targetSession
      ? availableTools(target, targetSession).includes('send_to_chat')
      : false)
  const canReply = targetHasSend && (!remote || !!sync?.reachable(chat.id))
  const header = interChatHeader(chat.title, chat.id, {
    waitForReply: wait,
    canReply,
    waitedRemote: wantWait && !!remote
  })
  const meta: MessageMeta = {
    kind: 'inter-chat',
    fromChatId: chat.id,
    fromSessionId: session.id,
    fromChatTitle: chat.title,
    interChatHops: hops
  }
  const text = interChatText(header, message)
  // Janela por par de chats (1.27.0): conferir e registrar sem await no meio (dois envios em
  // paralelo não passam juntos); a entrega que falhar desfaz o registro.
  const rate = interChatRates.check(chat.id, targetId)
  if (!rate.allowed) return fail(interChatRateError(rate, tname), targetId)
  const undoRate = interChatRates.record(chat.id, targetId)
  if (remote) {
    let queued: boolean
    try {
      queued = (
        await remote.deliver(text, {
          kind: 'inter-chat',
          fromChatId: chat.id,
          fromSessionId: session.id,
          fromChatTitle: chat.title,
          interChatHops: hops
        })
      ).queued
    } catch (e) {
      undoRate()
      return fail(
        `Erro: não foi possível entregar ao chat ${tname} (roda em ${remote.hostName}): ${(e as Error).message} A mensagem NÃO foi enviada.`,
        targetId
      )
    }
    const fresh = target ? chatsRepo.get(target.id) : null
    if (fresh) emit({ type: 'chat-updated', chat: fresh })
    return {
      content: [
        `Mensagem ${queued ? 'enfileirada no' : 'entregue ao'} chat ${tname}, que roda em outro dispositivo (${remote.hostName}): ${queued ? 'ele está ocupado e a recebe no próximo passo dele' : 'iniciou um turno lá'}.`,
        wantWait
          ? 'wait_for_reply só vale para chats deste dispositivo (a rede pode oscilar), então não aguardei — a mensagem foi enviada normalmente.'
          : 'Não há espera pela resposta de chats de outros dispositivos (a rede pode oscilar).',
        canReply
          ? 'Encerre o turno ou continue; se o agente de lá responder, a resposta chega como mensagem e te acorda. Não reenvie.'
          : 'O agente de lá não tem como te responder por mensagem (sem send_to_chat, ou este chat não é alcançável a partir dele): a resposta não chega. Não reenvie.'
      ].join(' '),
      status: 'ok',
      targetChatId: targetId
    }
  }
  // daqui em diante: destino deste dispositivo (sempre um chat guardado aqui, com sessão principal)
  const tsession = targetSession!
  const tchat = target!
  // registra a espera ANTES de entregar: o destino pode tentar aguardar este chat de imediato
  const edge = wait ? { id: ++waitSeq, from: chat.id, to: tchat.id } : null
  if (edge) waitEdges.push(edge)
  const done = (
    content: string,
    status: ToolOutcome['status'] = 'ok'
  ): Omit<ToolOutcome, 'durationMs'> => ({ content, status, targetChatId: tchat.id })
  try {
    let d: ReturnType<typeof deliverToSession>
    try {
      d = deliverToSession(tsession, text, meta)
    } catch (e) {
      undoRate()
      throw e
    }
    const fresh = chatsRepo.get(tchat.id)
    if (fresh) emit({ type: 'chat-updated', chat: fresh }) // sidebar: ordem / "atualizado"
    if (!wait)
      return done(
        d.queuedId
          ? `Mensagem enfileirada no chat ${tname}: ele está ocupado; será entregue no próximo passo dele. A resposta não volta automaticamente.`
          : `Mensagem entregue ao chat ${tname}: iniciou um turno lá. A resposta não volta automaticamente (use wait_for_reply=true para aguardar).`
      )
    let r: TurnWait
    try {
      r = await waitForTurn(tsession.id, d.queuedId, signal, timeoutS * 1000)
    } catch (e) {
      if (signal.aborted || (e as Error).name === 'AbortError')
        return done(
          `${CANCELLED_TEXT} A mensagem já tinha sido entregue ao chat ${tname}; a resposta ficará lá.`,
          'cancelled'
        )
      throw e
    }
    const max = toolOutputLimit(chat, session)
    switch (r.kind) {
      case 'final':
        return done(
          truncateHeadTail(
            `Resposta do chat ${tname}:\n\n${r.text.trim() || '(o chat terminou o turno sem texto)'}`,
            max,
            0.5
          )
        )
      case 'timeout':
        return done(
          `[O chat ${tname} ainda está rodando após ${timeoutS}s; a resposta ficará no chat ${tchat.id}. A mensagem foi entregue — não reenvie; verifique depois com list_chats.]`
        )
      case 'undelivered':
        return done(
          `[A mensagem ficou na fila do chat ${tname}: o turno dele foi interrompido antes de entregá-la.]`,
          'error'
        )
      case 'aborted': {
        const partial = r.partial.trim()
        return done(
          `[O turno do chat ${tname} foi interrompido antes de terminar.]${partial ? `\n\nResposta parcial:\n${truncate(partial, max)}` : ''}`,
          'error'
        )
      }
      default:
        return done(`Erro no chat ${tname}: ${r.error}`, 'error')
    }
  } finally {
    if (edge) {
      const i = waitEdges.findIndex((e) => e.id === edge.id)
      if (i !== -1) waitEdges.splice(i, 1)
    }
  }
}

// ---------------- subagentes em segundo plano / callbacks / mensagens a subagentes ----------------

function wakeSession(sessionId: string): void {
  wakers.get(sessionId)?.()
}

/**
 * Subagente que encerrou o turno com filhos em segundo plano pendentes: status 'waiting' até
 * chegar mensagem/callback na fila (ou não haver mais pendentes). Retorna true se foi abortado.
 */
async function sleepWhilePending(st: RunState): Promise<boolean> {
  setStatus(st.sessionId, 'waiting')
  while (
    reports.pending(st.sessionId).length &&
    !hasQueued(st.sessionId) &&
    !st.controller.signal.aborted
  ) {
    const sig = st.controller.signal
    await new Promise<void>((resolve) => {
      const done = (): void => {
        if (wakers.get(st.sessionId) === done) wakers.delete(st.sessionId)
        sig.removeEventListener('abort', done)
        resolve()
      }
      wakers.set(st.sessionId, done)
      sig.addEventListener('abort', done, { once: true })
    })
  }
  const aborted = st.controller.signal.aborted
  if (!aborted && !shuttingDown) setStatus(st.sessionId, 'running')
  return aborted
}

/** Registra que a execução `run` da subsessão reporta ao pai por callback quando terminar. */
function attachReport(run: RunState, session: Session, update: boolean): Report {
  const r = reports.add({
    sessionId: session.id,
    parentSessionId: session.parentSessionId ?? '',
    title: session.title,
    model: session.model,
    update
  })
  run.report = r
  reportSettled.set(
    r.id,
    run.done.then((o) => onReportDone(r, o))
  )
  return r
}

const callbackMeta = (r: Pick<Report, 'sessionId' | 'update'>): MessageMeta => ({
  kind: 'subagent-callback',
  synthetic: true,
  subSessionId: r.sessionId,
  ...(r.update ? { callbackUpdate: true } : {})
})

/**
 * Fim de uma execução que reporta ao pai: entrega o callback (fila se o pai estiver rodando;
 * acorda o pai se estiver ocioso), salvo se o resultado foi reivindicado ou a subsessão apagada.
 * Chamado na ordem em que as execuções terminam → callbacks na mesma ordem.
 */
function onReportDone(r: Report, o: LoopOutcome): void {
  if (shuttingDown) return
  try {
    if (reports.complete(r, o)) {
      const parent = sessionsRepo.get(r.parentSessionId)
      const chat = parent && chatsRepo.get(parent.chatId)
      if (parent && chat) {
        const text = callbackText(r, o, toolOutputLimit(chat, parent), worktreeNote(r.sessionId))
        const d = deliverToSession(parent, text, callbackMeta(r), !r.silent)
        reports.sent(r, d.queuedId)
      }
    }
  } catch (e) {
    console.error('[clearchat] callback de subagente', r.sessionId, e)
  } finally {
    reportSettled.delete(r.id)
    wakeSession(r.parentSessionId) // pai dormindo reavalia os pendentes
    reports.prune()
  }
}

/** Callback "(interrompido: o app foi fechado)" gravado direto no pai (sem acordá-lo). */
function appendAppClosedCallback(
  parentSessionId: string,
  r: Pick<Report, 'title' | 'sessionId' | 'model' | 'update'>
): void {
  if (!sessionsRepo.get(parentSessionId)) return
  const m = messagesRepo.append(
    parentSessionId,
    { role: 'user', content: callbackText(r, { kind: 'app-closed' }) },
    callbackMeta(r)
  )
  emit({ type: 'message-added', message: m })
}

/**
 * Para uma subsessão e todos os descendentes (inclusive em segundo plano). Os callbacks dos
 * descendentes só são registrados nos pais (também parados), sem acordá-los; o da raiz segue normal.
 */
async function stopSubtree(session: Session): Promise<void> {
  const ids = subtreeIds(sessionsRepo.list(session.chatId), [session.id])
  for (const id of ids) capture.cancel(id)
  const set = new Set(ids)
  for (const r of reports.all())
    if (set.has(r.sessionId) && r.sessionId !== session.id && !r.outcome) r.silent = true
  for (const id of ids) abortExternal(id)
  const sts = ids.map((id) => runs.get(id)).filter((x): x is RunState => !!x)
  for (const st of sts) {
    st.stopRequested = true
    if (st.forced.length) requeueFront(st.sessionId, st.forced.splice(0))
    st.controller.abort()
  }
  await Promise.all(sts.map((st) => waitDone(st)))
}

/** "Parar todos os subagentes" do chat (a sessão principal continua). */
export async function stopSubagents(chatId: string): Promise<void> {
  const all = sessionsRepo.list(chatId)
  const tops = all.filter((s) => s.depth === 1)
  await Promise.all(tops.map((s) => stopSubtree(s)))
}

/** Última atividade de uma subsessão (texto curto para check_subagents). */
function sessionTail(sessionId: string): string {
  const msgs = messagesRepo.path(sessionId)
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i].message
    if (msgs[i].meta.kind === 'error') return `erro: ${msgs[i].meta.error ?? ''}`
    if (m.role === 'assistant') {
      if (m.content?.trim()) return m.content
      if (m.tool_calls?.length)
        return `chamando ${m.tool_calls.map((t) => t.function.name).join(', ')}`
    }
    if (m.role === 'tool') return `resultado de tool (${contentText(m.content).length} caracteres)`
  }
  return ''
}

function runCheckSubagents(
  session: Session,
  chat: Chat,
  args: Record<string, unknown> = {}
): Omit<ToolOutcome, 'durationMs'> {
  if (args.messages === true || args.messages === 'true')
    return runSiblingExchanges(session, chat, args)
  const all = args.all === true || args.all === 'true'
  const kids = sessionsRepo.list(chat.id).filter((s) => s.parentSessionId === session.id)
  // padrão: só os ativos (@shared/subagentList); all=true lista todos
  const shown = all ? kids : kids.filter((k) => isActiveSubagent(k.status, runs.has(k.id)))
  const pm = messagesRepo.path(session.id)
  const rows: SubagentRow[] = shown.map((k) => {
    const rep = reports.latest(k.id)
    const toolMsg = pm.find((m) => m.message.role === 'tool' && m.meta.subSessionId === k.id)
    const background = !!toolMsg?.meta.background
    const running = runs.has(k.id)
    const hasCallback = pm.some(
      (m) => m.meta.kind === 'subagent-callback' && m.meta.subSessionId === k.id
    )
    const msgs = messagesRepo.path(k.id)
    let result: SubagentRow['result']
    if (running) result = rep ? 'pending' : 'none'
    else if (rep) result = rep.claimed || rep.callbackSent ? 'delivered' : 'pending'
    else if (background || hasCallback) result = hasCallback ? 'delivered' : 'none'
    else result = toolMsg ? 'tool' : 'none'
    return {
      id: k.id,
      title: k.title,
      model: k.model,
      status: k.status,
      background,
      startedAt: k.createdAt,
      finishedAt: running ? undefined : (rep?.finishedAt ?? msgs.at(-1)?.createdAt ?? k.createdAt),
      result,
      tail: sessionTail(k.id),
      actions: recentActions(msgs)
    }
  })
  let content = formatSubagentList(rows, Date.now(), { total: kids.length, all })
  // num subagente: os irmãos (mesmo agente pai), com quem ele pode falar por message_subagent
  if (session.depth > 0 && session.parentSessionId) {
    const sibs = sessionsRepo.children(session.parentSessionId).filter((s) => s.id !== session.id)
    content += `\n\n${formatSiblingList(sibs.map((s) => ({ id: s.id, title: s.title, status: s.status })))}`
  }
  return {
    content: truncateHeadTail(content, toolOutputLimit(chat, session), 0.5),
    status: 'ok'
  }
}

/**
 * check_subagents messages=true: mensagens trocadas entre os filhos da sessão (irmãos entre si).
 * Fonte: as mensagens 'sibling-message' / 'sibling-broadcast' persistidas nas subsessões de quem
 * recebeu (+ as ainda na fila delas); um broadcast aparece uma vez, com os destinatários.
 */
function runSiblingExchanges(
  session: Session,
  chat: Chat,
  args: Record<string, unknown>
): Omit<ToolOutcome, 'durationMs'> {
  const kids = sessionsRepo.children(session.id)
  let only: string | null = null
  const ref = typeof args.id === 'string' ? args.id.trim() : ''
  if (ref) {
    const res = resolveOwnSubagent(session, chat, ref)
    if ('error' in res) return { content: res.error, status: 'error' }
    only = res.ok.id
  }
  const byId = new Map(kids.map((k) => [k.id, k]))
  const refOf = (id: string): { id: string; title: string } => ({
    id,
    title: byId.get(id)?.title ?? sessionsRepo.get(id)?.title ?? '(apagado)'
  })
  const direct: SiblingExchange[] = []
  const broadcasts = new Map<string, SiblingExchange>()
  const add = (to: string, meta: MessageMeta, text: string, at: number, queued: boolean): void => {
    if (!isSiblingKind(meta.kind) || !meta.fromSessionId) return
    const body = splitSiblingText(text).body
    if (meta.kind === 'sibling-broadcast' && meta.broadcastId) {
      const b = broadcasts.get(meta.broadcastId)
      if (b) {
        b.to.push(refOf(to))
        b.at = Math.min(b.at, at)
        b.queued = b.queued && queued
      } else
        broadcasts.set(meta.broadcastId, {
          at,
          from: refOf(meta.fromSessionId),
          to: [refOf(to)],
          broadcast: true,
          text: body,
          queued
        })
      return
    }
    direct.push({
      at,
      from: refOf(meta.fromSessionId),
      to: [refOf(to)],
      broadcast: false,
      text: body,
      queued
    })
  }
  for (const k of kids) {
    for (const m of messagesRepo.path(k.id))
      if (m.message.role === 'user')
        add(k.id, m.meta, contentText(m.message.content), m.createdAt, false)
    for (const q of getQueue(k.id)) if (q.meta) add(k.id, q.meta, q.text, q.createdAt, true)
  }
  let items = [...direct, ...broadcasts.values()]
  if (only) items = items.filter((it) => it.from.id === only || it.to.some((t) => t.id === only))
  return {
    content: formatSiblingExchanges(items, chat.id, toolOutputLimit(chat, session)),
    status: 'ok'
  }
}

const subTitle = (s: Pick<Session, 'title' | 'id'>): string =>
  `"${s.title || 'Subagente'}" (id ${s.id})`

function resolveOwnSubagent(
  session: Session,
  chat: Chat,
  ref: string
): { ok: Session } | { error: string } {
  const r = resolveSubagentRef(sessionsRepo.list(chat.id), session.id, ref)
  if (r === null)
    return {
      error: `Erro: subagente não encontrado: "${ref}". Use check_subagents para ver os ids.`
    }
  if (r === 'ambiguous')
    return { error: `Erro: "${ref}" corresponde a mais de um subagente. Use o id completo.` }
  if (r === 'not-owned')
    return {
      error: `Erro: "${ref}" não é um subagente desta sessão — só é possível falar com os próprios subagentes (diretos ou descendentes). Use check_subagents.`
    }
  return { ok: r }
}

const clampWaitS = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n > 0
    ? Math.min(LIMITS.subagentWaitMaxS, Math.max(1, Math.round(n)))
    : LIMITS.subagentWaitDefaultS
}

/** Reivindica o resultado de uma execução: sem callback (retira da fila do pai, se já estava lá). */
function claimReport(r: Report): string {
  const c = reports.claim(r)
  if (c.queuedId && takeQueued(c.queuedId)) return ''
  return c.sent ? ' (já tinha chegado antes como mensagem)' : ''
}

async function runWaitSubagents(
  session: Session,
  chat: Chat,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<Omit<ToolOutcome, 'durationMs'>> {
  const rawIds = Array.isArray(args.ids)
    ? args.ids.filter((x): x is string => typeof x === 'string' && !!x.trim())
    : typeof args.ids === 'string' && args.ids.trim()
      ? [args.ids]
      : []
  const mode = args.mode === 'any' ? 'any' : 'all'
  const timeoutS = clampWaitS(args.timeout_s)
  const max = toolOutputLimit(chat, session)
  let targets: Report[]
  if (rawIds.length) {
    targets = []
    for (const id of rawIds) {
      const res = resolveOwnSubagent(session, chat, id)
      if ('error' in res) return { content: res.error, status: 'error' }
      const rep = reports.latest(res.ok.id)
      if (!rep || rep.parentSessionId !== session.id)
        return {
          content: `Erro: o subagente ${subTitle(res.ok)} não está em segundo plano nesta sessão (estado: ${res.ok.status}). Use check_subagents.`,
          status: 'error'
        }
      if (!targets.includes(rep)) targets.push(rep)
    }
  } else {
    targets = reports
      .forParent(session.id)
      .filter(
        (r) =>
          !r.claimed &&
          (!r.outcome ||
            !r.callbackSent ||
            (!!r.callbackQueuedId && isQueued(session.id, r.callbackQueuedId)))
      )
  }
  if (!targets.length)
    return { content: '[nenhum subagente em segundo plano pendente nesta sessão]', status: 'ok' }
  const running = targets.filter((r) => !r.outcome)
  let timedOut = false
  if (running.length) {
    const settled = running.map((r) => reportSettled.get(r.id) ?? Promise.resolve())
    const all: Promise<unknown> = mode === 'all' ? Promise.all(settled) : Promise.race(settled)
    try {
      timedOut = (await raceDone(all, timeoutS * 1000, signal)) === 'timeout'
    } catch (e) {
      if (signal.aborted || (e as Error).name === 'AbortError')
        return {
          content: `${CANCELLED_TEXT} Os subagentes continuam rodando; os resultados chegarão como mensagem.`,
          status: 'cancelled'
        }
      throw e
    }
  }
  const finished = targets.filter((r) => r.outcome)
  const parts: string[] = []
  const per = Math.max(1000, Math.floor((max - 400) / Math.max(1, targets.length)))
  for (const r of targets) {
    if (r.outcome)
      parts.push(callbackText(r, r.outcome, per, worktreeNote(r.sessionId)) + claimReport(r))
    else
      parts.push(
        `[Subagente "${r.title}" (id ${r.sessionId}) ainda rodando · ${fmtDuration(Date.now() - r.startedAt)} — o resultado chegará como mensagem]`
      )
  }
  const head = timedOut
    ? `[tempo esgotado após ${timeoutS}s: ${finished.length} de ${targets.length} subagentes terminaram]`
    : `[${finished.length} de ${targets.length} subagentes terminaram]`
  return { content: truncateHeadTail(`${head}\n\n${parts.join('\n\n')}`, max, 0.5), status: 'ok' }
}

async function runCancelSubagent(
  session: Session,
  chat: Chat,
  args: Record<string, unknown>
): Promise<Omit<ToolOutcome, 'durationMs'>> {
  const ref = typeof args.id === 'string' ? args.id.trim() : ''
  if (!ref) return { content: 'Erro: argumento obrigatório "id" ausente.', status: 'error' }
  const res = resolveOwnSubagent(session, chat, ref)
  if ('error' in res) return { content: res.error, status: 'error' }
  const target = res.ok
  if (!runs.has(target.id))
    return {
      content: `O subagente ${subTitle(target)} não está em execução (estado: ${target.status}).`,
      status: 'ok',
      subSessionId: target.id
    }
  const rep = runs.get(target.id)?.report
  await stopSubtree(target)
  return {
    content: `Subagente ${subTitle(target)} cancelado (com os subagentes dele).${rep ? ' O cancelamento chegará como mensagem de resultado.' : ''}`,
    status: 'ok',
    subSessionId: target.id
  }
}

async function runMessageSubagent(
  session: Session,
  chat: Chat,
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<Omit<ToolOutcome, 'durationMs'>> {
  const ref = typeof args.id === 'string' ? args.id.trim() : ''
  const message = typeof args.message === 'string' ? args.message.trim() : ''
  const wait = args.wait_for_reply === true || args.wait_for_reply === 'true'
  if (args.broadcast === true || args.broadcast === 'true') {
    if (!message)
      return { content: 'Erro: argumento obrigatório "message" ausente ou vazio.', status: 'error' }
    return runSiblingBroadcast(session, message, wait, isTrue(args.include_finished))
  }
  if (!ref)
    return {
      content:
        'Erro: argumento obrigatório "id" ausente (ou use broadcast=true para todos os irmãos).',
      status: 'error'
    }
  if (!message)
    return { content: 'Erro: argumento obrigatório "message" ausente ou vazio.', status: 'error' }
  const res = resolveMessageTarget(sessionsRepo.list(chat.id), session.id, ref)
  if (res === null)
    return {
      content: `Erro: subagente não encontrado: "${ref}". Use check_subagents para ver os ids.`,
      status: 'error'
    }
  if (res === 'ambiguous')
    return {
      content: `Erro: "${ref}" corresponde a mais de um subagente. Use o id completo.`,
      status: 'error'
    }
  if (res === 'not-owned')
    return {
      content: `Erro: "${ref}" não é um subagente desta sessão nem um irmão — message_subagent só alcança os próprios subagentes (diretos ou descendentes) e, num subagente, os irmãos (criados pelo mesmo agente pai). Use check_subagents.`,
      status: 'error'
    }
  if (res.relation === 'sibling') return runSiblingMessage(session, res.target, message, wait)
  const target = res.target
  const timeoutS = clampWaitS(args.timeout_s)
  const d = deliverToSession(target, parentMessageText(message), {
    kind: 'parent-message',
    fromSessionId: session.id
  })
  const out = (
    content: string,
    status: ToolOutcome['status'] = 'ok'
  ): Omit<ToolOutcome, 'durationMs'> => ({ content, status, subSessionId: target.id })
  const name = subTitle(target)
  if (!wait)
    return out(
      d.queuedId
        ? `Mensagem enfileirada para o subagente ${name}: ele está rodando e a recebe no próximo passo.`
        : `Mensagem entregue ao subagente ${name}: ele retomou o trabalho; a nova resposta final chegará como mensagem.`
    )
  let r: TurnWait
  try {
    r = await waitForTurn(target.id, d.queuedId, signal, timeoutS * 1000)
  } catch (e) {
    if (signal.aborted || (e as Error).name === 'AbortError')
      return out(
        `${CANCELLED_TEXT} A mensagem já tinha sido entregue ao subagente ${name}; a resposta chegará como mensagem.`,
        'cancelled'
      )
    throw e
  }
  // a resposta volta aqui: o callback dessa execução não é injetado de novo (se vinha para esta sessão)
  const rep = r.run?.report
  if (rep && rep.parentSessionId === session.id && r.kind !== 'timeout') claimReport(rep)
  const max = toolOutputLimit(chat, session)
  const wtNote = worktreeNote(target.id)
  switch (r.kind) {
    case 'final':
      return out(
        truncateHeadTail(
          `Resposta do subagente ${name}:\n\n${r.text.trim() || delegateEmptyText(target.model)}`,
          max,
          0.5
        ) + (wtNote ? `\n\n${wtNote}` : '')
      )
    case 'timeout':
      return out(
        `[O subagente ${name} ainda está rodando após ${timeoutS}s; a resposta chegará como mensagem.]`
      )
    case 'undelivered':
      return out(
        `[A mensagem ficou na fila do subagente ${name}: ele foi parado antes de recebê-la.]`,
        'error'
      )
    case 'aborted':
      return out(`[O subagente ${name} foi interrompido antes de responder.]`, 'error')
    default:
      return out(delegateErrorText(target.model, r.error, r.failure), 'error')
  }
}

const isTrue = (v: unknown): boolean => v === true || v === 'true'

/** Limite anti pingue-pongue entre irmãos (em memória; `now` injetável nos testes). */
export const siblingLimiter = new SlidingWindowLimiter()
const SIBLING_WINDOW_MS = (): number => LIMITS.siblingWindowS * 1000

const NO_SIBLING_WAIT =
  'Erro: wait_for_reply não vale entre subagentes irmãos (dois irmãos esperando um pelo outro travariam). Envie sem wait_for_reply: o irmão responde com message_subagent e a resposta chega como mensagem nova.'

/**
 * message_subagent para um irmão (mesmo agente pai): sem wait_for_reply; no máximo
 * LIMITS.siblingMaxPerWindow mensagens por par na janela (as duas direções somadas). Entrega igual
 * à do pai (fila se rodando/dormindo; retoma se ocioso/concluído — o resultado dessa retomada vai
 * ao AGENTE PAI como callback, como toda subsessão retomada).
 */
function runSiblingMessage(
  session: Session,
  target: Session,
  message: string,
  wait: boolean
): Omit<ToolOutcome, 'durationMs'> {
  if (wait) return { content: NO_SIBLING_WAIT, status: 'error' }
  const name = subTitle(target)
  const retryS = siblingLimiter.take(
    siblingPairKey(session.id, target.id),
    LIMITS.siblingMaxPerWindow,
    SIBLING_WINDOW_MS()
  )
  if (retryS)
    return {
      content: `Erro: você e o irmão ${name} já trocaram ${LIMITS.siblingMaxPerWindow} mensagens no último minuto (limite anti pingue-pongue). Você poderá enviar outra em ${retryS} s. Melhor: termine a sua tarefa e devolva o resultado — o agente pai coordena o resto.`,
      status: 'error'
    }
  const d = deliverToSession(target, siblingMessageText(session.title, session.id, message), {
    kind: 'sibling-message',
    fromSessionId: session.id
  })
  return {
    content: d.queuedId
      ? `Mensagem enfileirada para o irmão ${name}: ele está rodando e a recebe no próximo passo. Se precisar responder, ele usa message_subagent e a resposta chega como mensagem nova — não espere por ela se puder seguir.`
      : `Mensagem entregue ao irmão ${name}: ele estava parado e retomou o trabalho (a nova resposta final dele vai ao agente pai). Se precisar responder, ele usa message_subagent e a resposta chega como mensagem nova.`,
    status: 'ok',
    subSessionId: target.id
  }
}

/**
 * message_subagent broadcast=true: a mesma mensagem a todos os irmãos ATIVOS (loop vivo: rodando,
 * dormindo, aguardando aprovação…); com include_finished, também retoma os parados. Limite próprio
 * por remetente (LIMITS.siblingBroadcastMaxPerWindow) — não gasta a cota dos pares.
 */
function runSiblingBroadcast(
  session: Session,
  message: string,
  wait: boolean,
  includeFinished: boolean
): Omit<ToolOutcome, 'durationMs'> {
  if (wait)
    return {
      content: NO_SIBLING_WAIT.replace(
        'entre subagentes irmãos',
        'com broadcast (nem entre irmãos)'
      ),
      status: 'error'
    }
  const sibs =
    session.depth > 0 && session.parentSessionId
      ? sessionsRepo.children(session.parentSessionId).filter((s) => s.id !== session.id)
      : []
  if (!sibs.length)
    return {
      content:
        'Erro: você não tem subagentes irmãos (outras subsessões criadas pelo mesmo agente pai) — não há para quem enviar o broadcast.',
      status: 'error'
    }
  const active = sibs.filter((s) => runs.has(s.id))
  const stopped = sibs.filter((s) => !runs.has(s.id))
  const targets = includeFinished ? sibs : active
  const list = (xs: Session[]): string => xs.map((s) => subTitle(s)).join(', ')
  if (!targets.length)
    return {
      content: `Nenhum irmão ativo agora: o broadcast não foi enviado. Parados (ociosos/concluídos): ${list(stopped)}. Use include_finished=true para retomá-los (cada um roda de novo e gasta tokens) ou envie a um só com id.`,
      status: 'ok'
    }
  const retryS = siblingLimiter.take(
    `broadcast|${session.id}`,
    LIMITS.siblingBroadcastMaxPerWindow,
    SIBLING_WINDOW_MS()
  )
  if (retryS)
    return {
      content: `Erro: você já enviou ${LIMITS.siblingBroadcastMaxPerWindow} broadcasts no último minuto. Poderá enviar outro em ${retryS} s — ou mande direto a um irmão (message_subagent com id), ou termine a sua tarefa e deixe o agente pai coordenar.`,
      status: 'error'
    }
  const broadcastId = randomUUID()
  const text = siblingBroadcastText(session.title, session.id, message)
  const queued: Session[] = []
  const resumed: Session[] = []
  for (const t of targets) {
    const d = deliverToSession(t, text, {
      kind: 'sibling-broadcast',
      fromSessionId: session.id,
      broadcastId
    })
    ;(d.queuedId ? queued : resumed).push(t)
  }
  const lines = [
    `Broadcast entregue a ${targets.length} ${targets.length === 1 ? 'irmão' : 'irmãos'}.`,
    queued.length ? `Na fila (rodando; recebem no próximo passo): ${list(queued)}.` : '',
    resumed.length
      ? `Retomados (estavam parados; a nova resposta final de cada um vai ao agente pai): ${list(resumed)}.`
      : '',
    !includeFinished && stopped.length
      ? `Pulados por estarem parados (ociosos/concluídos): ${list(stopped)} — include_finished=true os retomaria.`
      : '',
    'Só quem for o destinatário responde, com message_subagent direto a você; a resposta chega como mensagem nova. Siga a sua tarefa enquanto isso.'
  ]
  return { content: lines.filter(Boolean).join('\n'), status: 'ok' }
}

/** Último diretório do shell salvo nesta sessão (restaura o `cd` do bash após reiniciar o app). */
function lastShellCwd(sessionId: string): string | undefined {
  const msgs = messagesRepo.path(sessionId)
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].meta.shellCwd) return msgs[i].meta.shellCwd
  return undefined
}

// ---------------- API pública (IPC) ----------------

/**
 * Compactar (só sessão principal; subsessões compactam sozinhas). Ociosa → roda já (loop só de
 * compactação); rodando → agenda para o próximo limite de passo.
 */
export function compact(sessionId: string, opts: CompactOptions = {}): { scheduled: boolean } {
  const session = sessionsRepo.get(sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  if (session.depth !== 0)
    throw new Error('Subsessões são somente leitura (compactam automaticamente).')
  assertAgent(session)
  const req: CompactRequest = { reason: 'manual', retry: !!opts.retry }
  const st = runs.get(sessionId)
  if (st) {
    if (st.stopRequested) throw new Error('A sessão está parando; tente novamente.')
    st.compact = req
    emit({ type: 'compaction', sessionId, state: 'scheduled' })
    return { scheduled: true }
  }
  repairTail(sessionId)
  if (!hasCompactableHistory(messagesRepo.path(sessionId)))
    throw new Error('Nada para compactar ainda (nenhuma resposta desde a última compactação).')
  startLoop(session, undefined, { compact: req, compactOnly: true })
  return { scheduled: false }
}

/**
 * Mensagem do usuário. Sessão principal ou subagente (conversa direta): rodando → fila; ociosa →
 * inicia um turno; subagente concluído → retoma e a nova resposta final volta ao pai (callback).
 */
export function send(
  sessionId: string,
  text: string,
  attachmentsInput?: AttachmentInfo[],
  skillParts: ContentPart[] = []
): { queued: boolean } {
  const session = sessionsRepo.get(sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  const attachments = validateAttachments(attachmentsInput)
  text = typeof text === 'string' ? text : ''
  if (!text.trim() && !attachments.length && !skillParts.length) throw new Error('Mensagem vazia.')
  const meta = takeUserMeta(sessionId, text)
  if (meta.openFile) {
    // arquivo selecionado (1.13.0, §4.3.8): relativo à raiz do chat NESTE host quando está dentro
    // dela, senão absoluto; inválido → a mensagem segue sem ele
    const { openFile: raw, ...rest } = meta
    const openFile = parseOpenFile(raw, chatsRepo.get(session.chatId)?.config.cwd)
    return {
      queued: !!deliverToSession(
        session,
        text,
        openFile ? { ...rest, openFile } : rest,
        true,
        attachments,
        skillParts
      ).queuedId
    }
  }
  return {
    queued: !!deliverToSession(session, text, meta, true, attachments, skillParts).queuedId
  }
}

/**
 * `send` com skills escolhidas no composer (lâmpada): os SKILL.md são lidos AGORA e viram parts
 * `<skill>` da mensagem (também na fila / ⚡). Erro legível → nada é enviado.
 */
export async function sendWithSkills(
  sessionId: string,
  text: string,
  attachmentsInput?: AttachmentInfo[],
  skillNames?: unknown
): Promise<{ queued: boolean }> {
  const session = sessionsRepo.get(sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  const chat = chatsRepo.get(session.chatId)
  if (!chat) throw new Error('Chat não encontrado.')
  validateAttachments(attachmentsInput) // falha antes de ler as skills
  const parts = await manualSkillParts(chat, skillNames)
  return send(sessionId, text, attachmentsInput, parts)
}

export function forceSend(queuedId: string): void {
  const item = takeQueued(queuedId)
  if (!item) return
  const st = runs.get(item.sessionId)
  if (st && !st.stopRequested) {
    st.forced.push(item)
    st.controller.abort()
    return
  }
  const session = sessionsRepo.get(item.sessionId)
  if (!session) return
  if (st) {
    // ainda parando: volta para a fila; o usuário pode tentar de novo
    requeueFront(item.sessionId, [item])
    return
  }
  deliverToSession(session, item.text, item.meta ?? {}, true, item.attachments, item.skillParts)
}

export function removeQueued(queuedId: string): void {
  takeQueued(queuedId)
}

export { getQueue }

async function waitDone(st: RunState, ms = 15_000): Promise<void> {
  await Promise.race([st.done.then(() => undefined), new Promise<void>((r) => setTimeout(r, ms))])
}

/**
 * Parar (botão, controle remoto, host passando o chat). `quiet` = parada interna que não é o
 * usuário cortando o turno (nova versão, ajuste da chamada de voz): sem o marcador da interrupção
 * (`RunState.quiet`).
 */
export async function stop(sessionId: string, opts: { quiet?: boolean } = {}): Promise<void> {
  // Parar também cancela o resumo da coleta de contexto (nada roda até a próxima mensagem sua)
  capture.cancel(sessionId)
  const session = sessionsRepo.get(sessionId)
  // subagente: para ele e todos os descendentes (inclusive os em segundo plano)
  if (session && session.depth > 0) return stopSubtree(session)
  abortExternal(sessionId)
  const st = runs.get(sessionId)
  if (!st) return
  st.stopRequested = true
  if (opts.quiet) st.quiet = true
  if (st.forced.length) requeueFront(sessionId, st.forced.splice(0))
  st.controller.abort()
  await waitDone(st)
}

// ---------------- chamada de voz: turno interrompido (SPEC → "Turno continuado") ----------------

/** Entrada de `amendVoiceTurn`. */
export interface VoiceTurnAmend {
  /** Mensagem do usuário que abriu o turno interrompido. */
  userMessageId: string
  /**
   * Turno CONTINUADO (o usuário voltou a falar antes de ouvir qualquer resposta): apaga a mensagem
   * do usuário e tudo depois dela (o chamador reenviará o texto unido). Ignorado (vira `false`)
   * quando o turno já executou tools — o histórico das tools fica (efeitos reais aconteceram).
   */
  dropUser: boolean
  /**
   * Sentenças efetivamente FALADAS por mensagem do assistente (id → sentenças, na ordem). Função =
   * avaliada depois de parar o turno (a resposta em streaming só vira mensagem no abort).
   */
  spoken: Record<string, string[]> | (() => Record<string, string[]>)
}

/**
 * Chamada de voz: para o turno em andamento (se rodando) e ajusta o histórico ao que o usuário
 * OUVIU — nenhuma resposta nunca falada fica no histórico (o modelo "acharia" que disse).
 * - `dropUser` (turno continuado, sem tools): apaga a mensagem do usuário e tudo depois dela;
 * - senão, para cada assistente depois dela: sem nada falado e sem tool_calls → apagada; com parte
 *   falada → conteúdo truncado ao prefixo falado (`spokenPrefix`) com `interrupted: true`; com
 *   tool_calls → as chamadas ficam (pareadas com os resultados) e o texto é truncado ao falado.
 * Tools sem resposta ganham o resultado sintético cancelado (`repairTail`). Idempotente.
 */
export async function amendVoiceTurn(
  sessionId: string,
  input: VoiceTurnAmend
): Promise<{ removed: number; truncated: number }> {
  // quieta: o histórico é ajustado aqui ao que foi ouvido (nada nunca falado fica)
  if (runs.has(sessionId)) await stop(sessionId, { quiet: true })
  const spokenBy = typeof input.spoken === 'function' ? input.spoken() : input.spoken
  const path = messagesRepo.path(sessionId)
  const idx = path.findIndex((m) => m.id === input.userMessageId)
  if (idx < 0 || path[idx].message.role !== 'user') return { removed: 0, truncated: 0 }
  const after = path.slice(idx + 1)
  const usedTools = after.some(
    (m) =>
      m.message.role === 'tool' ||
      (m.message.role === 'assistant' && (m.message.tool_calls?.length ?? 0) > 0)
  )
  let removed = 0
  let truncated = 0
  if (input.dropUser && !usedTools) {
    for (const m of [...after].reverse()) {
      await deleteMessage(m.id)
      removed++
    }
    await deleteMessage(input.userMessageId)
    return { removed: removed + 1, truncated }
  }
  for (const m of after) {
    if (m.message.role !== 'assistant' || isDisplayOnly(m.meta)) continue
    const content = typeof m.message.content === 'string' ? m.message.content : ''
    const spoken = spokenPrefix(content, spokenBy[m.id] ?? [])
    const hasCalls = (m.message.tool_calls?.length ?? 0) > 0
    if (!spoken.trim() && !hasCalls) {
      await deleteMessage(m.id)
      removed++
      continue
    }
    if (spoken === content) continue
    // cortada no meio (barge-in em palavras): "…" no fim do que foi ouvido — é o que o modelo vê
    const heard = spoken.trim() && !/[.!?…]["'”»)\]]*$/.test(spoken) ? `${spoken}…` : spoken
    if (m.meta.interrupted && content === heard) continue // idempotente (já ajustada)
    // o resto NÃO ouvido fica só para exibição (`meta.voice.unheard` — nunca vai ao modelo)
    const unheard = content.startsWith(spoken) ? content.slice(spoken.length).trim() : ''
    const voice =
      m.meta.voice || unheard
        ? {
            voice: {
              ...(m.meta.voice ?? { source: 'call' as const }),
              ...(spoken.trim() ? { spoken: 'partial' as const } : {}),
              ...(unheard ? { unheard } : {})
            }
          }
        : {}
    if (voice.voice && !spoken.trim()) delete voice.voice.spoken
    // o texto mudou: blocos nativos do provedor que não batem mais com ele saem (§4.3.8)
    const updated = messagesRepo.update(
      m.id,
      withoutStaleNative({ ...m.message, content: hasCalls && !spoken ? null : heard }),
      { ...m.meta, interrupted: true, ...voice }
    )
    emit({ type: 'message-updated', message: updated })
    truncated++
  }
  repairTail(sessionId)
  return { removed, truncated }
}

/**
 * Chamada de voz: a fala que parou o turno (turno continuado) era ruído/"uhum" — o MESMO turno
 * volta a rodar do histórico já ajustado (`amendVoiceTurn`), sem mensagem nova. Só na sessão
 * principal ociosa cujo histórico espera o assistente (termina numa mensagem do usuário ou num
 * resultado de tool). true = voltou a rodar.
 */
export function resumeVoiceTurn(sessionId: string): boolean {
  const session = sessionsRepo.get(sessionId)
  if (!session || session.depth !== 0 || shuttingDown || isSessionBusy(session)) return false
  const sent = activeHistory(messagesRepo.path(sessionId)).filter((m) => !isDisplayOnly(m.meta))
  const last = sent[sent.length - 1]
  if (!last || last.message.role === 'assistant') return false
  startLoop(session)
  return true
}

// ---------------- versões da conversa (ramos — src/shared/branches.ts) ----------------

/** Status em que a sessão está ocupada (turno, aprovação, questionário, card de rede, dormindo). */
const BUSY_STATUSES: readonly SessionStatus[] = [
  'running',
  'awaiting_approval',
  'awaiting_input',
  'awaiting_retry',
  'waiting'
]

const isSessionBusy = (s: Session): boolean => runs.has(s.id) || BUSY_STATUSES.includes(s.status)

/** O que está em `from` e sai do caminho ao passar para `to` (tudo depois do ponto de divergência). */
const leftBehind = (from: StoredMessage[], to: StoredMessage[]): StoredMessage[] => {
  const keep = new Set(to.map((m) => m.id))
  return from.filter((m) => !keep.has(m.id))
}

/** Subsessões (com descendentes) nascidas destas mensagens que ainda estão rodando. */
function liveSubSessionsOf(parent: Session, msgs: StoredMessage[]): Session[] {
  const roots = subSessionRoots(parent, msgs)
  return roots.length ? subtree(parent.chatId, roots).filter((s) => runs.has(s.id)) : []
}

/**
 * Parte abandonada da conversa (nova versão por edição/regenerate): os subagentes nascidos nela
 * que ainda rodam (segundo plano / retomados) são parados SEM callback — o resultado cairia na
 * versão nova, que não os pediu; callbacks deles já na fila da principal saem também. As
 * subsessões continuam salvas (a versão antiga segue consultável).
 */
async function stopAbandonedSubagents(parent: Session, abandoned: StoredMessage[]): Promise<void> {
  const roots = subSessionRoots(parent, abandoned)
  if (!roots.length) return
  const ids = subtree(parent.chatId, roots).map((s) => s.id)
  const set = new Set(ids)
  reports.drop(ids)
  for (const q of getQueue(parent.id))
    if (q.meta?.kind === 'subagent-callback' && set.has(q.meta.subSessionId ?? '')) takeQueued(q.id)
  const live = ids.map((id) => runs.get(id)).filter((x): x is RunState => !!x)
  for (const st of live) {
    st.stopRequested = true
    st.quiet = true
    if (st.forced.length) requeueFront(st.sessionId, st.forced.splice(0))
    st.controller.abort()
  }
  await Promise.all(live.map((st) => waitDone(st, 5000)))
}

/** Para o turno em andamento (como o regenerate sempre fez) antes de criar uma versão. */
async function stopForBranch(sessionId: string): Promise<void> {
  // quieta: a resposta em andamento vai virar outra versão (o parcial com texto ainda fica)
  if (runs.has(sessionId)) await stop(sessionId, { quiet: true })
  if (runs.has(sessionId)) throw new Error('A sessão ainda está parando; tente novamente.')
}

/**
 * Troca o texto de uma mensagem do usuário mantendo os parts do app (anexos e skills carregadas,
 * na mesma ordem); o texto vira um único text part no fim (= `withText` do renderer).
 */
function withUserText(content: ApiMessage['content'], text: string): string | ContentPart[] {
  if (content == null || typeof content === 'string') return text
  const keep = content.filter(isAppPart)
  if (!keep.length) {
    if (!content.length) return text
    const first = content.find((p) => p.type === 'text') ?? { type: 'text' as const, text: '' }
    return [{ ...first, text } as ContentPart]
  }
  return text.trim() ? [...keep, { type: 'text', text }] : keep
}

/**
 * Editar uma mensagem digitada da sessão principal = NOVA VERSÃO: uma irmã com o mesmo pai (texto
 * novo; anexos/skills da original), já selecionada, e o agente roda a partir dela. A versão
 * antiga (e tudo depois dela) continua salva. Para o turno em andamento e os subagentes em
 * segundo plano da parte abandonada (sem callback). Editar acima de uma fronteira de compactação
 * volta às mensagens originais (o caminho novo não tem a fronteira; o limite de contexto segue as
 * regras de sempre: compactação automática / "Compactar e tentar de novo").
 */
export async function editBranch(messageId: string, message: ApiMessage): Promise<void> {
  const cur = messagesRepo.get(messageId)
  if (!cur) throw new Error('Mensagem não encontrada.')
  const session = sessionsRepo.get(cur.sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  if (!isBranchEditable(cur, session.depth))
    throw new Error('Só mensagens digitadas na sessão principal viram uma nova versão.')
  if (!message || typeof message !== 'object' || message.role !== 'user')
    throw new Error('Mensagem inválida.')
  const content = withUserText(cur.message.content, contentText(message.content))
  if (!contentText(content).trim() && !(Array.isArray(content) && content.length))
    throw new Error('Mensagem vazia.')
  await stopForBranch(session.id)
  if (shuttingDown) throw new Error('Aplicativo encerrando.')
  // caminho novo = ancestrais da original + a versão nova; o resto do caminho atual sai
  const now = sessionsRepo.get(session.id) ?? session
  const tree = buildTree(messagesRepo.listAll(session.id))
  const keep = new Set<string>()
  for (let p = tree.parentOf.get(cur.id) ?? null; p; p = tree.parentOf.get(p) ?? null) keep.add(p)
  const abandoned = activePath(tree, now.branchSel).filter((m) => !keep.has(m.id))
  await stopAbandonedSubagents(session, abandoned)
  if (runs.has(session.id)) throw new Error('A sessão voltou a rodar; tente novamente.')
  // a versão nova mantém os anexos (withUserText) e o arquivo selecionado da original (1.13.0)
  const m = messagesRepo.addSibling(
    cur.id,
    { role: 'user', content },
    cur.meta.openFile ? { openFile: cur.meta.openFile } : {}
  )
  emit({ type: 'message-added', message: m })
  const s = sessionsRepo.get(session.id) ?? now
  emit({ type: 'session-updated', session: s })
  chatsRepo.touch(session.chatId)
  startLoop(s)
}

/**
 * Regenerar = NOVA VERSÃO da resposta do turno que contém `messageId` (padrão: o último turno do
 * caminho ativo): `branchSel[prompt] = null` (o caminho termina no prompt; a resposta nova entra
 * como outro filho dele — a 1ª mensagem limpa o null; terminar sem nenhuma limpa em `finish`). A
 * request é a mesma do turno original (mesmos bytes → prefixo inteiro do cache). Resposta que é só
 * erro (só exibição) no fim do caminho é SUBSTITUÍDA (apagada e refeita), sem criar versão.
 */
export async function regenerate(sessionId: string, messageId?: string): Promise<void> {
  const session = sessionsRepo.get(sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  if (session.depth !== 0) throw new Error('Subsessões são somente leitura.')
  assertAgent(session)
  await stopForBranch(sessionId)
  const path = messagesRepo.path(sessionId)
  if (messageId && !path.some((m) => m.id === messageId))
    throw new Error('Esta mensagem não está na versão ativa da conversa.')
  const prompt = messageId ? turnAnchor(path, messageId) : lastTurnAnchor(path)
  if (!prompt) throw new Error('Não há mensagem do usuário para regenerar.')
  const after = path.slice(path.findIndex((m) => m.id === prompt.id) + 1)
  const response = turnResponse(path, prompt.id)
  if (
    after.length &&
    after.length === response.length &&
    response.every((m) => isDisplayOnly(m.meta))
  ) {
    for (const m of response) await deleteMessage(m.id)
  } else if (after.length) {
    await stopAbandonedSubagents(session, after)
    if (runs.has(sessionId)) throw new Error('A sessão voltou a rodar; tente novamente.')
    const cur = sessionsRepo.get(sessionId)
    if (!cur) return
    const s = sessionsRepo.setBranchSel(sessionId, { ...cur.branchSel, [prompt.id]: null })
    if (s) emit({ type: 'session-updated', session: s })
  }
  if (runs.has(sessionId) || shuttingDown) return
  startLoop(sessionsRepo.get(sessionId) ?? session)
}

/**
 * Troca de versão: o caminho ativo passa a ir por `messageId` (a seleção mínima é gravada na
 * sessão). Recusada com a sessão ocupada (o histórico do agente mudaria no meio do turno) ou com
 * subagente em segundo plano ainda rodando na parte que sai ou entra no caminho.
 */
export async function selectBranch(messageId: string): Promise<Session> {
  const cur = messagesRepo.get(messageId)
  if (!cur) throw new Error('Mensagem não encontrada.')
  const session = sessionsRepo.get(cur.sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  if (isSessionBusy(session)) throw new Error('Aguarde o agente terminar para trocar de versão.')
  const tree = buildTree(messagesRepo.listAll(session.id))
  const before = activePath(tree, session.branchSel)
  const next = activePath(tree, pruneSel(tree, selectionToReach(tree, session.branchSel, cur.id)))
  const live = liveSubSessionsOf(session, [
    ...leftBehind(before, next),
    ...leftBehind(next, before)
  ])
  if (live.length)
    throw new Error(
      `${live.length === 1 ? 'Há um subagente' : `Há ${live.length} subagentes`} em segundo plano rodando nesta versão — aguarde terminar ou pare antes de trocar de versão.`
    )
  const s = messagesRepo.select(cur.id)
  emit({ type: 'session-updated', session: s })
  return s
}

/**
 * Resposta ao card de aprovação. Pergunta simples: 'allow' | 'deny'. Card do modo Listas: `items`
 * = decisão de cada sub-comando pendente (com padrão opcional para "+ whitelist"/"+ blacklist");
 * sem `items`, 'allow' = sim para todos e 'deny' = não. Padrões inválidos → erro (nada é decidido).
 */
export function approve(
  requestId: string,
  decision: ApprovalDecision,
  items?: ApprovalItemDecision[]
): void {
  const req = getApproval(requestId)
  if (!req) return
  if (items?.length && req.check) {
    const list = req.check.item as ApprovalListItem
    for (const d of items) {
      if (!req.check.items[d.index]) throw new Error(`Item ${d.index} inexistente.`)
      if (d.pattern != null) {
        const err = validateListEntry(list, d.pattern)
        if (err) throw new Error(`Padrão inválido "${d.pattern}": ${err}`)
      }
    }
  }
  resolveApproval(requestId, { kind: decision === 'allow' ? 'allow' : 'deny', items })
}

/**
 * "Executar mesmo assim" num resultado rejeitado pelo Smart-Approve: a rejeição continua sendo o
 * resultado daquela chamada (o histórico não muda), mas (1) a próxima chamada IDÊNTICA na mesma
 * sessão roda uma vez sem juiz nem confirmação e (2) uma mensagem do usuário "Pode executar …; eu
 * aprovo." é entregue à sessão (fila se estiver rodando; senão inicia um turno).
 */
export function smartOverride(messageId: string): void {
  const msg = messagesRepo.get(messageId)
  if (!msg || msg.message.role !== 'tool') throw new Error('Mensagem não encontrada.')
  const rec = msg.meta.smartApprove
  if (!rec || rec.decision !== 'reject')
    throw new Error('Esta chamada não foi rejeitada pelo Smart-Approve.')
  if (rec.overridden) return
  const session = sessionsRepo.get(msg.sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  const toolCallId = msg.message.tool_call_id
  let call: ToolCall | undefined
  for (const m of messagesRepo.listAll(session.id)) {
    if (m.message.role === 'assistant')
      call = m.message.tool_calls?.find((t) => t.id === toolCallId) ?? call
    if (call) break
  }
  if (!call) throw new Error('Chamada original não encontrada no histórico.')
  let args: Record<string, unknown>
  try {
    args = parseToolArgs(call.function.arguments)
  } catch (e) {
    throw new Error(`Argumentos inválidos: ${errMsg(e)}`, { cause: e })
  }
  const tool = call.function.name as ToolName
  addOverride(session.id, tool, args)
  const updated = messagesRepo.update(msg.id, msg.message, {
    ...msg.meta,
    smartApprove: { ...rec, overridden: true }
  })
  emit({ type: 'message-updated', message: updated })
  deliverToSession(session, overrideMessageText(tool, args), {}, true)
}

/** "Testar" do editor: roda o juiz numa chamada de exemplo (sem sessão; nada é salvo). */
export async function smartApproveTest(input: SmartApproveTestInput): Promise<SmartApproveRecord> {
  const sa = normalizeSmartApprove(input.config.smartApprove)
  // como na execução: nos itens com listas, o juiz vê o que a whitelist já libera (contexto)
  const item = toolItemFor(input.tool, input.args)
  const lists = getApprovalSettings().lists
  const plan = isListItem(item)
    ? smartListPlan(item, input.args, lists, {
        judgeWhitelisted: sa.judgeWhitelisted,
        safety: { home: homedir(), root: input.config.cwd, cwd: input.config.cwd }
      })
    : null
  const ctx = {
    tool: input.tool,
    args: input.args,
    cwd: input.config.cwd || '~',
    confine: input.config.confineToRoot !== false,
    sandbox: !!input.config.sandboxBash && bwrapAvailable(),
    history: input.history ?? [],
    environment: {
      user: effectiveEnvironment(input.config.smartApprove, getApprovalSettings().smart),
      ...(input.captured ? { captured: input.captured } : {})
    },
    ...(plan?.kind === 'judge'
      ? {
          check: await fillScriptPreviews(
            plan.ev.check,
            input.config.cwd || homedir(),
            false,
            String((input.args as { command?: unknown } | null)?.command ?? '')
          ),
          judgeIdx: plan.judgeIdx
        }
      : {})
  }
  const provider = sa.providerId ? providersRepo.get(sa.providerId) : null
  return runJudge({
    sa,
    provider,
    chatConfig: input.config,
    maxTokens: effectiveJudgeMaxTokens(sa, getApprovalSettings().smart),
    ctx,
    signal: new AbortController().signal,
    sessionId: input.sessionId
  })
}

export function pendingApprovals(): ReturnType<typeof listApprovals> {
  return listApprovals()
}

export function pendingQuestions(): ReturnType<typeof listQuestions> {
  return listQuestions()
}

/**
 * Cancelar o questionário (Esc / "Cancelar"): o mesmo que Parar — o resultado vira
 * `[O usuário não respondeu ao questionário]` e o agente para (sem nova chamada ao modelo).
 */
export async function cancelQuestionRequest(id: string): Promise<void> {
  const q = getQuestion(id)
  if (!q) return
  if (runs.has(q.sessionId)) await stop(q.sessionId)
  cancelQuestion(id) // sem loop (não deveria acontecer): só resolve
}

export function pendingRetries(): ReturnType<typeof listRetries> {
  return listRetries()
}

/** "Tentar de novo" no card de falha de conexão: repete a mesma chamada do zero. */
export function retryRequest(id: string): void {
  if (!getRetry(id)) throw new Error('Esta falha de conexão não está mais pendente.')
  resolveRetry(id, 'retry')
}

/** "Cancelar" no card de falha de conexão: o turno termina como erro (como antes do card). */
export function cancelRetryRequest(id: string): void {
  resolveRetry(id, 'cancel')
}

export function previewRequest(sessionId: string): RequestPreview {
  const session = sessionsRepo.get(sessionId)
  if (!session) throw new Error('Sessão não encontrada.')
  // a mesma raiz que a request real (subagente isolado num worktree: a pasta da cópia)
  const chat = chatFor(session)
  if (!chat) throw new Error('Chat não encontrado.')
  const provider = providerFor(chat, session)
  if (!provider) throw new Error('Nenhum provider configurado para este chat.')
  const req = buildRequest(
    chat,
    session,
    messagesRepo.path(sessionId),
    provider,
    undefined,
    noReplayIds.has(sessionId) ? { noReplay: noReplayIds.get(sessionId) } : {}
  )
  const masked = maskRequest(req, provider.apiKey)
  // anexos: o base64 aparece encurtado (a request real leva o arquivo inteiro)
  const { body, truncated } = truncateBodyForPreview(masked.body)
  if (!truncated) return masked
  return {
    ...masked,
    body,
    notes: [
      ...(masked.notes ?? []),
      `Base64 de ${truncated} anexo${truncated > 1 ? 's' : ''} encurtado nesta visualização (…(tamanho)); a request real envia o arquivo inteiro.`
    ]
  }
}

/**
 * Busca nativa de tools (1.12.0): o modo efetivo de envio das tools de um chat (a principal, com o
 * histórico dela) ou de uma config solta (editor de persona) — o MESMO resolvedor da request.
 * `cfg` (opcional) = a config efetiva mostrada no painel (com o chat, vale no lugar da salva).
 */
export function toolSearchModeFor(input: {
  chatId?: string | null
  cfg?: ChatConfig | null
}): ToolSearchModeView {
  const saved = input.chatId ? chatsRepo.get(input.chatId) : null
  const config = input.cfg ?? saved?.config
  if (!config) throw new Error('Chat não encontrado.')
  const chat: Chat = saved
    ? { ...saved, config }
    : { id: '', title: '', mainSessionId: '', createdAt: 0, updatedAt: 0, config }
  const main = saved ? sessionsRepo.get(saved.mainSessionId) : null
  const history = main ? messagesRepo.path(main.id) : []
  const defaults = settingsRepo.get<string>('defaultProviderId')
  const provider =
    providersRepo.get(config.providerId) ?? (defaults ? providersRepo.get(defaults) : null)
  const model = config.model || settingsRepo.get<string>('defaultModel') || ''
  const sref = { depth: 0 as const, ...(main ? { id: main.id } : {}), model }
  const kind = provider ? providerKind(provider) : 'openai'
  const r: ToolSearchModeResult = provider
    ? resolveToolMode(chat, sref, history, provider)
    : { mode: 'local', api: 'chat', reason: 'sem provedor/modelo escolhido' }
  const plan = toolsPlan(chat, sref, history, undefined, r.mode)
  if (!provider || !isNativeMode(plan.mode))
    return toolSearchView(r, plan, kind, config.cacheEnabled)
  // nos nativos, as adiadas EFETIVAS (sem as carregadas pelo histórico) e o prompt exato da request
  const nd = nativeDeferral(
    plan,
    sentHistory(history, kind, true, main ? noReplayIds.get(main.id) : undefined),
    { providerId: provider.id, model }
  )
  return toolSearchView(
    r,
    {
      ...plan,
      deferred: nd.deferred,
      forceLoaded: nd.forceLoaded,
      prompt: nativeToolSearchPrompt(nd.deferred, plan.mode)
    },
    kind,
    config.cacheEnabled
  )
}

/**
 * Janela de contexto efetiva da sessão principal do chat (a mesma que a compactação usa) — o
 * `host.env` de um controle remoto (protocolo 1.28.0, §8.6). null = desconhecida.
 */
export async function mainContextWindow(chatId: string): Promise<number | null> {
  const chat = chatsRepo.get(chatId)
  const main = chat ? sessionsRepo.get(chat.mainSessionId) : null
  if (!chat || !main) return null
  return contextWindowFor(chat, main)
}

export function runningSessions(): string[] {
  return [...new Set([...runs.keys(), ...externalRuns.keys()])]
}

export function isRunning(sessionId: string): boolean {
  return runs.has(sessionId)
}

/** Aborta todas as sessões de um chat (antes de apagá-lo). */
export async function stopChat(chatId: string): Promise<void> {
  capture.cancelChat(chatId)
  reports.drop(sessionsRepo.list(chatId).map((s) => s.id)) // chat sendo apagado: sem callbacks
  for (const s of sessionsRepo.list(chatId)) abortExternal(s.id)
  const sts = [...runs.values()].filter((s) => s.chatId === chatId)
  for (const st of sts) {
    st.stopRequested = true
    st.quiet = true
    st.forced = []
    st.controller.abort()
  }
  await Promise.all(sts.map((st) => waitDone(st, 5000)))
  for (const st of sts) clearQueue(st.sessionId)
  for (const s of sessionsRepo.list(chatId)) clearQueue(s.id)
}

/** Inicialização: sessões que ficaram rodando/aguardando → 'interrupted' (+ repara pareamento). */
export function initRunner(): void {
  // chamadas avulsas (compactação, título, juiz…) por um motor de assinatura
  setEngineStreamer(engineComplete)
  // card de falha de conexão aberto num fechamento abrupto: o turno vira erro (mensagem persistida)
  const staleRetry = sessionsRepo.markStaleRetry()
  for (const id of staleRetry) {
    try {
      repairTail(id, 'app-closed')
      appendError(id, retryAppClosedText())
    } catch (e) {
      console.error('[clearchat] retry interrompido', id, e)
    }
  }
  const stale = [...staleRetry, ...sessionsRepo.markStaleInterrupted()]
  for (const id of stale) {
    try {
      repairTail(id, 'app-closed')
      // regenerate interrompido antes da 1ª mensagem: volta à versão que já existia. Só nas
      // sessões que rodavam AQUI (este dispositivo era o host) — nunca grava chat alheio.
      clearPendingBranch(id)
    } catch (e) {
      console.error('[clearchat] repairTail', id, e)
    }
  }
  // Subagentes que reportariam por callback (segundo plano / retomados) e ficaram rodando num
  // fechamento abrupto: o pai recebe "(interrompido: o app foi fechado)", sem ser acordado.
  for (const id of stale) {
    try {
      const s = sessionsRepo.get(id)
      if (!s || s.depth === 0 || !s.parentSessionId) continue
      const pm = messagesRepo.path(s.parentSessionId)
      if (!pm.some((m) => m.message.role === 'tool' && m.meta.subSessionId === id)) continue
      appendAppClosedCallback(s.parentSessionId, {
        title: s.title,
        sessionId: s.id,
        model: s.model,
        update: false
      })
    } catch (e) {
      console.error('[clearchat] callback de subagente interrompido', id, e)
    }
  }
}

/**
 * Encerramento do app (before-quit): aborta tudo (mata process groups do bash) e marca as sessões
 * em andamento como 'interrupted', reparando o pareamento tool_calls ↔ tool de forma síncrona.
 */
export function shutdownRunner(): void {
  // processos persistentes do motor Antigravity (um `agy acp` por sessão)
  closeAgyHosts()
  const ids = [...runs.keys(), ...externalRuns.keys()]
  // questionários pendentes: resultado "não respondido: o app foi fechado" (com o card respondível
  // como "Não respondido": perguntas resolvidas no meta)
  for (const q of listQuestions()) {
    try {
      if (!sessionsRepo.get(q.sessionId)) continue
      const m = messagesRepo.append(
        q.sessionId,
        { role: 'tool', tool_call_id: q.toolCallId, content: ASK_USER_APP_CLOSED },
        {
          synthetic: true,
          kind: 'tool-cancelled',
          toolStatus: 'cancelled',
          askUser: {
            questions: q.questions,
            outcome: 'app-closed',
            ...(q.notes?.length ? { notes: q.notes } : {})
          }
        }
      )
      emit({ type: 'message-added', message: m })
    } catch (e) {
      console.error('[clearchat] shutdown questionário', q.sessionId, e)
    }
  }
  // falhas de conexão aguardando decisão: o turno vira erro "… (interrompido: o app foi fechado)"
  const retrySessions = new Set<string>()
  for (const r of listRetries()) {
    retrySessions.add(r.sessionId)
    appendError(r.sessionId, retryAppClosedText(r.error))
  }
  for (const id of ids) {
    try {
      repairTail(id, 'app-closed')
      clearPendingBranch(id)
      const s = sessionsRepo.setStatus(id, retrySessions.has(id) ? 'error' : 'interrupted')
      if (s) emit({ type: 'session-updated', session: s })
    } catch (e) {
      console.error('[clearchat] shutdown', id, e)
    }
  }
  // subagentes em segundo plano/retomados ainda rodando: o pai recebe o callback agora (sem acordar)
  for (const r of reports.all()) {
    if (r.outcome || r.dropped || r.claimed || !runs.has(r.sessionId)) continue
    reports.complete(r, { kind: 'app-closed' })
    try {
      appendAppClosedCallback(r.parentSessionId, r)
    } catch (e) {
      console.error('[clearchat] shutdown callback', r.sessionId, e)
    }
  }
  shuttingDown = true
  for (const id of externalRuns.keys()) abortExternal(id)
  for (const st of runs.values()) {
    st.stopRequested = true
    st.forced = []
    st.controller.abort()
  }
}
