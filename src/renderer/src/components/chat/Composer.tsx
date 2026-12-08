import {
  ArrowUp,
  Bot,
  Check,
  Info,
  Lightbulb,
  Mic,
  Paperclip,
  Square,
  TriangleAlert,
  X,
  Zap
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { modalityWarning, pastedFileName } from '@shared/attachments'
import type { Chat, QueuedMessage, Session } from '@shared/types'
import { api } from '../../lib/api'
import { cn, sessionLabel } from '../../lib/format'
import { splitInterChatText } from '@shared/interChat'
import { splitSiblingText } from '@shared/siblings'
import {
  isBusy,
  selectMention,
  selectPendingAttachments,
  selectPendingSkills,
  selectQueue,
  useStore
} from '../../store'
import { normalizeOpenFilePath, openFileText } from '@shared/openFile'
import { chatRootOf } from '../../lib/chatPaths'
import { composerDraft, draftSelection, saveComposerDraft } from '../../lib/composerDrafts'
import { useMentions } from '../../lib/useMentions'
import { fileIcon } from '../viewer/fileIcons'
import { MentionHighlight, MentionPopup } from './MentionPopup'
import { ComposerInfo, QueueInfo } from '../apiDocs'
import { Tip } from '../ui/Tooltip'
import { AutoTextarea, Button, IconButton, Spinner } from '../ui/controls'
import { ComposerAttachmentChip } from './Attachments'
import { useAttachmentSupport } from './attachmentSupport'
import { useHistoryIncompatibility } from '../../lib/chatCompat'
import { CompactBanner, ContextMeter } from './ContextMeter'
import { QuotaChip } from './QuotaChip'
import { QuestionForm } from './AskUser'
import { McpElicitForm } from '../mcp/McpElicitForm'
import { RetryForm } from './RetryCard'
import { PendingBar } from './PendingBar'
import { SkillChip, SkillPickerButton } from '../skills/SkillPicker'
import { skillsConfigOf } from '../../lib/skills'
import {
  HostComposerLine,
  HostIndicator,
  HostOfflineCard,
  OutdatedHostsBanner
} from '../sync/ChatHost'
import { useHostInfo } from '../sync/hooks'
import { sessionProviderId } from '@shared/models'
import { ModelPill } from './ModelPill'
import { SpendButton } from './SpendButton'
import { BarLevelsContext, barAttrs, useBarCollapse, useBarLevel } from '../../lib/useBarCollapse'
import { useDictation } from '../../lib/voice/useDictation'
import { useChatVoiceLayers, useVoiceResolution } from '../../lib/voice/voiceResolution'
import { dictationUnavailableText, voiceFallbackNote } from '../../lib/voice/voiceChoice'
import { useDictationGpuPreparing } from '../../lib/voice/gpu/gpuPrepare'
import {
  insertDictationText,
  planDictationCommit,
  rebaseDictationAnchor,
  SEND_FINAL_SLOW_NOTE,
  SEND_FINAL_TIMEOUT_MS,
  type DictationAnchor,
  type DictationSettle
} from '../../lib/voice/dictation'
import { DictationDraft } from '../voice/DictationDraft'
import { VoiceGroup } from '../voice/MicControls'
import { VoiceCallDock, VoiceCallElsewhere } from '../voice/VoiceCallDock'
import { Waveform } from '../voice/Waveform'

/** Estado do agente na barra do composer; recolhido, só o ponto (o texto vai no tooltip). */
function ComposerStatus({ text }: { text: string }): React.JSX.Element {
  const level = useBarLevel('composer-status')
  const dot = (
    <span className="size-1.5 shrink-0 animate-pulse-soft rounded-full bg-accent-strong" />
  )
  if (level > 0)
    return (
      <Tip label={text}>
        <span
          {...barAttrs('composer-status', level)}
          data-testid="composer-status"
          aria-label={text}
          className="flex h-4 items-center px-1"
        >
          {dot}
        </span>
      </Tip>
    )
  return (
    <span
      {...barAttrs('composer-status', level)}
      data-testid="composer-status"
      className="flex items-center gap-1.5 text-subtle"
    >
      {dot}
      {text}
    </span>
  )
}

/** Ícone do host (local/remoto, só com sync) — recolhível: some antes do grupo de voz. */
function ComposerHost({ chat }: { chat: Chat }): React.JSX.Element {
  const level = useBarLevel('composer-host')
  return (
    <span {...barAttrs('composer-host', level)} className="flex shrink-0 empty:hidden">
      {level < 2 && <HostIndicator chat={chat} />}
    </span>
  )
}

/** `</>` "Sua mensagem" (o que vai para a API) — recolhível: some antes do grupo de voz. */
function ComposerApiInfo({ running }: { running: boolean }): React.JSX.Element {
  const level = useBarLevel('composer-info')
  return (
    <span {...barAttrs('composer-info', level)} className="flex shrink-0 empty:hidden">
      {level < 2 && <ComposerInfo running={running} />}
    </span>
  )
}

/** "Enter envia · Shift+Enter quebra linha" — o primeiro a sair quando falta espaço. */
function ComposerHint(): React.JSX.Element {
  const level = useBarLevel('composer-hint')
  return (
    <span {...barAttrs('composer-hint', level)} data-testid="composer-hint">
      {level === 0 && (
        <>
          <span className="text-subtle">Enter</span> envia ·{' '}
          <span className="text-subtle">Shift+Enter</span> quebra linha
        </>
      )}
    </span>
  )
}

/**
 * Arquivo selecionado (1.13.0): chip `[ícone nome.ext ×]` no lugar da dica — a próxima mensagem
 * leva `meta.openFile` (o arquivo aberto no painel ou o do "Mencionar no chat"). Tooltip com o
 * caminho como vai e o texto exato que o modelo recebe; × só para de mencionar (o painel fica).
 * Recolhido: só o ícone e o × (nunca some — muda o que é enviado).
 */
function ComposerFileChip({
  chatId,
  name,
  shown
}: {
  chatId: string
  name: string
  /** Caminho como vai na mensagem (relativo à raiz quando está dentro dela). */
  shown: string
}): React.JSX.Element {
  const level = useBarLevel('composer-file')
  const dismiss = useStore((s) => s.dismissMention)
  const { icon: Icon, tone } = fileIcon(name)
  return (
    <span
      {...barAttrs('composer-file', level)}
      data-testid="composer-file-chip"
      data-path={shown}
      onClick={(e) => e.stopPropagation()}
      className="flex h-6 max-w-[240px] min-w-0 shrink items-center gap-1 rounded-full bg-hover pr-0.5 pl-2 text-[12px] text-muted"
    >
      <Tip
        label={
          <span className="block max-w-[28rem] leading-snug whitespace-normal">
            <span className="block">
              Arquivo selecionado: <span className="font-mono text-fg">{shown}</span>
            </span>
            <span className="mt-0.5 block text-subtle">
              Vai com a mensagem — o modelo recebe, depois do seu texto: “{openFileText(shown)}”
            </span>
          </span>
        }
      >
        <span
          className="flex min-w-0 items-center gap-1"
          aria-label={`Arquivo selecionado: ${shown}`}
        >
          <Icon className={cn('size-3 shrink-0', tone)} />
          {level === 0 && <span className="min-w-0 truncate text-fg">{name}</span>}
        </span>
      </Tip>
      <Tip label="Não mencionar este arquivo (o painel continua aberto)">
        <button
          type="button"
          data-testid="composer-file-dismiss"
          aria-label="Não mencionar este arquivo"
          onClick={(e) => {
            e.stopPropagation()
            dismiss(chatId)
          }}
          className="flex size-4.5 shrink-0 items-center justify-center rounded-full text-subtle hover:bg-active hover:text-fg"
        >
          <X className="size-3" />
        </button>
      </Tip>
    </span>
  )
}

/** Arquivo colado com o nome de `pastedFileName` (sem nome de verdade → `colado-HHMMSS.ext`). */
function pastedName(file: File, i: number): File {
  const name = pastedFileName(file.name, file.type, new Date(), i)
  return name ? new File([file], name, { type: file.type }) : file
}

/** Origem de um item da fila que não foi digitado pelo usuário (outro chat, pai, subagente). */
function queueOrigin(item: QueuedMessage): { label: string; text: string } | null {
  const kind = item.meta?.kind
  if (kind === 'inter-chat')
    return {
      label: `De: ${item.meta?.fromChatTitle || 'outro chat'}`,
      text: splitInterChatText(item.text).body
    }
  if (kind === 'parent-message')
    return { label: 'Agente pai', text: item.text.replace(/^\[Mensagem do agente pai\]\n/, '') }
  if (kind === 'sibling-message' || kind === 'sibling-broadcast') {
    const { title, body } = splitSiblingText(item.text)
    const who = title || 'Subagente'
    return {
      label:
        kind === 'sibling-broadcast' ? `Broadcast do irmão ${who}` : `Mensagem do irmão ${who}`,
      text: body
    }
  }
  if (kind === 'subagent-callback')
    return { label: 'Resultado de subagente', text: item.text.split('\n')[0] }
  return null
}

function QueueChip({ item }: { item: QueuedMessage }): React.JSX.Element {
  const run = useStore((s) => s.run)
  const origin = queueOrigin(item)
  return (
    <div className="group relative flex min-h-8 items-center gap-2 py-1 pr-1.5 pl-3 hover:bg-hover">
      <div className="min-w-0 flex-1">
        {origin && (
          <p className="truncate text-[12px] font-medium text-accent-strong">{origin.label}</p>
        )}
        <p className="line-clamp-2 text-[13px] leading-snug text-fg">
          {origin ? origin.text : item.text}
        </p>
        {item.skillParts?.length ? (
          <p className="mt-0.5 flex items-center gap-1 truncate text-[12px] text-subtle">
            <Lightbulb className="size-3 shrink-0" />
            {item.skillParts
              .flatMap((p) => (p.type === 'text' && p._skill ? [p._skill.name] : []))
              .join(', ')}
          </p>
        ) : null}
        {item.attachments?.length ? (
          <p className="mt-0.5 flex items-center gap-1 truncate text-[12px] text-subtle">
            <Paperclip className="size-3 shrink-0" />
            {item.attachments.map((a) => a.name).join(', ')}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <IconButton
          size="xs"
          label="Enviar agora (interrompe o agente)"
          aria-label="Enviar agora"
          onClick={() => void run(() => api.agent.forceSend(item.id), 'Falha ao forçar envio')}
          className="text-warning hover:text-warning"
        >
          <Zap />
        </IconButton>
        <IconButton
          size="xs"
          label="Remover da fila"
          onClick={() => void run(() => api.agent.removeQueued(item.id), 'Falha ao remover')}
        >
          <X />
        </IconButton>
      </div>
    </div>
  )
}

export function Composer({
  session,
  autoFocus
}: {
  session: Session
  autoFocus?: boolean
}): React.JSX.Element {
  const queue = useStore(selectQueue(session.id))
  const isSubagent = session.depth > 0
  const chat = useStore((s) => s.chats.find((c) => c.id === session.chatId))
  const compaction = useStore((s) => s.compactions[session.id])
  const send = useStore((s) => s.send)
  const run = useStore((s) => s.run)
  const busy = isBusy(session.status)
  /** Questionário (ask_user) pendente nesta sessão: substitui o campo de texto. */
  const question = useStore((s) => s.questions.find((q) => q.sessionId === session.id))
  /** Falha de conexão aguardando decisão nesta sessão: card no lugar do campo de texto. */
  const retry = useStore((s) => s.retries.find((r) => r.sessionId === session.id))
  /**
   * Formulário de um conector (elicitação MCP) de uma tool desta sessão — na principal, também os
   * de outras sessões do chat (subagentes não abertos): no lugar do campo de texto, como o ask_user.
   */
  const elicit = useStore(
    (s) =>
      s.mcpElicits.find((r) => r.sessionId === session.id) ??
      (session.depth === 0 ? s.mcpElicits.find((r) => r.chatId === session.chatId) : undefined)
  )
  const blocked = !!question || !!retry || !!elicit
  const host = useHostInfo(session.chatId)
  const hostOffline = host?.mode === 'host-offline'
  /** Arquivo selecionado que a próxima mensagem menciona (1.13.0, `meta.openFile`). */
  const mention = useStore(selectMention(session.chatId))
  const mentionShown = mention
    ? (chat && normalizeOpenFilePath(mention.path, chatRootOf(chat, host))) || mention.path
    : null
  /**
   * Rascunho desta sessão guardado ao sair dela (trocar de chat/sessão desmonta o composer — também
   * no meio de uma chamada de voz): o campo volta como estava. Ver lib/composerDrafts.
   */
  const [saved] = useState(() => composerDraft(session.id))
  const [text, setText] = useState(() => saved?.text ?? '')
  const ref = useRef<HTMLTextAreaElement>(null)
  const [barRef, barLevels] = useBarCollapse<HTMLDivElement>()
  const pending = useStore(selectPendingAttachments(session.id))
  const addFiles = useStore((s) => s.addFiles)
  const pickFiles = useStore((s) => s.pickFiles)
  const removeAttachment = useStore((s) => s.removeAttachment)
  const clearAttachments = useStore((s) => s.clearAttachments)
  const pendingSkillsRaw = useStore(selectPendingSkills(session.id))
  const setPendingSkills = useStore((s) => s.setPendingSkills)
  // skills desligadas no chat → os chips somem (e nada é enviado)
  const skillsOn = !!chat && skillsConfigOf(chat.config).enabled
  const pendingSkills = skillsOn ? pendingSkillsRaw : []
  const ready = pending.filter((a) => a.status === 'ready' && a.info)
  const loading = pending.some((a) => a.status === 'loading')
  const { supportOf, tooltip: attachTip } = useAttachmentSupport(session)
  /** O histórico tem mídia/tools que o modelo atual não aceita (trocado fora do seletor). */
  const historyWarning = useHistoryIncompatibility(session)
  /** Pediu para enviar com anexo que o modelo (talvez) não aceita: destaca a confirmação (por conjunto de avisos). */
  const [confirmKey, setConfirmKey] = useState<string | null>(null)

  /** Chamada de voz ativa (em qualquer chat): o microfone do ditado some (um de cada vez). */
  const callActive = useStore((s) => s.voiceCall.active)
  /** A chamada é DESTA sessão: a barra da chamada substitui o composer (texto desabilitado). */
  const callHere = useStore((s) => s.voiceCall.active && s.voiceCall.sessionId === session.id)
  // fim da chamada: o composer volta (rascunho intacto — o estado vive aqui) com o foco no texto
  const wasCallHere = useRef(callHere)
  useEffect(() => {
    if (wasCallHere.current && !callHere) ref.current?.focus()
    wasCallHere.current = callHere
  }, [callHere])
  const settingsOpen = useStore((s) => s.settingsOpen)
  /** Texto mais recente (a inserção do final acontece fora do ciclo de render). */
  const textRef = useRef(text)
  useEffect(() => {
    textRef.current = text
  })
  /** Cursor/seleção quando o ditado começou: o texto final entra AÍ. */
  const anchorRef = useRef<DictationAnchor | null>(null)
  /** Card do composer (foco "dentro do composer" ao começar/terminar o ditado). */
  const cardRef = useRef<HTMLDivElement>(null)
  /** Espelho do campo durante o ditado (focável: Esc cancela, Enter conclui e envia). */
  const draftRef = useRef<HTMLDivElement>(null)
  /** Desfecho do ditado esperando a textarea voltar (o final é inserido no layout effect). */
  const pendingFinalRef = useRef<string | null>(null)
  const settleRef = useRef<DictationSettle | null>(null)
  const [commitTick, setCommitTick] = useState(0)
  /** "Enviar" durante a gravação: conclui e envia quando a final chegar (dentro do prazo). */
  const sendAfterRef = useRef(false)
  const [sendWaiting, setSendWaiting] = useState(false)
  const sendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * O campo tem texto ditado (o desfecho do ditado inseriu algo): a mensagem enviada leva
   * `meta.voice = { source: 'dictation' }` (mic discreto no balão). Zera quando o campo esvazia.
   */
  const dictatedRef = useRef(saved?.dictated ?? false)
  useEffect(() => {
    if (!text.trim()) dictatedRef.current = false
  }, [text])
  // volta à sessão: cursor e rolagem do campo como estavam (a altura já veio do AutoTextarea, cujo
  // layout effect roda antes deste; o foco do autoFocus mantém o cursor). Seleção volta como cursor
  // — o preedit vazio do IME no foco apagaria o trecho selecionado (ver draftSelection)
  useLayoutEffect(() => {
    const ta = ref.current
    const sel = ta && draftSelection(saved, ta.value)
    if (!ta || !sel) return
    ta.setSelectionRange(sel.start, sel.end, sel.direction)
    if (saved?.scrollTop) ta.scrollTop = saved.scrollTop
  }, [saved])
  // sai da sessão (o composer desmonta): guarda o rascunho — texto, ditado, cursor e rolagem; campo
  // vazio (ex.: acabou de enviar) apaga o guardado. Layout effect: a textarea ainda está no DOM.
  useLayoutEffect(() => {
    const id = session.id
    return () => {
      // sessão apagada (chat apagado, subagente removido): o store já descartou o rascunho dela
      if (!useStore.getState().sessions[id]) return
      const t = textRef.current
      // a textarea de AGORA (a desmontagem roda este cleanup antes de o React soltar o ref)
      // eslint-disable-next-line react-hooks/exhaustive-deps -- de propósito: o valor na saída
      const ta = ref.current
      saveComposerDraft(id, {
        text: t,
        dictated: dictatedRef.current,
        ...(ta && ta.value === t
          ? {
              selection: {
                start: ta.selectionStart,
                end: ta.selectionEnd,
                direction: ta.selectionDirection ?? 'none'
              },
              scrollTop: ta.scrollTop
            }
          : {})
      })
    }
  }, [session.id])
  /** Aviso do desfecho (final falhou/demorou depois do "Enviar"). */
  const [voiceNote, setVoiceNote] = useState<string | null>(null)
  /** Região viva (leitor de tela) depois do ditado: "Transcrição pronta" / "Ditado cancelado". */
  const [announce, setAnnounce] = useState('')
  /** Ponto de inserção do ditado em curso (o espelho mostra o ditado AÍ). */
  const [draftAnchor, setDraftAnchor] = useState<DictationAnchor | null>(null)
  const clearSendWait = (): void => {
    sendAfterRef.current = false
    if (sendTimerRef.current) clearTimeout(sendTimerRef.current)
    sendTimerRef.current = null
    setSendWaiting(false)
  }
  useEffect(
    () => () => {
      if (sendTimerRef.current) clearTimeout(sendTimerRef.current)
    },
    []
  )
  /**
   * Ditado por voz: durante a gravação o campo vira um espelho (digitado + ditado translúcido) e a
   * textarea não muda; o desfecho (✓/×/Enviar) chega por `onFinal`/`onSettled` e é aplicado no
   * layout effect abaixo, com a textarea de volta.
   */
  // transcrição do ditado = a da persona/chat neste dispositivo (protocolo 1.9.0): indisponível aqui
  // → a padrão daqui (aviso discreto no tooltip); nenhuma funciona → mic esmaecido com o motivo
  const voiceLayers = useChatVoiceLayers(session.chatId)
  const voiceRes = useVoiceResolution(api.voice ? voiceLayers : null)
  const dictationUnavailable = dictationUnavailableText(voiceRes?.stt)
  const dictation = useDictation({
    voice: voiceLayers,
    sttSettings: voiceRes?.stt.settings ?? null,
    unavailable: dictationUnavailable,
    onFinal: (spoken) => {
      pendingFinalRef.current = spoken
      setCommitTick((n) => n + 1)
    },
    onSettled: (settle) => {
      settleRef.current = settle
      setCommitTick((n) => n + 1)
    },
    // UI do ditado escondida/bloqueada → tecla do PTT desligada e gravação em curso cancelada
    suspended: callActive || blocked || hostOffline || settingsOpen
  })
  /** Auto-start da GPU (transcrição `gpu`): o mic já grava enquanto o servidor sobe. */
  const gpuPrep = useDictationGpuPreparing()
  const preparingGpu = !!dictation.preparingGpu || !!gpuPrep
  const gpuText = preparingGpu ? gpuPrep?.text || 'Preparando a GPU…' : null
  const dictating = dictation.state !== 'idle'
  /** Ditado em andamento (inclui o "Preparando a GPU…" do auto-start): campo espelho + barra da gravação. */
  const voiceActive = (dictating || preparingGpu) && !blocked
  const hasSpoken = !!dictation.partial.trim()
  const focusInComposer = (): boolean => {
    const a = document.activeElement
    return !a || a === document.body || !!cardRef.current?.contains(a)
  }
  // início do ditado: guarda o ponto de inserção e põe o foco no espelho (Esc/Enter funcionam)
  const wasVoiceActive = useRef(false)
  useLayoutEffect(() => {
    if (voiceActive && !wasVoiceActive.current) {
      const ta = ref.current
      const t = textRef.current
      anchorRef.current = ta
        ? { text: t, start: ta.selectionStart ?? t.length, end: ta.selectionEnd ?? t.length }
        : { text: t, start: t.length, end: t.length }
      setDraftAnchor(anchorRef.current)
      setVoiceNote(null)
      if (focusInComposer()) draftRef.current?.focus({ preventScroll: true })
    }
    wasVoiceActive.current = voiceActive
  }, [voiceActive])

  /**
   * Insere o texto no ponto de inserção (seleção do início do ditado) via
   * `execCommand('insertText')` — fica no histórico de desfazer da textarea (Ctrl+Z); sem a
   * textarea (ou se o comando falhar), grava direto no estado. Devolve o valor novo.
   */
  const insertAtAnchor = (spoken: string): string => {
    const current = textRef.current
    const at = rebaseDictationAnchor(anchorRef.current, current)
    anchorRef.current = null
    const r = insertDictationText(current, at.start, at.end, spoken)
    if (!r.insert) return current
    const ta = ref.current
    textRef.current = r.value
    if (ta && ta.value === current) {
      ta.focus()
      ta.setSelectionRange(r.start, r.end)
      if (document.execCommand('insertText', false, r.insert)) {
        ta.setSelectionRange(r.caret, r.caret)
        return r.value
      }
    }
    setText(r.value)
    return r.value
  }
  /** × / Esc: descarta o ditado (o campo volta como estava, com o foco e a seleção do início). */
  const cancelDictation = (): void => {
    clearSendWait()
    void dictation.cancel()
  }
  /** ✓: para a gravação; o texto final entra no campo como texto normal. */
  const finishDictation = (): void => {
    if (dictation.state === 'recording') void dictation.stop()
  }
  /** Enviar durante a gravação: conclui (espera a final, com prazo) e envia o campo inteiro. */
  const finishAndSend = (): void => {
    if (sendAfterRef.current) return
    if (dictation.state !== 'recording' && dictation.state !== 'stopping') return
    sendAfterRef.current = true
    setSendWaiting(true)
    sendTimerRef.current = setTimeout(() => {
      sendTimerRef.current = null
      if (!sendAfterRef.current) return
      // a final demorou: entra no campo quando chegar, sem enviar sozinha
      clearSendWait()
      setVoiceNote(SEND_FINAL_SLOW_NOTE)
    }, SEND_FINAL_TIMEOUT_MS)
    if (dictation.state === 'recording') void dictation.stop()
  }
  const submitRef = useRef<(force?: boolean, override?: string) => Promise<void>>(async () => {})
  // desfecho do ditado, com a textarea de volta (o espelho já saiu neste commit)
  useLayoutEffect(() => {
    if (voiceActive) return
    const settle = settleRef.current
    const final = pendingFinalRef.current
    if (settle === null && final === null) return
    settleRef.current = null
    pendingFinalRef.current = null
    const sendRequested = sendAfterRef.current
    clearSendWait()
    const plan = planDictationCommit({
      // final sem desfecho = "Inserir o texto parcial" do card de erro
      settle: final !== null ? 'final' : (settle ?? 'empty'),
      final: final ?? '',
      partial: dictation.partial,
      sendRequested,
      hasOther: !!textRef.current.trim() || ready.length > 0 || pendingSkills.length > 0
    })
    // fora da fase de commit: o `input` do execCommand precisa do flushSync do React (dentro do
    // layout effect o React "restaura" o valor antigo e o Chromium perde o desfazer da textarea)
    queueMicrotask(() => {
      let value = textRef.current
      if (plan.insert) {
        value = insertAtAnchor(plan.insert)
        if (value.trim()) dictatedRef.current = true
        setAnnounce('Transcrição pronta')
        // a parcial entrou no campo: o card de erro (com "Inserir o texto parcial") sai
        if (settle === 'failed') dictation.clearError()
      } else if (settle === 'cancelled' || settle === 'empty') {
        if (settle === 'cancelled') setAnnounce('Ditado cancelado')
        // o campo volta como estava, com o foco e a seleção do início
        const ta = ref.current
        const a = anchorRef.current
        anchorRef.current = null
        if (ta && focusInComposer()) {
          ta.focus()
          if (a && ta.value === a.text) ta.setSelectionRange(a.start, a.end)
        }
      } else if (settle === 'failed' && focusInComposer()) {
        // a âncora fica para o "Inserir o texto parcial" do card de erro
        ref.current?.focus()
      }
      if (plan.note) setVoiceNote(plan.note)
      if (plan.send) void submitRef.current(false, value)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs/estado lidos no desfecho
  }, [commitTick, voiceActive])

  useEffect(() => {
    const ta = ref.current
    if (!autoFocus || !ta) return
    ta.focus()
    // rascunho restaurado: o foco revela o cursor no meio do campo — a rolagem volta a ser a de antes
    if (saved?.scrollTop && draftSelection(saved, ta.value)) ta.scrollTop = saved.scrollTop
  }, [autoFocus, session.id, saved])

  /**
   * `@` no campo: popup com os arquivos/pastas da raiz do chat (lib/useMentions). Aceitar troca o
   * token via `insertText` (fica no desfazer da textarea); sem a textarea, grava direto.
   */
  const mentions = useMentions({
    chat,
    host,
    text,
    enabled: !voiceActive && !blocked && !callHere,
    onApply: ({ start, end, insert, caret }) => {
      const ta = ref.current
      const cur = textRef.current
      if (ta && ta.value === cur) {
        ta.focus()
        ta.setSelectionRange(start, end)
        if (document.execCommand('insertText', false, insert)) {
          ta.setSelectionRange(caret, caret)
          return
        }
      }
      const next = cur.slice(0, start) + insert + cur.slice(end)
      textRef.current = next
      setText(next)
      requestAnimationFrame(() => ref.current?.setSelectionRange(caret, caret))
    }
  })

  const warnings = useMemo(() => {
    const out = new Set<string>()
    if (historyWarning) out.add(historyWarning)
    for (const a of ready) {
      const w = modalityWarning(a.info!.kind, supportOf(a.info!))
      if (w) out.add(w)
    }
    return [...out]
  }, [ready, supportOf, historyWarning])
  const warnKey = warnings.join('|')
  const confirming = !!warnKey && confirmKey === warnKey
  const canSend =
    !dictating && !loading && (!!text.trim() || ready.length > 0 || pendingSkills.length > 0)
  /** Enviar durante o ditado = concluir + enviar (só com a gravação de pé ou finalizando). */
  const canSendVoice =
    !loading && !sendWaiting && (dictation.state === 'recording' || dictation.state === 'stopping')

  /** Envia o campo (`override`: o valor recém-inserido pelo desfecho do ditado). */
  const submit = async (force = false, override?: string): Promise<void> => {
    const t = (override ?? text).trim()
    // durante o ditado, "Enviar" conclui a transcrição e envia o campo inteiro depois
    if (override === undefined && dictating) {
      finishAndSend()
      return
    }
    const can = !loading && (!!t || ready.length > 0 || pendingSkills.length > 0)
    // composer escondido pela chamada de voz deste chat: nada é enviado por atalho
    if (!can || callHere) return
    if (warnings.length && !force) {
      setConfirmKey(warnKey)
      return
    }
    const atts = ready.map((a) => a.info!)
    const skills = [...pendingSkills]
    const dictated = dictatedRef.current && !!t
    dictatedRef.current = false
    setText('')
    setConfirmKey(null)
    if (atts.length) clearAttachments(session.id)
    if (skills.length) setPendingSkills(session.id, [])
    // arquivo selecionado: o caminho absoluto (local ou do host) — o host normaliza pela raiz dele
    const openFile = mention ? { path: mention.path } : undefined
    const ok = await send(
      session.id,
      t,
      atts,
      skills,
      dictated || openFile
        ? {
            ...(dictated ? { voice: { source: 'dictation' as const } } : {}),
            ...(openFile ? { openFile } : {})
          }
        : undefined
    )
    if (!ok) {
      setText(t)
      dictatedRef.current = dictated
      if (skills.length) setPendingSkills(session.id, skills)
      if (atts.length) {
        // devolve os anexos ao composer
        useStore.setState((s) => ({
          pendingAttachments: {
            ...s.pendingAttachments,
            [session.id]: [
              ...atts.map((info, i) => ({
                id: `retry-${Date.now()}-${i}`,
                name: info.name,
                size: info.size,
                status: 'ready' as const,
                info
              })),
              ...(s.pendingAttachments[session.id] ?? [])
            ]
          }
        }))
      }
    }
  }
  useEffect(() => {
    submitRef.current = submit
  })

  return (
    // coluna estreita (chat no mínimo, ao lado do arquivo e do painel): margem menor e largura toda —
    // senão a barra não cabe nem com tudo recolhido (mesmo limiar da lista: MessageList)
    <div className="relative px-8 pb-5 @max-[560px]:px-3">
      {/* 90% da coluna de conteúdo (a mesma da lista: até 1920px); fora dele, cliques/rolagem passam para a lista */}
      <div className="mx-auto w-full max-w-[1920px]">
        <div
          data-testid="composer-column"
          className="pointer-events-auto mx-auto w-[90%] @max-[560px]:w-full"
        >
          {chat && <CompactBanner chat={chat} session={session} />}
          {queue.length > 0 && (
            <div className="stack-card mb-2 animate-pop-in overflow-hidden py-1" data-stack-extra>
              <div className="flex h-7 items-center gap-1.5 px-3 text-[12px] text-subtle">
                Na fila · enviadas no próximo passo do agente <QueueInfo />
              </div>
              <div className="flex max-h-[30vh] flex-col overflow-y-auto">
                {queue.map((q) => (
                  <QueueChip key={q.id} item={q} />
                ))}
              </div>
            </div>
          )}
          {chat && <HostComposerLine chat={chat} sessionId={session.id} />}
          {chat && session.depth === 0 && <OutdatedHostsBanner />}
          <PendingBar session={session} blocked={blocked} />
          {/* chamada ativa em OUTRO chat: o composer daqui funciona; pílula leva de volta */}
          {callActive && !callHere && <VoiceCallElsewhere />}
          {hostOffline && chat ? (
            <HostOfflineCard chat={chat} />
          ) : callHere ? (
            // chamada de voz NESTE chat: a barra da chamada ocupa o lugar do composer (sem digitar
            // no rascunho por engano); fila e aprovações seguem acima, pergunta/retry num card
            <>
              {(question || elicit || retry) && (
                <div
                  data-testid="voice-call-blocking-card"
                  className="stack-card mb-2 overflow-hidden"
                >
                  {question && <QuestionForm key={question.id} request={question} />}
                  {!question && elicit && <McpElicitForm key={elicit.id} request={elicit} />}
                  {!question && !elicit && retry && <RetryForm key={retry.id} request={retry} />}
                </div>
              )}
              <VoiceCallDock />
            </>
          ) : (
            <>
              {/* avisos acima do campo (pilha do composer — DESIGN §6): alertas sem anel, fora do card */}
              {!blocked &&
                (warnings.length > 0 ||
                  (dictation.notice && !dictation.error) ||
                  dictation.error ||
                  voiceNote) && (
                  <div data-stack-extra className="mb-2 space-y-1.5">
                    {warnings.length > 0 && (
                      <div
                        role="alert"
                        onClick={(e) => e.stopPropagation()}
                        className="alert alert-warning items-center py-2 pr-2"
                      >
                        <TriangleAlert />
                        <span className="min-w-0 flex-1">
                          {warnings.join(' · ')}.{' '}
                          <span className={confirming ? 'text-fg' : 'text-subtle'}>
                            {confirming
                              ? 'Confirme para enviar assim mesmo.'
                              : 'A request pode falhar ou o anexo ser ignorado.'}
                          </span>
                        </span>
                        <Button
                          size="sm"
                          variant="warning"
                          onClick={() => void submit(true)}
                          disabled={!canSend}
                        >
                          Enviar mesmo assim
                        </Button>
                      </div>
                    )}
                    {dictation.notice && !dictation.error && (
                      <div
                        role="status"
                        data-testid="voice-notice"
                        onClick={(e) => e.stopPropagation()}
                        className="alert alert-warning items-center py-2 pr-2"
                      >
                        <Info />
                        <span className="min-w-0 flex-1">{dictation.notice}</span>
                        <IconButton
                          size="xs"
                          label="Dispensar aviso de voz"
                          onClick={dictation.clearNotice}
                        >
                          <X />
                        </IconButton>
                      </div>
                    )}
                    {dictation.error && (
                      <div
                        role="alert"
                        data-testid="voice-error"
                        onClick={(e) => e.stopPropagation()}
                        className="alert alert-danger items-center py-2 pr-2"
                      >
                        <TriangleAlert />
                        <span className="min-w-0 flex-1">
                          {dictation.error}
                          {dictation.partialRecoverable && dictation.partial && (
                            <span
                              data-testid="voice-recoverable-partial"
                              className="mt-0.5 block truncate text-subtle italic"
                            >
                              “{dictation.partial}”
                            </span>
                          )}
                        </span>
                        {dictation.partialRecoverable && (
                          <Button
                            size="sm"
                            variant="danger"
                            data-testid="voice-insert-partial"
                            onClick={dictation.insertPartial}
                          >
                            Inserir o texto parcial
                          </Button>
                        )}
                        <IconButton
                          size="xs"
                          label="Dispensar erro de voz"
                          onClick={dictation.clearError}
                        >
                          <X />
                        </IconButton>
                      </div>
                    )}
                    {voiceNote && (
                      <div
                        role="status"
                        data-testid="voice-send-note"
                        onClick={(e) => e.stopPropagation()}
                        className="alert alert-warning items-center py-2 pr-2"
                      >
                        <Info />
                        <span className="min-w-0 flex-1">{voiceNote}</span>
                        <IconButton
                          size="xs"
                          label="Dispensar aviso do ditado"
                          onClick={() => setVoiceNote(null)}
                        >
                          <X />
                        </IconButton>
                      </div>
                    )}
                  </div>
                )}
              {/* sessão de um SUBAGENTE aberta (pedido do usuário 2026-12-07 — "às vezes eu mando sem
                  querer mensagens para o subagente"): a tarja "Subagente <rótulo>" presa ao card, na
                  cor do tema, e a borda do card na mesma cor. Na principal nada muda. */}
              {isSubagent && (
                <div
                  data-testid="subagent-tab"
                  className="ml-4 flex w-fit max-w-[min(70%,420px)] items-center gap-1.5 rounded-t-lg bg-accent px-2.5 py-1 text-[12px] leading-none font-medium text-on-accent select-none"
                >
                  <Bot className="size-3.5 shrink-0" aria-hidden />
                  <span className="min-w-0 truncate">Subagente {sessionLabel(session)}</span>
                </div>
              )}
              <div
                ref={cardRef}
                data-testid="composer-card"
                data-subagent={isSubagent || undefined}
                data-voice={voiceActive ? dictation.state : undefined}
                className={cn(
                  'composer-card group relative rounded-card border bg-surface',
                  // pergunta / formulário do conector / falha de conexão no lugar do campo: card sem
                  // anel (DESIGN §6 "Pergunta do agente"); campo de texto: borda forte, foco `subtle`;
                  // subagente: a borda na cor do tema, sempre (com a tarja acima)
                  isSubagent
                    ? 'border-accent'
                    : blocked
                      ? 'border-transparent'
                      : 'border-border-strong focus-within:border-subtle'
                )}
                onClick={() => (voiceActive ? draftRef.current : ref.current)?.focus()}
                onKeyDown={(e) => {
                  // Esc com o foco no composer cancela o ditado em andamento (descarta)
                  if (voiceActive && e.key === 'Escape') {
                    e.preventDefault()
                    cancelDictation()
                  }
                }}
              >
                {/* leitor de tela: "Ouvindo" / "Transcrição pronta" / "Ditado cancelado" */}
                <span role="status" aria-live="polite" data-testid="voice-live" className="sr-only">
                  {voiceActive
                    ? gpuText
                      ? gpuText
                      : dictation.state === 'recording'
                        ? 'Ouvindo'
                        : dictation.state === 'stopping'
                          ? 'Finalizando a transcrição'
                          : ''
                    : announce}
                </span>
                {/* pergunta / formulário do conector / falha: separados dos controles do composer
                    por um respiro e um divisor (são coisas diferentes) */}
                {blocked && (
                  <div data-testid="composer-blocking" className="border-b border-border pb-3">
                    {question && <QuestionForm key={question.id} request={question} />}
                    {!question && elicit && <McpElicitForm key={elicit.id} request={elicit} />}
                    {!question && !elicit && retry && <RetryForm key={retry.id} request={retry} />}
                  </div>
                )}
                {!blocked && (pending.length > 0 || pendingSkills.length > 0) && (
                  <div
                    className="flex flex-wrap gap-2 px-2.5 pt-2.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {pendingSkills.map((n) => (
                      <SkillChip
                        key={`skill:${n}`}
                        name={n}
                        onRemove={() =>
                          setPendingSkills(
                            session.id,
                            pendingSkills.filter((x) => x !== n)
                          )
                        }
                      />
                    ))}
                    {pending.map((a) => (
                      <ComposerAttachmentChip
                        key={a.id}
                        item={a}
                        support={a.info ? supportOf(a.info) : undefined}
                        onRemove={() => removeAttachment(session.id, a.id)}
                      />
                    ))}
                  </div>
                )}
                {voiceActive && (
                  // durante o ditado: digitado + ditado (translúcido) no mesmo campo, somente leitura
                  <DictationDraft
                    ref={draftRef}
                    text={text}
                    anchor={draftAnchor}
                    partial={dictation.partial}
                    state={dictation.state}
                    // sem parcial ainda: "Preparando a GPU…" antes do "Ouvindo…"
                    gpuText={dictation.state === 'stopping' ? null : gpuText}
                    onKeyDown={(e) => {
                      // Enter conclui e envia (como o botão de enviar); Shift+Enter não faz nada
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        if (canSendVoice) finishAndSend()
                      }
                    }}
                  />
                )}
                {!blocked && <MentionPopup m={mentions} />}
                {!blocked && (
                  <div className={cn('relative', voiceActive && 'hidden')}>
                    <AutoTextarea
                      ref={ref}
                      value={text}
                      minRows={1}
                      maxRows={14}
                      placeholder={
                        busy
                          ? 'Enviar para a fila…'
                          : session.depth > 0
                            ? 'Mensagem ao subagente…'
                            : 'Mensagem…'
                      }
                      onChange={(e) => {
                        setText(e.target.value)
                        mentions.track(e.target)
                      }}
                      onSelect={(e) => mentions.track(e.currentTarget)}
                      onBlur={() => mentions.track(null)}
                      onPaste={(e) => {
                        const files = [...e.clipboardData.files]
                        if (!files.length) return
                        e.preventDefault()
                        void addFiles(session.id, files.map(pastedName))
                      }}
                      onKeyDown={(e) => {
                        // popup do `@` aberto: ↑/↓, Tab/Enter (aceitar) e Esc são dele
                        if (mentions.onKeyDown(e)) return
                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          void submit()
                        }
                      }}
                      // durante o ditado o espelho toma o lugar (o valor fica intocado até o desfecho)
                      readOnly={voiceActive}
                      aria-hidden={voiceActive || undefined}
                      aria-autocomplete="list"
                      aria-expanded={mentions.open}
                      className="relative block w-full bg-transparent px-4 pt-2 pb-2 text-[14px] leading-6 outline-none"
                    />
                    {/* chips das menções, por cima do texto cru (depois da textarea = pintado acima) */}
                    {!voiceActive && (
                      <MentionHighlight
                        text={text}
                        textarea={ref}
                        known={mentions.known}
                        selection={mentions.selection}
                        className="px-4 pt-2 pb-2 text-[14px] leading-6"
                      />
                    )}
                  </div>
                )}
                <BarLevelsContext.Provider value={barLevels}>
                  <div
                    ref={barRef}
                    data-testid="composer-toolbar"
                    data-mode={voiceActive ? 'dictation' : 'normal'}
                    data-bar-clip
                    className={cn(
                      'flex items-center gap-1.5 overflow-x-clip px-2.5 pb-2.5',
                      blocked && 'pt-2.5'
                    )}
                  >
                    {voiceActive ? (
                      // ditado: [ mic | waveform | … | (parar agente) | [ × | ✓ ] | enviar ]
                      <>
                        <span
                          role="img"
                          data-testid="voice-recording"
                          data-state={dictation.state}
                          data-has-text={hasSpoken ? 'true' : 'false'}
                          aria-label={
                            gpuText
                              ? 'Preparando a GPU para o ditado'
                              : hasSpoken
                                ? 'Ditando — transcrevendo'
                                : 'Ditando — ouvindo'
                          }
                          className={cn(
                            'flex size-7 shrink-0 items-center justify-center',
                            hasSpoken ? 'text-accent-strong' : 'text-subtle'
                          )}
                        >
                          {gpuText && !hasSpoken ? (
                            <Spinner className="size-3.5" />
                          ) : (
                            <Mic
                              className={cn(
                                'size-4',
                                dictation.state === 'recording' && 'animate-pulse-soft'
                              )}
                            />
                          )}
                        </span>
                        <Waveform
                          level={dictation.level}
                          recording={dictation.state === 'recording'}
                          simulate={import.meta.env.VITE_CLEAR_MOCK === '1'}
                          className="h-5 w-20 min-w-6 shrink"
                        />
                        <div data-bar-spacer className="min-w-0 flex-1" />
                        <div className="flex shrink-0 items-center gap-1.5">
                          {busy && (
                            <Tip label="Parar o agente">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void run(() => api.agent.stop(session.id), 'Falha ao parar')
                                }}
                                className="press flex size-7 shrink-0 items-center justify-center rounded-full bg-action text-on-action action-hover"
                                aria-label="Parar o agente"
                                data-testid="agent-stop-button"
                              >
                                <Square className="size-3" fill="currentColor" />
                              </button>
                            </Tip>
                          )}
                          <div
                            role="group"
                            aria-label="Ditado"
                            data-testid="voice-dictation-actions"
                            className="flex shrink-0 items-center gap-1.5"
                          >
                            <Tip label="Cancelar — descarta o que foi ditado" shortcut="Esc">
                              <button
                                type="button"
                                data-testid="voice-cancel-button"
                                aria-label="Cancelar ditado"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  cancelDictation()
                                }}
                                className="press flex size-7 items-center justify-center rounded-full bg-hover text-subtle hover:bg-active hover:text-fg focus-visible:bg-active focus-visible:outline-none"
                              >
                                <X className="size-4" />
                              </button>
                            </Tip>
                            <Tip
                              label={
                                dictation.state === 'stopping'
                                  ? 'Finalizando a transcrição…'
                                  : 'Concluir — o texto ditado entra no campo'
                              }
                            >
                              <button
                                type="button"
                                data-testid="voice-finish-button"
                                data-state={dictation.state}
                                aria-label={
                                  dictation.state === 'stopping'
                                    ? 'Finalizando a transcrição'
                                    : 'Concluir transcrição'
                                }
                                disabled={dictation.state !== 'recording'}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  finishDictation()
                                }}
                                className="press flex size-7 items-center justify-center rounded-full bg-accent-soft text-accent-strong hover:bg-active focus-visible:bg-active focus-visible:outline-none disabled:bg-hover disabled:text-faint"
                              >
                                {dictation.state === 'stopping' ? (
                                  <Spinner className="size-3.5" />
                                ) : (
                                  <Check className="size-4" strokeWidth={2.25} />
                                )}
                              </button>
                            </Tip>
                          </div>
                          <Tip
                            label={
                              sendWaiting
                                ? 'Concluindo a transcrição para enviar…'
                                : busy
                                  ? 'Concluir a transcrição e adicionar à fila'
                                  : 'Concluir a transcrição e enviar'
                            }
                            shortcut="Enter"
                          >
                            <button
                              type="button"
                              data-testid="composer-send"
                              data-waiting={sendWaiting ? 'true' : undefined}
                              disabled={!canSendVoice}
                              onClick={(e) => {
                                e.stopPropagation()
                                finishAndSend()
                              }}
                              className="press flex size-7 shrink-0 items-center justify-center rounded-full bg-action text-on-action action-hover disabled:bg-hover disabled:text-faint"
                              aria-label={
                                busy ? 'Concluir e adicionar à fila' : 'Concluir e enviar'
                              }
                            >
                              {sendWaiting ? (
                                <Spinner className="size-3.5" />
                              ) : (
                                <ArrowUp className="size-4" strokeWidth={2.25} />
                              )}
                            </button>
                          </Tip>
                        </div>
                      </>
                    ) : (
                      // normal: [ clip | skills | host | </> · estado | … | modelo ◯ | gasto ◎ |
                      //           [ telefone | mic | ˅ ] | (parar) | enviar ]
                      // (◯ contexto logo depois do modelo; ◎ cota da assinatura depois do gasto)
                      <>
                        {!blocked && (
                          <Tip label={attachTip}>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                void pickFiles(session.id)
                              }}
                              className="press flex size-7 shrink-0 items-center justify-center rounded-full bg-hover text-subtle hover:bg-active hover:text-fg"
                              aria-label="Anexar arquivos"
                            >
                              <Paperclip className="size-4" />
                            </button>
                          </Tip>
                        )}
                        {!blocked && chat && (
                          <SkillPickerButton chat={chat} sessionId={session.id} />
                        )}
                        {chat && <ComposerHost chat={chat} />}
                        <span className="flex shrink-0 items-center gap-1.5 text-[12px] whitespace-nowrap text-faint">
                          <ComposerApiInfo running={busy} />
                          {busy ? (
                            <ComposerStatus
                              text={
                                question || elicit || session.status === 'awaiting_input'
                                  ? 'Aguardando sua resposta'
                                  : retry || session.status === 'awaiting_retry'
                                    ? 'Aguardando sua decisão (falha de conexão)'
                                    : session.status === 'awaiting_approval'
                                      ? 'Aguardando aprovação'
                                      : session.status === 'waiting'
                                        ? 'Aguardando subagentes'
                                        : compaction?.state === 'running'
                                          ? 'Compactando conversa…'
                                          : 'Trabalhando…'
                              }
                            />
                          ) : mention ? null : (
                            <ComposerHint />
                          )}
                          {mention && mentionShown && (
                            <ComposerFileChip
                              chatId={session.chatId}
                              name={mention.name}
                              shown={mentionShown}
                            />
                          )}
                        </span>
                        <div data-bar-spacer className="min-w-0 flex-1" />
                        <div className="flex shrink-0 items-center gap-1.5">
                          {chat && (
                            <ModelPill
                              providerId={sessionProviderId(
                                chat.config,
                                session.depth > 0 ? session : null
                              )}
                              model={session.depth > 0 ? session.model : chat.config.model}
                              chat={chat}
                              session={session}
                            />
                          )}
                          {chat && <ContextMeter chat={chat} session={session} className="-ml-1" />}
                          {chat && <SpendButton chat={chat} />}
                          {chat && (
                            <QuotaChip
                              providerId={sessionProviderId(
                                chat.config,
                                session.depth > 0 ? session : null
                              )}
                            />
                          )}
                          {!blocked && (
                            <span className="flex shrink-0 empty:hidden">
                              <VoiceGroup
                                dictation={dictation}
                                session={session}
                                dictationOff={
                                  callActive
                                    ? 'Ditado indisponível durante a chamada de voz'
                                    : dictationUnavailable
                                }
                                dictationNote={voiceFallbackNote('stt', voiceRes?.stt)}
                                voiceState={
                                  voiceRes?.stt
                                    ? voiceRes.stt.available
                                      ? voiceRes.stt.fallback
                                        ? 'fallback'
                                        : null
                                      : voiceRes.stt.unconfigured
                                        ? 'unconfigured'
                                        : 'unavailable'
                                    : null
                                }
                              />
                            </span>
                          )}
                          {busy && (
                            <Tip label="Parar">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void run(() => api.agent.stop(session.id), 'Falha ao parar')
                                }}
                                className="press flex size-7 shrink-0 items-center justify-center rounded-full bg-action text-on-action action-hover"
                                aria-label="Parar"
                                data-testid="agent-stop-button"
                              >
                                <Square className="size-3" fill="currentColor" />
                              </button>
                            </Tip>
                          )}
                          {!blocked && (
                            <Tip label={busy ? 'Adicionar à fila' : 'Enviar'} shortcut="Enter">
                              <button
                                type="button"
                                data-testid="composer-send"
                                disabled={!canSend}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void submit()
                                }}
                                className="press flex size-7 shrink-0 items-center justify-center rounded-full bg-action text-on-action action-hover disabled:bg-hover disabled:text-faint"
                                aria-label="Enviar"
                              >
                                <ArrowUp className="size-4" strokeWidth={2.25} />
                              </button>
                            </Tip>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </BarLevelsContext.Provider>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
