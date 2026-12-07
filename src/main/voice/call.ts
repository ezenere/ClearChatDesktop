// Chamada de voz meia-duplex (Feature B) — o dono do turno no main, SEM Electron/UI/IPC (a fiação
// fica em `src/main/ipc.ts`; o renderer é o "sensor": captura contínua, fim de turno adaptativo e a
// reprodução). Ver SPEC.md → "Áudio → Chamada de voz (meia-duplex)".
//
// Um turno de voz = fala do usuário → transcrição final (sessão `voice:transcribe:*` do renderer;
// a especulativa reaproveitada quando o usuário não voltou a falar) → `turn(text)` envia pelo MESMO
// caminho do composer (`sendTurn` = runner.send — fila/⚡ respeitadas; o histórico é idêntico ao de
// um turno de texto) → preâmbulo curto (filler) → resposta em streaming → TTS POR SENTENÇA (a 1ª
// frase também corta na vírgula, exceto com o TTS de texto em streaming; bytes na ordem, sem
// sobreposição; a 1ª frase espera o preâmbulo terminar — nunca corta no meio da palavra) → próxima
// escuta.
//
// A fala do assistente vem dos eventos do runner (`onAgentEvent`): `draft` (conteúdo acumulado em
// streaming, com monotonicidade por passo) e `message-added` (flush autoritativo do passo). Erros
// persistidos (`meta.kind 'error'`) NÃO são falados. O histórico só guarda o que foi OUVIDO:
// - turno continuado (o usuário volta a falar antes de ouvir a resposta): a resposta fica retida; com
//   o agente ainda PENSANDO (nada saiu do passo atual — nem texto nem tool) o turno PARA já no início
//   da fala; depois disso (texto saindo, tool rodando) só a fala que passa do limiar do barge-in
//   (`bargeInVoicedMs` de VOZ — o renderer avisa com `speechSustained`) o para (tools e resultados
//   ficam; o texto não ouvido sai) — fala curta espera a transcrição. Com texto, a fala vira uma mensagem NOVA (nunca unida à
//   anterior; a resposta não ouvida sai); ruído/"uhum" devolve a resposta retida (o turno nunca
//   parou) ou retoma o turno parado (`resumeTurn`);
// - barge-in no meio da resposta: o turno é parado e o texto do assistente é truncado ao que foi
//   falado (`interrupted: true`); nada nunca falado fica (`amendTurn` → `amendVoiceTurn`).
import type {
  Chat,
  ChatConfig,
  Session,
  StoredMessage,
  AgentEvent,
  MessageMeta
} from '@shared/types'
import type { VoiceCallTimelineEvent } from '@shared/ipc'
import { isDisplayOnly } from '@shared/context'
import { isEmptyInterrupted } from '@shared/interrupted'
import {
  DEFAULT_FILLER_DELAY_MS,
  DEFAULT_TURN_SILENCE_MS,
  DEFAULT_TURN_TIMING,
  normalizeDelayPhrases,
  resolveDelayPhrasePools,
  resolveFillerPool,
  resolveToolPhrasePool,
  resolveTurnSilenceMs,
  resolveTurnTiming,
  resolveVoiceCallConfig,
  type AudioInputSettings,
  type FillerContext,
  type ResolvedVoiceCall,
  type SttSettings,
  type TtsSettings,
  type TurnTiming,
  type VoiceCallConfig,
  type VoiceCallDefaults,
  type VoiceCallState,
  type VoiceDelayPhrases,
  effectivePhrasePools
} from '@shared/voice'
import {
  DELAY_RECENT_WINDOW,
  EMPTY_DELAY_STATE,
  EMPTY_FILLER_STATE,
  EVAL_TAIL_MAX_CHARS,
  FILLER_RECENT_WINDOW,
  KEEPALIVE_MAX_PER_TURN,
  TOOL_PHRASE_RECENT_WINDOW,
  classifyFillerContext,
  fillerShouldFire,
  fillerBelowMinSpeech,
  fillerTooShort,
  keepAliveContext,
  keepAliveDueAt,
  pickDelayPhrase,
  pickFillerPhrase,
  pickToolPhrase,
  thanksSkipReason,
  toolPhraseCategory,
  toolPhraseSkipReason,
  toolPhraseWaitFor,
  type ToolPhraseWait,
  type BargeInReason,
  type DelayPhraseState,
  type FillerState,
  type KeepAliveContext
} from '@shared/voicePolicy'
import { isBackchannelText } from '@shared/voiceTurn'
import { stripBargeInHallucinations } from '@shared/speechGate'
import { isOnlyAudioTags, stripAudioTags } from '@shared/audioTags'
import { heardPrefix } from '@shared/heardText'
import { ttsSupportsAudioTags } from '@shared/voiceCatalog'
import {
  CALL_START_TEXT,
  callEndText,
  type VoiceCallEndedBy,
  type VoiceCallMark,
  type VoiceCallUsage,
  type VoiceMessageMeta
} from '@shared/voiceCallMarks'
import type { ClipClass } from './clips'
import type { VoiceEvalEvent } from './evalLog'
import { classifyVoiceError, type VoiceFailure, type VoiceFailureSource } from './callErrors'
import type { TtsTextFeed } from './elevenlabsStream'
import { FIRST_CHUNK_COMMA_MIN, splitSentences } from './sentences'
import { VoiceTurnMachine, isBusyStatus } from './turnMachine'

/** Utterance falada (evento `voice:call:utterance`) — bytes completos de uma sentença/clip. */
export interface VoiceCallUtterance {
  id: string
  audio: Uint8Array
  mime: string
  /**
   * Origem do áudio (sentença da resposta, preâmbulo ou frase de demora sintetizada ao vivo);
   * ausente = 'sentence'.
   */
  kind?: 'sentence' | 'filler' | 'delay' | 'tool'
  /** Sentença da resposta: o texto dela (a leitura ao vivo do chat esmaece o que ainda não tocou). */
  text?: string
}

export interface VoiceCallSessionInfo {
  chatId: string
  depth: number
  busy: boolean
}

/** Ajuste do histórico de um turno interrompido (ver `amendVoiceTurn` no runner). */
export interface VoiceCallAmend {
  userMessageId: string
  /** Turno continuado sem tools: a mensagem do usuário e tudo depois dela saem. */
  dropUser: boolean
  /**
   * Sentenças FALADAS por mensagem do assistente (id → sentenças, na ordem). Função = avaliada
   * DEPOIS de parar o turno (o passo em streaming só ganha id de mensagem no abort).
   */
  spoken: Record<string, string[]> | (() => Record<string, string[]>)
}

/** Número finito ≥ 0 arredondado (lixo/negativo → 0; nunca NaN/Infinity na timeline). */
const finiteMs = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0
  return n > 0 ? n : 0
}

const BARGE_IN_REASONS: readonly BargeInReason[] = ['voiced', 'words', 'stop-word']

/** Chama uma dependência opcional sem nunca derrubar a chamada (falha → `fallback`). */
function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/** Frase de ferramenta pronta (clipe ou síntese ao vivo) — a que toca já ou espera na fila. */
interface QueuedToolPhrase {
  category: NonNullable<ReturnType<typeof toolPhraseCategory>>
  /** Variante (1-based) no pool. */
  variant: number
  text: string
  audio: Uint8Array
  mime: string
  /** Sintetizada ao vivo (sem clipe). */
  live: boolean
  decidedAt: number
  /** O que ela esperou terminar na fila (null = tocou já). */
  wait: ToolPhraseWait | null
}

/** Dependências injetadas (testes usam fakes; a fiação real está em `src/main/ipc.ts`). */
export interface VoiceCallDeps {
  /**
   * Envia a transcrição final como mensagem do usuário (mesmo caminho do composer). `meta` =
   * `{ voice }` da fala (chamada, duração, modelo da transcrição) gravado junto da mensagem.
   */
  sendTurn(sessionId: string, text: string, meta?: MessageMeta): void
  /**
   * Síntese de uma sentença (bytes completos). Abort = descartada (barge-in/stop). `unitStartsMs`
   * (opcional) = alinhamento exato por letra (ElevenLabs WebSocket) — o "ouvido" em palavras.
   */
  synth(
    text: string,
    signal: AbortSignal
  ): Promise<{ audio: Uint8Array; mime: string; unitStartsMs?: () => number[] | null }>
  /**
   * Síntese de uma FRASE DE ESPERA ("Só mais um instante…", "Obrigado por aguardar." sem clipe): mesma voz e
   * backend da chamada, mas uma request à parte da resposta (ElevenLabs: REST — nunca o contexto
   * WebSocket da resposta, que misturaria o texto/alinhamento) e com os bytes completos. Pode
   * correr em paralelo com a síntese da resposta. Ausente = `synth`.
   */
  synthPhrase?(text: string, signal: AbortSignal): Promise<{ audio: Uint8Array; mime: string }>
  /** Timers dos preâmbulos/frases de espera (padrão `setTimeout`; testes injetam um relógio fake). */
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
  /** Estado da chamada para o renderer (canal `voice:call:state`). */
  emitState(state: VoiceCallState): void
  /** Utterance falada para o renderer (canal `voice:call:utterance`). */
  emitUtterance(utterance: VoiceCallUtterance): void
  /** Cancela uma utterance no renderer (canal `voice:call:utterance-cancel` — com fade curto). */
  emitUtteranceCancel(id: string): void
  /** Evento da timeline da chamada (canal `voice:call:timeline` — UI/métricas/calibração). */
  emitTimeline(event: VoiceCallTimelineEvent): void
  /** Registra uma decisão de preâmbulo no log de diagnóstico (`<userData>/voice-eval/*.jsonl`). */
  logEval(event: VoiceEvalEvent): void
  /**
   * Bytes de um clipe pré-gerado em dia com a definição atual (SPEC → "Serviço de TTS (clipes)");
   * null = clipe ausente/velho (o preâmbulo não toca — nada é sintetizado no lugar).
   */
  clip(cls: ClipClass, n: number): Promise<{ audio: Uint8Array; mime: string } | null>
  /** Info da sessão (null = não existe). */
  sessionInfo(sessionId: string): VoiceCallSessionInfo | null
  /** Config do chat para resolver os overrides de request (persona snapshot já aplicada). */
  chatConfig(chatId: string): ChatConfig | null
  /**
   * Config de voz da persona de origem do chat (`presetId`, lida ao vivo): campos null do chat a
   * herdam (chat > persona > global). Ausente = sem camada de persona.
   */
  personaVoice?(chatId: string): VoiceCallConfig | null
  /**
   * A transcrição especulativa vai pela API (lenta — sem motor local para o veredito)? Então o
   * turno não espera o teto com ela pendente (`TurnTiming.pendingMs` = silêncio fixo) e a final
   * reaproveita a especulação em voo. Ausente = false.
   */
  slowSpeculation?(): boolean
  /**
   * Classifica uma falha de STT/TTS da chamada (fatal × transitória, motivo legível). Ausente =
   * `classifyVoiceError` com um rótulo genérico. null = cancelamento (não é falha).
   */
  classifyError?(e: unknown, source: VoiceFailureSource): VoiceFailure | null
  /** A chamada terminou (por qualquer motivo): o IPC derruba os streams de TTS em curso. */
  onCallEnded?(): void
  /**
   * Settings de voz completas (lidas a cada uso — a tela de Configurações pode mudá-las). Com
   * `chatId` (a chamada sempre passa o do chat dela): a fala/transcrição EFETIVAS daquele chat — a
   * voz da persona/chat quando disponível neste dispositivo, senão a daqui (protocolo 1.9.0,
   * `resolveTtsVoice`/`resolveSttVoice` em `@shared/voice`).
   */
  settings(chatId?: string | null): {
    defaults: VoiceCallDefaults
    audioInput: AudioInputSettings
    stt: SttSettings
    tts: TtsSettings
  }
  /** Assina os eventos do runner (main → main). */
  onEvent(cb: (e: AgentEvent) => void): () => void
  /**
   * Para o turno do agente e ajusta o histórico ao que foi falado (`amendVoiceTurn` do runner).
   * Ausente = sem ajuste (testes antigos; o turno segue como antes).
   */
  amendTurn?(sessionId: string, amend: VoiceCallAmend): Promise<void>
  /**
   * Retoma o turno do agente parado pela fala do usuário que virou ruído/"uhum" (o histórico já foi
   * ajustado — termina numa mensagem do usuário ou num resultado de tool). true = voltou a rodar.
   * Ausente = o turno parado fica parado.
   */
  resumeTurn?(sessionId: string): boolean | Promise<boolean>
  /** Relógio em ms (padrão `Date.now`; injetável para testes de expiração/cooldown). */
  now?: () => number
  /** PRNG determinístico (padrão `Math.random`; injetável para testes das frases sorteadas). */
  rng?: () => number
  /** Espera do preâmbulo depois do turno (padrão `voiceCallDefaults.fillers.delayMs` — 250 ms). */
  fillerDelayMs?: number
  /**
   * [tts-feed] TTS de entrada em streaming (ElevenLabs WebSocket — `elevenlabsStream.ts`), lido a
   * cada uso; null/ausente = só o `synth` por sentença (os demais backends). Ganchos best-effort:
   * o texto da sentença incompleta vai ao TTS antes do corte e o corte já faz o flush; o `synth`
   * da sentença continua sendo chamado na ordem (ele pega o que o feed preparou); o fim da resposta
   * (`end`) fecha o contexto. Com feed, a 1ª frase NÃO corta na vírgula.
   */
  ttsFeed?: () => TtsTextFeed | null
  /**
   * Grava um marcador da chamada no histórico (mensagem só de exibição, `meta.kind 'voice-call'` —
   * nunca vai à API). Ausente = sem marcadores (testes antigos).
   */
  appendMarker?(sessionId: string, content: string, meta: MessageMeta): void
  /** Caminho ativo da sessão (soma o custo do LLM dos turnos da chamada no marcador de fim). */
  sessionMessages?(sessionId: string): StoredMessage[]
  /** Preço de lista da voz por caractere (US$; OpenRouter) — custo ≈ da fala. null = desconhecido. */
  ttsUnitPrice?(): number | null
  /** Id da chamada (padrão `crypto.randomUUID`). */
  newCallId?(): string
  /**
   * Espera máxima pelo fim da reprodução depois do `end_call` (ms; padrão 30 s): o renderer pode
   * não avisar o `playback-idle` (janela escondida/erro) — a chamada cai mesmo assim.
   */
  hangupMaxWaitMs?: number
}

/** Medição da chamada em andamento (vira `VoiceCallUsage` no marcador de fim). */
interface CallMeter {
  callId: string
  sessionId: string
  startedAt: number
  turns: number
  userSpeechMs: number
  stt: VoiceCallUsage['stt']
  tts: VoiceCallUsage['tts']
}

/** Transcrição final da chamada (o IPC repassa o resultado de `voice:transcribe:stop`). */
export interface VoiceCallTranscript {
  text: string
  model?: string
  backend?: 'api' | 'local'
  /** Áudio da fala (ms). */
  audioMs?: number
}

/**
 * "Obrigado por aguardar" preparado no turno (assim que a 1ª "manter viva" é falada): o clipe
 * `THANKS_<n>` carregado ou a síntese ao vivo em paralelo (`ready` null = ainda não pronto).
 */
interface ThanksEntry {
  /** Índice no pool (0-based). */
  idx: number
  text: string
  /** Síntese ao vivo em voo (sem clipe); null = clipe/pronto. */
  abort: AbortController | null
  ready: { audio: Uint8Array; mime: string } | null
  /** De onde veio (timeline): clipe pré-gerado ou síntese ao vivo. */
  source: 'clip' | 'live' | null
}

/** Turno do usuário em andamento (o que o histórico tem dele). */
interface TurnInfo {
  text: string
  userMessageId: string | null
  toolsRan: boolean
  /** `meta.voice` da fala que abriu o turno. */
  voice?: VoiceMessageMeta
  /** Tempo com VOZ da fala do turno (ms — `VoicedSpan` do renderer); null = desconhecido. */
  voicedMs?: number | null
}

/** Turno parado pela fala do usuário (turno continuado), esperando a transcrição. */
interface CancelledTurn {
  sessionId: string
  turn: TurnInfo
  /** O ajuste do histórico (parar o turno + tirar o não ouvido). */
  amended: Promise<void>
  /** O preâmbulo/frase de ferramenta do turno já tinham saído (a retomada não repete). */
  fillerUsed: boolean
  toolDecided: boolean
}

export class VoiceCallManager {
  readonly #deps: VoiceCallDeps
  readonly #machine: VoiceTurnMachine
  #sessionId: string | null = null
  #chatId: string | null = null
  #muted = false
  #turnSilenceMs: number = DEFAULT_TURN_SILENCE_MS
  #turnTiming: TurnTiming = DEFAULT_TURN_TIMING
  #error: string | null = null
  /** Motivo do fim da chamada por falha (fica no estado inativo até a próxima chamada). */
  #endedReason: string | null = null
  /** Fase "Preparando a GPU…" (texto do andamento; null = pronta — o renderer abre o microfone). */
  #preparing: string | null = null
  /** Uma falha transitória no meio de um stream já aconteceu (a segunda encerra a chamada). */
  #transientStrike = false
  // ---- feed do texto do assistente (por passo do loop; monotônico contra rewinds de retry) ----
  #lastContent = ''
  #feed = ''
  /** A resposta em andamento não é mais falada (barge-in/turno continuado). */
  #speakCancelled = false
  // ---- pipeline de síntese (serial; sentenças na ordem, sem sobreposição) ----
  #synthQueue: { text: string; gen: number; key: number; attempt: number }[] = []
  #synthGen = 0
  #synthRunning = false
  #synthAbort: AbortController | null = null
  #uttSeq = 0
  // ---- turno + o que foi falado (histórico só com o ouvido) ----
  #turn: TurnInfo | null = null
  /** Chave → texto de cada sentença cortada no turno (ordem = chave crescente). */
  #keyText = new Map<number, string>()
  #keySeq = 0
  /** Sentenças do passo atual (ainda sem mensagem persistida). */
  #stepKeys: number[] = []
  /** Mensagem do assistente → chaves das sentenças dela. */
  #msgKeys = new Map<string, number[]>()
  /** Utterance de sentença emitida → chave. */
  #uttKey = new Map<string, number>()
  /** Utterance de sentença → o texto que foi à síntese + o alinhamento exato (quando o motor dá). */
  #uttSpeech = new Map<string, { speech: string; unitStartsMs?: () => number[] | null }>()
  /** Sentenças já cortadas neste turno (a 1ª também corta na vírgula). */
  #sentencesThisTurn = 0
  /**
   * Resposta retida: o usuário voltou a falar antes de ouvir qualquer frase — nada é falado até a
   * transcrição dizer se é continuação (texto) ou ruído (vazio → as frases retidas voltam).
   */
  #holdAnswer = false
  /** Frases não ouvidas guardadas durante a retenção (chave + texto, na ordem). */
  #heldTexts: { key: number; text: string }[] = []
  /**
   * O usuário voltou a falar com a transcrição da fala anterior ainda em voo: o texto dela não vira
   * turno sozinho — é carregado e unido ao da fala seguinte (`awaiting` = a transcrição em voo).
   */
  #carry: { awaiting: boolean; text: string } | null = null
  // ---- preâmbulo pós-turno (1 por turno; nunca cortado pela resposta) ----
  #filler: FillerState = { ...EMPTY_FILLER_STATE }
  #fillerTimer: unknown = null
  #fillerUttId: string | null = null
  /** Geração do filler (async): reset/stop/barge-in descartam a carga de clip em voo. */
  #fillerGen = 0
  /** Contexto do turno que escolhe a frase do pool. */
  #fillerContext: FillerContext = 'generic'
  /** Índices (0-based) do pool usados por último (nunca repete os últimos `FILLER_RECENT_WINDOW`). */
  #fillerRecent: number[] = []
  /** Reprodução em curso no renderer (utterance emitida e fila ainda não vazia). */
  #playbackActive = false
  // ---- frases de espera ("manter viva" + "obrigado por aguardar"; nunca no histórico — SPEC →
  // "Frases de demora") ----
  #delay: DelayPhraseState = { ...EMPTY_DELAY_STATE }
  #delayTimer: unknown = null
  /** Geração das frases de espera: reset/stop/barge-in descartam as sínteses em voo. */
  #delayGen = 0
  /** Síntese em voo da frase "manter viva" (abortada quando a resposta chega antes). */
  #keepAliveAbort: AbortController | null = null
  /** "Obrigado por aguardar" do turno: preparado (clipe/síntese em voo ou pronta), esperando a resposta. */
  #thanks: ThanksEntry | null = null
  /** Frase de espera emitida e ainda tocando (até o `playback-idle`). */
  #delayPlaying: { id: string; kind: 'keepalive' | 'thanks' } | null = null
  /** Índices usados por último em cada pool (nunca repete os últimos `DELAY_RECENT_WINDOW`). */
  #delayRecent: Record<KeepAliveContext | 'thanks', number[]> = {
    thinking: [],
    tool: [],
    thanks: []
  }
  /** Tools em execução agora (escolhem o pool da "manter viva": ferramenta × pensando). */
  #toolsRunningIds = new Set<string>()
  /** A sessão espera o USUÁRIO (aprovação na tela/`ask_user`): nada de "só mais um instante". */
  #awaitingUser = false
  // ---- frase de ferramenta (1ª tool do turno — SPEC → "Frases de ferramenta") ----
  /** A frase de ferramenta deste turno já foi decidida (tocou, pulada ou descartada): no máx. 1. */
  #toolDecided = false
  /** Geração: reset/stop/fala do usuário descartam a carga/síntese em voo. */
  #toolGen = 0
  /** Frase de ferramenta emitida e ainda tocando (até o `playback-idle`). */
  #toolUttId: string | null = null
  /** Síntese ao vivo em voo (clipe ausente). */
  #toolAbort: AbortController | null = null
  /** Índices do pool usados por último (nunca repete os últimos `TOOL_PHRASE_RECENT_WINDOW`). */
  #toolRecent: number[] = []
  /**
   * Frase de ferramenta pronta esperando o áudio tocando terminar (preâmbulo, "manter viva", a
   * resposta anterior): sai no `playback-idle`, logo depois dele — nunca sobrepõe nem corta; cai se a
   * resposta começar antes, o usuário falar, o desligamento armar ou a chamada acabar.
   */
  #toolQueued: QueuedToolPhrase | null = null
  /** tool_call id → nome (das mensagens do assistente — o `tool-running` só traz o id). */
  #toolNames = new Map<string, string>()
  // ---- histórico e custos da chamada (marcadores, meta.voice) ----
  #meter: CallMeter | null = null
  /** Última transcrição final ainda não usada num turno (vira o `meta.voice` da fala). */
  #lastTranscript: VoiceCallTranscript | null = null
  /**
   * A fala cuja transcrição chega no próximo `turn` INTERROMPEU a resposta (barge-in, ou fala na
   * pausa entre frases já ouvidas): alucinação conhecida no começo/fim dela sai
   * (`stripBargeInHallucinations`).
   */
  #interruptingSpeech = false
  /**
   * Turno do agente PARADO porque o usuário voltou a falar antes de ouvir a resposta (turno
   * continuado): a transcrição decide — com texto vira a mensagem nova; ruído/"uhum" retoma o turno
   * (`resumeTurn`), sem repetir o preâmbulo/frase de ferramenta que já saíram nele.
   */
  #cancelled: CancelledTurn | null = null
  /**
   * O passo atual do agente já produziu algo (texto ou tool call no draft/na mensagem) — "saiu do
   * pensamento". Zera no turno novo e quando as tools do passo terminam (o próximo passo começa
   * pensando). Enquanto false (e sem tool rodando), a fala do usuário para o turno na hora.
   */
  #stepOutput = false
  /**
   * Falas transcritas acumuladas para o próximo envio (fila/turno continuado unem várias).
   * `voicedMs` = tempo com VOZ (renderer; sem silêncio antes/depois nem a espera do fim de turno)
   * — null enquanto nenhuma fala trouxe a medida.
   */
  #speechAcc: { audioMs: number; model?: string; voicedMs: number | null } = {
    audioMs: 0,
    voicedMs: null
  }
  /** Tempo com voz do turno sendo enviado (o `message-added` do usuário arma o preâmbulo com ele). */
  #sendingVoicedMs: number | null = null
  /** Marcador de fim esperando a sessão ficar ociosa (o turno do agente ainda rodava). */
  #pendingEnd: {
    sessionId: string
    write: () => void
    timer: ReturnType<typeof setTimeout>
  } | null = null
  // ---- end_call: desligar depois de a despedida tocar ----
  /** tool_call ids de `end_call` vistos nas respostas (o resultado ok arma o desligamento). */
  #endCallIds = new Set<string>()
  /** Desligamento pedido pelo agente (cai quando a resposta terminar de tocar). */
  #hangup: { reason: string | null; timer: ReturnType<typeof setTimeout> | null } | null = null

  constructor(deps: VoiceCallDeps) {
    this.#deps = deps
    this.#machine = new VoiceTurnMachine((text) => {
      if (this.#sessionId) {
        // antes do envio: o `message-added` do usuário pode chegar DENTRO do sendTurn (síncrono)
        // e completar o id da mensagem
        const voicedMs = this.#speechAcc.voicedMs
        const voice = this.#takeSpeechMeta()
        this.#turn = { text, userMessageId: null, toolsRan: false, voice, voicedMs }
        const before = this.#turn
        if (this.#meter) this.#meter.turns++
        this.#sendingVoicedMs = voicedMs
        try {
          this.#deps.sendTurn(this.#sessionId, text, { voice })
        } finally {
          this.#sendingVoicedMs = null
        }
        this.#emitTimeline({
          ts: this.#now(),
          kind: 'turn-sent',
          text: text.slice(0, EVAL_TAIL_MAX_CHARS)
        })
        // o preâmbulo entra logo (se a resposta não vier antes); o message-added já armou
        if (this.#turn === before) this.#armFiller(text, voicedMs)
      }
    })
    deps.onEvent((e) => this.#onAgentEvent(e))
  }

  // ---------------- API pública (canais `voice:call:*`) ----------------

  /** Entra na chamada da sessão (depth 0; uma chamada por vez). Erro legível → throw. */
  start(sessionId: string): VoiceCallState {
    if (this.#sessionId) throw new Error('Já existe uma chamada de voz ativa.')
    const info = this.#deps.sessionInfo(sessionId)
    if (!info) throw new Error('Sessão não encontrada.')
    if (info.depth > 0) throw new Error('A chamada de voz é só em sessões principais.')
    const { defaults, audioInput } = this.#deps.settings(info.chatId)
    // resolve com o chat da sessão (this.#chatId ainda não está setado aqui)
    const resolved = this.#resolvedFor(info.chatId)
    if (!resolved.enabled) throw new Error('Chamada de voz desativada para este chat.')
    this.#sessionId = sessionId
    this.#chatId = info.chatId
    this.#muted = false
    this.#interruptingSpeech = false
    this.#error = null
    this.#endedReason = null
    this.#preparing = null
    this.#transientStrike = false
    this.#turnSilenceMs = resolveTurnSilenceMs(defaults.turn, audioInput)
    const timing = resolveTurnTiming(defaults.turn)
    this.#turnTiming = this.#deps.slowSpeculation?.()
      ? { ...timing, pendingMs: timing.fallbackMs }
      : timing
    this.#turn = null
    this.#carry = null
    this.#resetResponse()
    this.#machine.start(info.busy)
    this.#beginMeter(sessionId)
    this.#emitState()
    return this.state()
  }

  /**
   * Sai da chamada (descarta fala pendente e para a fala do assistente). `reason` = fim por falha
   * (fica em `state().error` com a chamada inativa — o renderer mostra "Chamada encerrada: …").
   */
  stop(
    reason?: string,
    opts?: {
      by?: VoiceCallEndedBy
      note?: string | null
      /** Grava o marcador de fim já, mesmo com o turno rodando (app fechando). */
      immediate?: boolean
    }
  ): VoiceCallState {
    if (!this.#sessionId) return this.state()
    this.#endedReason = typeof reason === 'string' && reason ? reason : null
    const by: VoiceCallEndedBy = opts?.by ?? (this.#endedReason ? 'error' : 'user')
    this.#cancelHangup(null)
    this.#endMeter(
      by,
      by === 'error' ? this.#endedReason : (opts?.note ?? null),
      opts?.immediate === true
    )
    this.#speakCancelled = true
    this.#clearSynth()
    this.#ttsFeedCall((f) => f.close()) // [tts-feed] fim da chamada: fecha a conexão
    this.#resetFiller(true)
    this.#resetToolPhrase(true, 'stopped')
    this.#resetDelay(true, 'stopped')
    this.#awaitingUser = false
    this.#machine.stop()
    this.#sessionId = null
    this.#chatId = null
    this.#muted = false
    this.#interruptingSpeech = false
    this.#cancelled = null
    this.#error = null
    this.#preparing = null
    this.#turn = null
    this.#carry = null
    try {
      this.#deps.onCallEnded?.()
    } catch {
      /* derrubar streams nunca impede o fim da chamada */
    }
    this.#emitState()
    return this.state()
  }

  /**
   * Falha de STT/TTS fora do pipeline de síntese (transcrição final que falhou mesmo depois da
   * nova tentativa, parcial/segmento com erro fatal, stream de TTS que caiu no meio): fatal →
   * encerra; transitória → uma "falta" (`retried: true` = a nova tentativa já falhou → encerra;
   * senão a 2ª falta seguida encerra). Devolve true quando a chamada foi encerrada.
   */
  voiceApiError(source: VoiceFailureSource, e: unknown, opts?: { retried?: boolean }): boolean {
    if (!this.#sessionId) return false
    const f = this.#classify(e, source)
    if (!f) return false
    if (f.fatal || opts?.retried || this.#transientStrike) {
      this.#endWithError(f)
      return true
    }
    this.#transientStrike = true
    this.#error = f.reason
    this.#emitTimeline({ ts: this.#now(), kind: 'playback-error', class: source, reason: f.detail })
    this.#emitState()
    return false
  }

  #classify(e: unknown, source: VoiceFailureSource): VoiceFailure | null {
    return this.#deps.classifyError
      ? this.#deps.classifyError(e, source)
      : classifyVoiceError(e, source, 'provedor de voz')
  }

  /**
   * Encerra a chamada por falha: para o turno do agente (o histórico fica só com o que foi
   * emitido para tocar — as regras de sempre), descarta a síntese/streams e deixa o motivo no
   * estado inativo.
   */
  #endWithError(f: VoiceFailure): void {
    if (!this.#sessionId) return
    console.warn(`[clearchat] chamada de voz encerrada: ${f.reason} — ${f.detail}`)
    const emitted = [...this.#uttKey.keys()]
    const unheard = this.#synthQueue.length > 0 || this.#keyText.size > emitted.length
    if (this.#turn?.userMessageId && (this.#machine.responseInFlight || unheard))
      this.#interruptAnswer(emitted)
    this.stop(f.reason)
  }

  /**
   * Mudo do microfone (a captura é pausada no renderer/celular). O cliente fecha a fala em curso
   * ANTES do mudo (o que foi dito vira turno); se ela ainda estiver aberta aqui (cliente que só
   * descartou), ela termina como fala sem texto — a resposta retida volta, o turno parado retoma —
   * em vez de deixar a chamada presa em "Ouvindo…" (o mudo não encerrava o turno, 2026-11-16).
   */
  mute(muted: boolean): VoiceCallState {
    if (!this.#sessionId) return this.state()
    this.#muted = !!muted
    if (this.#muted && this.#machine.userSpeaking) {
      this.#interruptingSpeech = false
      this.#machine.speechEnded()
      this.#emitTimeline({ ts: this.#now(), kind: 'speech-end' })
      return this.turn('')
    }
    if (this.#muted) this.#interruptingSpeech = false
    this.#emitState()
    return this.state()
  }

  /**
   * O usuário começou a falar FORA da reprodução de uma frase da resposta (o renderer já descartou,
   * com fade, os clipes e as frases ainda não tocadas — `dropped`). NADA da resposta ouvido → turno
   * continuado: a resposta fica retida; com o agente ainda PENSANDO (nada saiu do passo atual) o
   * turno PARA já; depois disso, só a fala que passar do limiar do barge-in o para
   * (`speechSustained`) — fala curta (tosse, eco, "uhum") espera a transcrição. Parte já ouvida (pausa entre frases) → barge-in: o histórico fica só com o que foi
   * falado.
   */
  speechBegin(input?: { dropped?: string[] }): VoiceCallState {
    if (!this.#sessionId) return this.state()
    this.#cancelHangup('speech') // o usuário continuou falando: a chamada não cai
    // o preâmbulo tocando sai de cena (o renderer já cortou com fade); as frases de espera PAUSAM
    // (nunca falam por cima do usuário): ruído/"uhum" (transcrição vazia) retoma a espera do turno
    // — antes elas eram zeradas e nada mais tocava no turno; o turno novo/continuado rearma
    this.#resetFiller(true)
    this.#resetToolPhrase(true, 'user-speaking')
    this.#pauseDelay('user-speaking')
    // a fala anterior ainda está transcrevendo (o silêncio fechou o turno no meio da frase): o
    // texto dela será unido ao desta fala em vez de virar turno sozinho
    if (this.#machine.phase === 'transcribing') {
      this.#carry = { awaiting: true, text: this.#carry?.text ?? '' }
    }
    const dropped = new Set(Array.isArray(input?.dropped) ? input!.dropped : [])
    const emitted = [...this.#uttKey.keys()]
    const played = emitted.filter((id) => !dropped.has(id))
    const unheard = emitted.length > played.length || this.#synthQueue.length > 0
    const answerPending = this.#machine.responseInFlight || this.#keyText.size > 0
    if (this.#turn && !played.length && answerPending) {
      // nada da resposta foi ouvido: retém (frases descartadas voltam se for ruído); o agente ainda
      // PENSANDO para já (nada saiu do passo — nada se perde); trabalhando (texto saindo, tool
      // rodando), para se a fala durar (`speechSustained`)
      this.#beginHold(emitted)
      if (this.#thinkingNow() && this.#canCancelForSpeech()) this.#cancelForSpeech('thinking')
    } else if (played.length && (unheard || this.#machine.responseInFlight)) {
      // parte da resposta ouvida, o resto não: barge-in (para o turno, trunca ao falado)
      this.#interruptAnswer(played)
      this.#interruptingSpeech = true
    }
    this.#machine.speechBegan()
    this.#emitTimeline({ ts: this.#now(), kind: 'speech-start' })
    this.#emitState()
    return this.state()
  }

  /** O silêncio encerrou a fala: a transcrição final está em andamento. */
  speechEnd(): VoiceCallState {
    if (!this.#sessionId) return this.state()
    this.#machine.speechEnded()
    this.#emitTimeline({ ts: this.#now(), kind: 'speech-end' })
    this.#emitState()
    return this.state()
  }

  /**
   * A fala aberta passou do limiar do barge-in (`bargeInVoicedMs` de VOZ, medido no renderer —
   * tosse, eco e "uhum" ficam abaixo). No turno continuado (resposta retida, nada ouvido) com o
   * agente ainda trabalhando, o turno dele PARA agora — o usuário vai dizer mais; a transcrição decide
   * depois (texto → mensagem nova; ruído → retoma). Fora disso, nada.
   */
  speechSustained(): VoiceCallState {
    if (!this.#sessionId) return this.state()
    if (this.#holdAnswer && this.#canCancelForSpeech()) this.#cancelForSpeech('sustained')
    this.#emitState()
    return this.state()
  }

  /**
   * Transcrição final da fala do usuário. Sem resposta em andamento envia já (pelo caminho do
   * composer); com resposta em voo fica como PRÓXIMO turno (máx. 1 pendente). Turno CONTINUADO
   * (turno parado ou resposta retida, nada ouvido): com texto, a fala vira a mensagem NOVA; ruído/
   * "uhum" retoma o turno parado ou devolve a resposta retida.
   */
  turn(text: string, opts?: { speechMs?: number | null }): VoiceCallState {
    if (!this.#sessionId) return this.state()
    this.#error = null
    let t = typeof text === 'string' ? text.trim() : ''
    // fala que interrompeu o assistente: "Tchau."/"Obrigado." ali é alucinação do STT (eco,
    // respiração, digitação), nunca o usuário — sai antes de virar turno (um "tchau" fora de um
    // barge-in segue valendo e pode encerrar a chamada)
    if (this.#interruptingSpeech) {
      this.#interruptingSpeech = false
      const real = stripBargeInHallucinations(t)
      if (real !== t)
        this.#emitTimeline({
          ts: this.#now(),
          kind: 'decision',
          class: 'STT',
          played: false,
          reason: 'barge-in-hallucination',
          text: t.slice(0, EVAL_TAIL_MAX_CHARS)
        })
      t = real
    }
    // a fala com texto entra no `meta.voice` do próximo envio (duração/modelo da transcrição)
    const tr = this.#lastTranscript
    this.#lastTranscript = null
    if (t && tr) {
      this.#speechAcc.audioMs += Math.max(0, tr.audioMs ?? 0)
      if (tr.model) this.#speechAcc.model = tr.model
    }
    // tempo com VOZ da fala (renderer): é ele — não a duração do áudio, que inclui o silêncio do
    // fim de turno — que o preâmbulo compara com a "Fala mínima"
    const sp = opts?.speechMs
    if (t && typeof sp === 'number' && Number.isFinite(sp) && sp >= 0)
      this.#speechAcc.voicedMs = (this.#speechAcc.voicedMs ?? 0) + Math.round(sp)
    if (this.#carry?.awaiting) {
      // transcrição da fala que o usuário continuou: guardada para a próxima (nada é enviado)
      this.#carry = { awaiting: false, text: [this.#carry.text, t].filter(Boolean).join(' ') }
      this.#emitState()
      return this.state()
    }
    if (this.#carry) {
      t = [this.#carry.text, t].filter(Boolean).join(' ')
      this.#carry = null
      if (t)
        this.#emitTimeline({
          ts: this.#now(),
          kind: 'turn-continued',
          text: t.slice(0, EVAL_TAIL_MAX_CHARS),
          reason: 'carried'
        })
    }
    const cancelled = this.#cancelled
    if (cancelled) {
      this.#cancelled = null
      if (!t || isBackchannelText(t)) {
        // ruído/"uhum": o turno parado volta a rodar (o usuário não disse nada novo)
        this.#machine.turnArrived('')
        void this.#resumeCancelled(cancelled)
      } else {
        // fala de verdade: mensagem NOVA depois do que o turno parado deixou (tools inclusive) —
        // sai quando o ajuste do histórico terminar (envios suspensos até lá)
        this.#emitTimeline({
          ts: this.#now(),
          kind: 'turn-continued',
          text: t.slice(0, EVAL_TAIL_MAX_CHARS),
          reason: 'new-message'
        })
        this.#machine.turnArrived(t)
      }
      this.#emitState()
      return this.state()
    }
    if (this.#holdAnswer) {
      if (!t || isBackchannelText(t)) {
        // ruído/sem texto/"uhum": a resposta retida volta a ser falada (não é conteúdo novo) e a
        // espera do turno continua (as frases de espera voltam a contar o silêncio daqui)
        this.#releaseHold()
        this.#machine.turnArrived('')
        this.#resumeDelay()
      } else {
        void this.#continueTurn(t)
      }
      this.#emitState()
      return this.state()
    }
    this.#machine.turnArrived(t)
    if (!t) this.#resumeDelay() // fala sem texto (ruído): a espera do turno continua
    this.#emitState()
    return this.state()
  }

  /** A fila de reprodução do renderer esvaziou. */
  playbackIdle(): VoiceCallState {
    if (!this.#sessionId) return this.state()
    // terminou de tocar (uma frase curta — preâmbulo/ferramenta/"manter viva"/agradecimento — ou a
    // resposta): o silêncio das frases de espera conta deste FIM, nunca da decisão nem da emissão
    // (a latência da síntese e a duração do áudio não comem o silêncio)
    const shortEnded = !!this.#fillerUttId || !!this.#delayPlaying || !!this.#toolUttId
    this.#playbackActive = false
    this.#fillerUttId = null
    this.#delayPlaying = null
    this.#toolUttId = null
    this.#machine.playbackIdle()
    // esperando a resposta: o silêncio começa agora (a frase "manter viva" conta daqui) — salvo com
    // o usuário falando (a fala dele cortou o clipe; a espera retoma no fim da fala)
    if (this.#delay.turnStartedAt != null) {
      const now = this.#now()
      if (!this.#userSpeakingNow()) this.#delay.silentSince = now
      if (shortEnded) this.#delay.lastShortEndAt = now
      this.#scheduleDelay()
    }
    // frase de ferramenta na fila (o preâmbulo/frase de espera que tocava terminou): sai agora
    this.#flushQueuedTool()
    // preâmbulo segurado enquanto algo tocava (a resposta anterior na fila): tenta de novo agora
    void this.#tryFiller()
    if (this.#checkHangup()) return this.state()
    this.#emitState()
    return this.state()
  }

  /**
   * Barge-in: o usuário falou (longo) durante a reprodução de uma frase — cancela a fala do
   * assistente, para o turno do agente e deixa no histórico só o que foi falado (`playedIds` =
   * utterances de sentença que começaram a tocar; ausente = as emitidas contam como ouvidas).
   */
  bargeIn(input?: {
    playedIds?: string[]
    reason?: string
    speechMs?: number
    /** A frase que tocava no barge-in: quanto dela tocou (ms) e a duração quando conhecida. */
    current?: { id: string; playedMs: number; durationMs?: number | null }
  }): VoiceCallState {
    if (!this.#sessionId) return this.state()
    this.#cancelHangup('barge-in')
    const reason = BARGE_IN_REASONS.includes(input?.reason as BargeInReason)
      ? (input!.reason as BargeInReason)
      : null
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'barge-in',
      ...(reason ? { reason } : {}),
      ...(input?.speechMs != null ? { speechMs: finiteMs(input.speechMs) } : {})
    })
    const played = Array.isArray(input?.playedIds)
      ? input!.playedIds.filter((id) => this.#uttKey.has(id))
      : [...this.#uttKey.keys()]
    this.#playbackActive = false
    this.#interruptingSpeech = true // a transcrição desta fala chega no próximo `turn`
    this.#resetFiller(true) // quem falou é o usuário: sem filler no meio da fala dele
    this.#resetToolPhrase(true, 'barge-in')
    this.#resetDelay(true, 'barge-in')
    this.#interruptAnswer(played, this.#partialHeard(input?.current))
    this.#machine.bargeIn()
    this.#emitState()
    return this.state()
  }

  /**
   * Backchannel do usuário durante a reprodução (fala curta — não cancelou nada nem virou turno):
   * só registra na timeline (calibração das regras de barge-in).
   */
  backchannel(input: { ms: number }): void {
    if (!this.#sessionId) return
    this.#emitTimeline({ ts: this.#now(), kind: 'backchannel', speechMs: finiteMs(input?.ms) })
  }

  /**
   * Falha externa do turno (ex.: `gatedSend` recusou a mensagem): mostra o erro na UI e devolve o
   * turno ao repouso (sem isso a máquina ficaria em "Pensando…" para sempre).
   */
  reportError(error: string): VoiceCallState {
    if (!this.#sessionId) return this.state()
    this.#error = error
    this.#machine.sendFailed()
    this.#resetDelay(false, 'send-failed')
    this.#emitState()
    return this.state()
  }

  /** Estado atual (também emitido em cada transição). */
  state(): VoiceCallState {
    return {
      active: !!this.#sessionId,
      chatId: this.#chatId,
      sessionId: this.#sessionId,
      phase: this.#machine.phase,
      muted: this.#muted,
      turnSilenceMs: this.#turnSilenceMs,
      turnTiming: this.#turnTiming,
      pendingText: this.#machine.pendingText,
      error: this.#sessionId ? this.#error : this.#endedReason,
      // aditivo: só presente durante o preparo da GPU (estados sem GPU ficam iguais aos de antes)
      ...(this.#sessionId && this.#preparing ? { preparing: this.#preparing } : {}),
      // aditivo: id e início da chamada ativa (relógio da barra; marcadores no histórico)
      ...(this.#sessionId && this.#meter
        ? { callId: this.#meter.callId, startedAt: this.#meter.startedAt }
        : {})
    }
  }

  /**
   * Fase de preparo da GPU local (subida/aquecimento do servidor antes do microfone abrir):
   * `text` = andamento legível; null = pronta. Sem chamada ativa não faz nada.
   */
  setPreparing(text: string | null): VoiceCallState {
    if (!this.#sessionId) return this.state()
    const next = typeof text === 'string' && text.trim() ? text.trim() : null
    if (next !== this.#preparing) {
      this.#preparing = next
      this.#emitState()
    }
    return this.state()
  }

  /**
   * Overrides de request do turno em andamento (fonte registrada por `setVoiceCallSource`; o
   * runner aplica com `applyVoiceCallConfig`). Null = fora da chamada (turno de texto normal).
   */
  callContextFor(
    chat: Pick<Chat, 'id' | 'config'>,
    session: Pick<Session, 'id' | 'depth'>
  ): ResolvedVoiceCall | null {
    if (!this.#sessionId || session.id !== this.#sessionId) return null
    if (chat.id !== this.#chatId) return null
    const r: ResolvedVoiceCall = { ...this.#resolved(), audioTagsActive: this.#tagsSupported() }
    return this.#meter
      ? {
          ...r,
          callId: this.#meter.callId,
          ...(this.#meter.tts.model ? { ttsModel: this.#meter.tts.model } : {})
        }
      : r
  }

  /** A voz da chamada (settings de fala atuais) interpreta tags de voz? */
  #tagsSupported(): boolean {
    return safeCall(() => ttsSupportsAudioTags(this.#deps.settings(this.#chatId).tts), false)
  }

  /**
   * Texto que vai à SÍNTESE: com uma voz que não interpreta tags, as tags saem (senão seriam lidas
   * em voz alta — vale com ou sem o opt-in: o modelo pode escrevê-las por conta própria); com uma
   * que interpreta, o texto vai intacto. O histórico guarda sempre o texto original.
   */
  #speechText(text: string): string {
    return this.#tagsSupported() ? text : stripAudioTags(text)
  }

  #resolved(): ResolvedVoiceCall {
    return this.#resolvedFor(this.#chatId)
  }

  #resolvedFor(chatId: string | null): ResolvedVoiceCall {
    const cfg = chatId ? this.#deps.chatConfig(chatId) : null
    const persona = chatId ? (this.#deps.personaVoice?.(chatId) ?? null) : null
    return resolveVoiceCallConfig(cfg?.voice ?? null, this.#deps.settings(chatId).defaults, persona)
  }

  /** Pools de frases da chamada: os da persona/chat (1.18.0) ou os deste dispositivo. */
  #pools(): ReturnType<typeof effectivePhrasePools> {
    const chatId = this.#chatId
    const cfg = chatId ? this.#deps.chatConfig(chatId) : null
    const persona = chatId ? (this.#deps.personaVoice?.(chatId) ?? null) : null
    return effectivePhrasePools(cfg?.voice ?? null, this.#deps.settings(chatId).defaults, persona)
  }

  // ---------------- turno continuado / barge-in (histórico só com o ouvido) ----------------

  /** Retém a resposta: frases emitidas-e-descartadas + fila + em voo voltam à memória (texto). */
  #beginHold(droppedIds: string[]): void {
    if (this.#holdAnswer) return
    this.#holdAnswer = true
    // nada foi ouvido: TODAS as frases do turno (descartadas no renderer, na fila, em síntese)
    for (const id of droppedIds) this.#uttKey.delete(id)
    this.#heldTexts = [...this.#keyText.keys()]
      .sort((a, b) => a - b)
      .map((key) => ({ key, text: this.#keyText.get(key) ?? '' }))
      .filter((h) => h.text.trim())
    this.#clearSynth()
    this.#playbackActive = false
  }

  /** Fala sem texto (ruído): a resposta retida volta a ser falada, na ordem. */
  #releaseHold(): void {
    if (!this.#holdAnswer) return
    this.#holdAnswer = false
    const held = this.#heldTexts
    this.#heldTexts = []
    for (const h of held) this.#enqueueSynth(h.text, h.key)
  }

  /**
   * O agente está PENSANDO: em voo, sem esperar o usuário na tela, sem tool rodando e sem nada
   * saído do passo atual (texto ou tool call) — o raciocínio ou a espera do 1º token.
   */
  #thinkingNow(): boolean {
    return (
      this.#machine.responseInFlight &&
      !this.#awaitingUser &&
      !this.#stepOutput &&
      this.#toolsRunningIds.size === 0
    )
  }

  /**
   * O turno continuado pode PARAR o agente já no início da fala: há turno com a mensagem do usuário
   * salva, o agente ainda trabalha (gerando/rodando tools — não esperando o usuário na tela) e o
   * runner sabe ajustar o histórico.
   */
  #canCancelForSpeech(): boolean {
    return (
      !!this.#turn?.userMessageId &&
      !!this.#deps.amendTurn &&
      this.#machine.responseInFlight &&
      !this.#awaitingUser &&
      !this.#cancelled
    )
  }

  /**
   * Turno continuado com o agente trabalhando: para o turno AGORA (tools já executadas e os
   * resultados ficam — a que rodava ganha o resultado cancelado; o texto não ouvido sai) e espera a
   * transcrição dizer se é fala (mensagem nova) ou ruído (retoma). Envios suspensos até o ajuste.
   */
  #cancelForSpeech(why: 'thinking' | 'sustained'): void {
    const sessionId = this.#sessionId
    const turn = this.#turn
    if (!sessionId || !turn?.userMessageId || !this.#deps.amendTurn) return
    this.#speakCancelled = true
    this.#holdAnswer = false
    this.#heldTexts = []
    this.#clearSynth()
    this.#playbackActive = false
    this.#machine.suspend()
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'turn-continued',
      text: turn.text.slice(0, EVAL_TAIL_MAX_CHARS),
      reason: why === 'thinking' ? 'stopped-thinking' : 'stopped'
    })
    const amended = this.#deps
      .amendTurn(sessionId, {
        userMessageId: turn.userMessageId,
        dropUser: false,
        spoken: () => this.#spokenMap(new Set())
      })
      .then(() =>
        this.#emitTimeline({ ts: this.#now(), kind: 'turn-amended', reason: 'user-speaking' })
      )
      .catch((e: unknown) => {
        this.#error = e instanceof Error ? e.message : String(e)
      })
      .finally(() => {
        if (this.#sessionId === sessionId) {
          this.#machine.resume()
          this.#emitState()
        }
      })
    this.#cancelled = {
      sessionId,
      turn,
      amended,
      fillerUsed: this.#filler.usedThisTurn,
      toolDecided: this.#toolDecided
    }
  }

  /**
   * A fala que parou o turno era ruído/"uhum": o MESMO turno volta a rodar do histórico ajustado
   * (`resumeTurn`) e a resposta volta a ser falada — preâmbulo e frase de ferramenta que já saíram
   * nele não se repetem. Outra fala já na fila (vai sair como mensagem nova) ou o runner recusando
   * → fica parado.
   */
  async #resumeCancelled(c: CancelledTurn): Promise<void> {
    await c.amended
    if (this.#sessionId !== c.sessionId || !this.#deps.resumeTurn) return
    if (this.#machine.pendingText || this.#machine.responseInFlight) return
    this.#resetResponse()
    this.#turn = { ...c.turn, toolsRan: false }
    this.#machine.responseBegan()
    this.#armFiller(c.turn.text, c.turn.voicedMs ?? null)
    if (c.fillerUsed) {
      this.#clearFillerTimer()
      this.#filler.usedThisTurn = true
    }
    if (c.toolDecided) this.#toolDecided = true
    let ok = false
    try {
      ok = !!(await this.#deps.resumeTurn(c.sessionId))
    } catch (e) {
      this.#error = e instanceof Error ? e.message : String(e)
    }
    if (this.#sessionId !== c.sessionId) return
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'turn-continued',
      text: c.turn.text.slice(0, EVAL_TAIL_MAX_CHARS),
      reason: ok ? 'resumed' : 'resume-failed'
    })
    if (!ok) {
      // nada voltou a rodar: a chamada volta a ouvir (sem esperar uma resposta que não vem)
      this.#resetFiller(true)
      this.#resetDelay(false, 'resume-failed')
      this.#machine.responseDone()
    }
    this.#emitState()
  }

  /**
   * Turno continuado com a resposta retida (pronta e não ouvida, ou esperando o usuário na tela) e
   * fala de verdade: para o turno (se ainda esperava), tira do histórico a resposta não ouvida
   * (tools e resultados ficam) e a fala vira a mensagem NOVA — nunca unida à anterior.
   */
  async #continueTurn(text: string): Promise<void> {
    const sessionId = this.#sessionId
    const prev = this.#turn
    this.#holdAnswer = false
    this.#heldTexts = []
    this.#speakCancelled = true
    this.#clearSynth()
    this.#resetFiller(true)
    this.#resetToolPhrase(true, 'user-speaking')
    this.#machine.suspend()
    this.#machine.turnArrived(text) // vira o pendente (suspenso: nada sai antes do ajuste)
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'turn-continued',
      text: text.slice(0, EVAL_TAIL_MAX_CHARS),
      reason: 'new-message'
    })
    try {
      if (sessionId && prev?.userMessageId && this.#deps.amendTurn) {
        await this.#deps.amendTurn(sessionId, {
          userMessageId: prev.userMessageId,
          dropUser: false,
          spoken: () => this.#spokenMap(new Set())
        })
        this.#emitTimeline({ ts: this.#now(), kind: 'turn-amended', reason: 'continued' })
      }
    } catch (e) {
      this.#error = e instanceof Error ? e.message : String(e)
    } finally {
      if (this.#sessionId === sessionId) {
        this.#machine.resume()
        this.#emitState()
      }
    }
  }

  /**
   * Interrompe a resposta no meio (barge-in): para a fala e o turno do agente e trunca o histórico
   * ao que foi falado (`played` = utterances de sentença ouvidas).
   */
  /**
   * A frase interrompida no meio: o prefixo OUVIDO dela em palavras (`heardPrefix` — exato com o
   * alinhamento do motor, senão estimado pela duração), para o histórico ficar só com o que o usuário
   * ouviu. null = nada tocando (ou utterance desconhecida).
   */
  #partialHeard(
    cur: { id: string; playedMs: number; durationMs?: number | null } | undefined
  ): { id: string; text: string } | null {
    if (!cur || typeof cur.id !== 'string') return null
    const key = this.#uttKey.get(cur.id)
    const original = key != null ? this.#keyText.get(key) : undefined
    const sp = this.#uttSpeech.get(cur.id)
    if (original == null || !sp) return null
    const { text, mode } = heardPrefix(original, sp.speech, finiteMs(cur.playedMs), {
      durationMs: typeof cur.durationMs === 'number' ? cur.durationMs : null,
      unitStartsMs: safeCall(() => sp.unitStartsMs?.() ?? null, null)
    })
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'heard',
      id: cur.id,
      latencyMs: finiteMs(cur.playedMs),
      text: text.slice(-EVAL_TAIL_MAX_CHARS),
      reason: `heard-${mode}`
    })
    return { id: cur.id, text }
  }

  #interruptAnswer(played: string[], partial: { id: string; text: string } | null = null): void {
    this.#speakCancelled = true
    this.#holdAnswer = false
    this.#heldTexts = []
    this.#clearSynth()
    const sessionId = this.#sessionId
    const turn = this.#turn
    if (!sessionId || !turn?.userMessageId || !this.#deps.amendTurn) return
    const heard = new Set(played)
    const spoken = (): Record<string, string[]> => this.#spokenMap(heard, partial)
    this.#machine.suspend()
    void this.#deps
      .amendTurn(sessionId, { userMessageId: turn.userMessageId, dropUser: false, spoken })
      .then(() => this.#emitTimeline({ ts: this.#now(), kind: 'turn-amended', reason: 'barge-in' }))
      .catch((e: unknown) => {
        this.#error = e instanceof Error ? e.message : String(e)
      })
      .finally(() => {
        if (this.#sessionId === sessionId) {
          this.#machine.resume()
          this.#emitState()
        }
      })
  }

  /**
   * Sentenças ouvidas por mensagem do assistente (só as utterances em `played`); a interrompida no
   * meio (`partial`) entra só com o prefixo ouvido em palavras (nada ouvido dela → fica de fora).
   */
  #spokenMap(
    played: Set<string>,
    partial: { id: string; text: string } | null = null
  ): Record<string, string[]> {
    const heardKeys = new Set<number>()
    for (const [id, key] of this.#uttKey) if (played.has(id)) heardKeys.add(key)
    const partialKey = partial ? this.#uttKey.get(partial.id) : undefined
    const out: Record<string, string[]> = {}
    for (const [msgId, keys] of this.#msgKeys) {
      out[msgId] = keys
        .filter((k) => heardKeys.has(k) && (k !== partialKey || !!partial?.text.trim()))
        .map((k) => (k === partialKey ? partial!.text : (this.#keyText.get(k) ?? '')))
    }
    return out
  }

  // ---------------- eventos do runner (streaming/histórico) ----------------

  #onAgentEvent(e: AgentEvent): void {
    // marcador de fim adiado: grava quando a sessão da chamada encerrada fica ociosa
    const pend = this.#pendingEnd
    if (
      pend &&
      e.type === 'session-updated' &&
      e.session.id === pend.sessionId &&
      !isBusyStatus(e.session.status)
    )
      this.#flushPendingEnd()
    const sessionId = this.#sessionId
    if (!sessionId) return
    if (e.type === 'draft') {
      if (e.sessionId === sessionId && e.draft) {
        if (e.draft.content.trim() || e.draft.toolCalls?.length) this.#stepOutput = true
        this.#feedContent(e.draft.content)
        this.#ttsFeedPartial() // [tts-feed] a sentença incompleta segue para o TTS
        // a frase de ferramenta assim que o NOME da 1ª tool aparece no stream — antes ela esperava a
        // tool começar a rodar, ou seja, a resposta inteira (os argumentos de um `write_file` grande
        // levavam minutos)
        if (!this.#toolDecided)
          for (const tc of e.draft.toolCalls ?? []) {
            if (!tc?.id || !tc.name) continue
            // nome ainda chegando (a Chat Completions o manda em pedaços): decide quando os
            // argumentos começaram ou o nome já tem categoria própria (nome parcial = genérica)
            if (!tc.arguments && toolPhraseCategory(tc.name) === 'generic') continue
            this.#toolNames.set(tc.id, tc.name)
            this.#onFirstTool(tc.id)
            if (this.#toolDecided) break
          }
      }
      return
    }
    if (e.type === 'message-added') {
      const m: StoredMessage = e.message
      if (m.sessionId !== sessionId) return
      if (m.message.role === 'user') {
        // mensagem do APP no meio do turno do agente (resultados das tools no modo texto, resumo da
        // compactação automática no limite de passo, retorno de subagente drenado da fila): o turno
        // é o MESMO — nada é zerado (antes cortava a frase de ferramenta tocando, rearmava o
        // preâmbulo e trocava a mensagem do turno, que o barge-in ajusta, pela do app)
        if (m.meta?.synthetic && this.#machine.responseInFlight) return
        // novo turno (falado, digitado ou drenado da fila): a próxima resposta volta a ser falada
        const text =
          typeof m.message.content === 'string'
            ? m.message.content
            : m.message.content
                .map((p) => (p.type === 'text' ? p.text : ''))
                .join(' ')
                .trim()
        this.#resetResponse()
        // fala da chamada sendo enviada agora (dentro do `sendTurn`): o tempo com voz dela; digitada
        // ou drenada da fila → desconhecido (a "Fala mínima" não se aplica)
        const voicedMs = this.#sendingVoicedMs
        this.#turn = { text, userMessageId: m.id, toolsRan: false, voicedMs }
        this.#machine.responseBegan()
        this.#armFiller(text, voicedMs) // turno disparado também por mensagem digitada durante a chamada
        return
      }
      if (m.message.role === 'assistant' && !isDisplayOnly(m.meta)) {
        this.#stepOutput = true
        for (const tc of m.message.tool_calls ?? []) {
          if (tc.function.name === 'end_call') this.#endCallIds.add(tc.id)
          this.#toolNames.set(tc.id, tc.function.name)
        }
        // marcador da interrupção (§4.3.8): o texto dele é o aviso ao modelo — nunca é falado
        const spoken =
          typeof m.message.content === 'string' && !isEmptyInterrupted(m) ? m.message.content : ''
        this.#flushMessage(spoken, m.id)
      } else if (
        m.message.role === 'tool' &&
        this.#endCallIds.has(m.message.tool_call_id) &&
        m.meta?.toolStatus === 'ok'
      ) {
        // o agente encerrou a chamada: cai quando a despedida terminar de tocar
        this.#endCallIds.delete(m.message.tool_call_id)
        this.#armHangup(m.message.tool_call_id)
      } else if (m.message.role === 'assistant' && m.meta?.kind === 'error') {
        // o turno do agente falhou de vez (erro persistido — o card de nova tentativa, quando há,
        // já foi dispensado): a chamada não fica "ativa" sem resposta
        const why =
          typeof m.meta.error === 'string' ? m.meta.error : String(m.message.content ?? '')
        this.#endWithError({
          fatal: true,
          reason: `o modelo falhou: ${why.slice(0, 160)}`,
          detail: why
        })
      }
      return
    }
    if (e.type === 'session-updated' && e.session.id === sessionId) {
      // aprovação na tela / `ask_user`: a espera é do USUÁRIO — "só mais um instante" não cabe
      const awaiting =
        e.session.status === 'awaiting_approval' || e.session.status === 'awaiting_input'
      if (awaiting !== this.#awaitingUser) {
        this.#awaitingUser = awaiting
        if (!awaiting && this.#delay.turnStartedAt != null && !this.#playbackActive) {
          this.#delay.silentSince = this.#now() // voltou a rodar: o silêncio conta daqui
          this.#scheduleDelay()
        }
      }
      if (!isBusyStatus(e.session.status)) {
        this.#machine.responseDone()
        // a resposta acabou de gerar: nada mais a esperar (a frase tocando termina; sínteses em voo
        // caem) — SALVO uma frase ainda sintetizando (resposta que veio de uma vez depois de muito
        // raciocínio): o agradecimento pronto ainda entra antes dela
        const pending = this.#synthRunning || this.#synthQueue.length > 0
        if (!pending) this.#resetDelay(false, 'response-done')
        // [tts-feed] a resposta acabou: o contexto do TTS em streaming fecha (a última frase termina)
        this.#ttsFeedCall((f) => f.end?.())
        if (this.#checkHangup()) return
      }
      this.#emitState()
      return
    }
    if (e.type === 'tool-running' && e.sessionId === sessionId) {
      // frases de espera: tool rodando escolhe o pool "ferramenta" da "manter viva" (a regra do
      // silêncio é a mesma com tool rodando ou com o modelo pensando de novo depois dela)
      if (e.running) this.#toolsRunningIds.add(e.toolCallId)
      else {
        this.#toolsRunningIds.delete(e.toolCallId)
        // as tools do passo acabaram: o próximo passo começa pensando
        if (!this.#toolsRunningIds.size) this.#stepOutput = false
      }
      if (this.#delay.turnStartedAt != null) {
        this.#delay.toolsRunning = this.#toolsRunningIds.size > 0
        this.#scheduleDelay()
      }
    }
    if (e.type === 'tool-running' && e.sessionId === sessionId && e.running) {
      // a 1ª tool do turno ganha uma frase curta ("Vou pesquisar isso.") — no lugar do preâmbulo
      // quando ele ainda não tocou (a regra de frase única do turno decide antes do preâmbulo)
      this.#onFirstTool(e.toolCallId)
      if (this.#turn) this.#turn.toolsRan = true
      // tool em execução: NÃO antecipa o preâmbulo (a frase de ferramenta cobre a tool); se ele
      // ainda sair (resposta lenta, frase de ferramenta pulada), é uma frase de "comando"
      this.#filler.toolsRunning = true
      if (this.#filler.turnStartedAt != null && this.#fillerContext === 'generic')
        this.#fillerContext = 'command'
    }
  }

  /**
   * Conteúdo acumulado do passo atual (draft). Crescimento = novo texto; rewind (retry de rede) é
   * ignorado (monotônico — nunca fala a mesma coisa duas vezes); conteúdo desconexo = passo novo.
   */
  #feedContent(content: string): void {
    if (content.length >= this.#lastContent.length && content.startsWith(this.#lastContent)) {
      const delta = content.slice(this.#lastContent.length)
      this.#lastContent = content
      if (delta) this.#pushFeed(delta, false)
      return
    }
    if (this.#lastContent.startsWith(content)) return // rewind: mantém a monotonicidade
    // passo novo (ex.: depois de tools): o conteúdo vem do zero
    this.#lastContent = content
    this.#pushFeed(content, false)
  }

  /** Flush autoritativo do passo (message-added): o que faltou do conteúdo + o rabo sem pontuação. */
  #flushMessage(content: string, messageId: string): void {
    if (content.length > this.#lastContent.length && content.startsWith(this.#lastContent)) {
      this.#pushFeed(content.slice(this.#lastContent.length), true)
    } else {
      this.#pushFeed('', true)
    }
    this.#lastContent = ''
    this.#feed = ''
    // as sentenças do passo pertencem a esta mensagem (histórico truncado ao falado)
    this.#msgKeys.set(messageId, [...(this.#msgKeys.get(messageId) ?? []), ...this.#stepKeys])
    this.#stepKeys = []
  }

  #pushFeed(delta: string, final: boolean): void {
    this.#feed += delta
    for (;;) {
      const { sentences, rest } = splitSentences(this.#feed, {
        final,
        // 1º pedaço da resposta: a vírgula também corta (o TTS por sentença começa antes) — NÃO
        // com o TTS de texto em streaming ([tts-feed], ElevenLabs por WebSocket): lá o texto já
        // gera antes do corte e a vírgula partia a 1ª frase em duas (prosódia quebrada no meio)
        ...(this.#sentencesThisTurn === 0 && !this.#hasTtsFeed()
          ? { commaCutMin: FIRST_CHUNK_COMMA_MIN }
          : {})
      })
      for (const s of sentences) this.#queueSentence(s)
      this.#feed = rest
      if (!this.#feed.trim()) {
        this.#feed = ''
        return
      }
      if (!sentences.length) {
        // fim da resposta sem pontuação: o resto inteiro vira uma utterance (só no flush final;
        // em streaming o rabo SEM fronteira fica no feed para o próximo delta — senão o texto
        // parcial se perdia quando um delta terminava exatamente numa marca)
        if (final) {
          this.#queueSentence(this.#feed.trim())
          this.#feed = ''
        }
        return
      }
      if (!final) return // em streaming o resto espera o próximo delta
    }
  }

  // ---------------- síntese por sentença (ordem garantida, sem sobreposição) ----------------

  #queueSentence(text: string): void {
    if (!text.trim()) return
    // uma tag sozinha ("[laughs]" no fim da resposta) nunca vira utterance própria
    if (isOnlyAudioTags(text)) return
    const key = ++this.#keySeq
    this.#keyText.set(key, text)
    this.#stepKeys.push(key)
    this.#sentencesThisTurn++
    // a 1ª frase da resposta chegou com a frase de ferramenta ainda na fila (não tocou): ela cai —
    // viria depois do que ela anunciava
    this.#dropQueuedTool('answer-first')
    if (this.#speakCancelled) return
    if (this.#holdAnswer) {
      this.#heldTexts.push({ key, text })
      return
    }
    this.#enqueueSynth(text, key)
  }

  #enqueueSynth(text: string, key: number): void {
    const speech = this.#speechText(text)
    this.#ttsFeedCall((f) => f.cut(speech)) // [tts-feed] corte → flush já (antes do synth na fila)
    this.#machine.synthEnqueued()
    this.#synthQueue.push({ text, gen: this.#synthGen, key, attempt: 0 })
    void this.#pumpSynth()
  }

  #clearSynth(): void {
    this.#ttsFeedCall((f) => f.reset()) // [tts-feed] barge-in/parar/retenção: descarta o preparado
    this.#synthGen++
    this.#synthQueue = []
    this.#synthAbort?.abort()
    this.#synthAbort = null
    this.#machine.synthCleared() // sentenças descartadas nunca viram utterance
  }

  async #pumpSynth(): Promise<void> {
    if (this.#synthRunning) return
    this.#synthRunning = true
    const runGen = this.#synthGen
    try {
      while (this.#synthQueue.length && runGen === this.#synthGen) {
        const item = this.#synthQueue.shift()!
        const abort = new AbortController()
        this.#synthAbort = abort
        // o que vai à síntese (sem as tags quando a voz não as interpreta)
        const speech = this.#speechText(item.text)
        if (!speech.trim()) {
          this.#machine.synthSkipped() // só tags (voz sem suporte): nada para falar
          continue
        }
        // caracteres enviados à síntese (cada tentativa é cobrada pelo provedor)
        if (this.#meter) this.#meter.tts.chars += speech.length
        let audio: Uint8Array
        let mime: string
        let unitStartsMs: (() => number[] | null) | undefined
        try {
          const r = await this.#deps.synth(speech, abort.signal)
          audio = r.audio
          mime = r.mime
          unitStartsMs = r.unitStartsMs
        } catch (e) {
          if (abort.signal.aborted) continue // descartada (barge-in/stop): segue a fila
          // falha de TTS numa sentença: nunca calada — transitória (rede, 5xx, 429 sem cota) tenta
          // de novo UMA vez; fatal (chave, créditos, voz/modelo inválido) ou a 2ª falha encerram a
          // chamada com o motivo (o histórico fica só com o que foi emitido para tocar)
          const f = this.#classify(e, 'tts')
          if (!f) continue
          if (!f.fatal && item.attempt === 0 && item.gen === this.#synthGen) {
            this.#emitTimeline({
              ts: this.#now(),
              kind: 'playback-error',
              class: 'tts-retry',
              reason: f.detail
            })
            this.#synthQueue.unshift({ ...item, attempt: 1 })
            continue
          }
          this.#machine.synthSkipped()
          this.#endWithError(f)
          return
        }
        if (this.#synthAbort === abort) this.#synthAbort = null
        if (item.gen !== this.#synthGen) continue // descartada enquanto sintetizava
        this.#transientStrike = false // sentença sintetizada: a falta transitória anterior caduca
        // frase da resposta pronta: a "manter viva" em síntese cai; depois de uma espera com
        // "manter viva", o agradecimento pronto (e só pronto) entra ANTES dela — a frase espera na
        // fila do renderer, sem corte
        this.#onAnswerAudio()
        this.#uttSeq++
        // 1ª frase pronta: o preâmbulo não sai mais (se já está tocando, a frase ESPERA ele terminar
        // na fila do renderer — nunca corta no meio da palavra)
        this.#filler.spokenThisTurn = true
        if (this.#fillerTimer != null) {
          this.#clearFillerTimer()
          // a resposta ficou pronta antes da espera do preâmbulo: dispensado
          this.#emitTimeline({
            ts: this.#now(),
            kind: 'decision',
            class: 'FILLER',
            played: false,
            reason: 'fast-answer'
          })
        }
        this.#playbackActive = true
        this.#machine.utteranceEmitted()
        const id = `u${this.#uttSeq}`
        this.#uttKey.set(id, item.key)
        this.#uttSpeech.set(id, { speech, ...(unitStartsMs ? { unitStartsMs } : {}) })
        this.#deps.emitUtterance({ id, audio, mime, kind: 'sentence', text: item.text })
        this.#emitTimeline({
          ts: this.#now(),
          kind: 'sentence-emitted',
          id,
          text: item.text.slice(0, EVAL_TAIL_MAX_CHARS)
        })
      }
    } finally {
      this.#synthRunning = false
      // itens chegaram enquanto a fila foi descartada (ou pump cancelado): retoma
      if (this.#synthQueue.length) void this.#pumpSynth()
      else this.#checkHangup()
    }
  }

  // ---------------- [tts-feed] ganchos do TTS de entrada em streaming ----------------

  /** Chama o feed (se houver) sem nunca derrubar a chamada. */
  #ttsFeedCall(fn: (feed: TtsTextFeed) => void): void {
    try {
      const feed = this.#deps.ttsFeed?.() ?? null
      if (feed) fn(feed)
    } catch (e) {
      console.warn('[clearchat] voz: tts-feed falhou:', e instanceof Error ? e.message : e)
    }
  }

  /** Há TTS de texto em streaming nesta chamada? */
  #hasTtsFeed(): boolean {
    try {
      return !!this.#deps.ttsFeed?.()
    } catch {
      return false
    }
  }

  /** Sentença ainda incompleta → TTS (só com a resposta sendo falada). */
  #ttsFeedPartial(): void {
    if (this.#speakCancelled || this.#holdAnswer || !this.#feed.trim()) return
    const rest = this.#speechText(this.#feed)
    this.#ttsFeedCall((f) => f.partial(rest))
  }

  // ---------------- [/tts-feed] ----------------

  #resetResponse(): void {
    this.#ttsFeedCall((f) => f.begin()) // [tts-feed] turno novo: pré-abre a conexão
    this.#awaitingUser = false
    this.#lastContent = ''
    this.#feed = ''
    this.#speakCancelled = false
    this.#holdAnswer = false
    this.#heldTexts = []
    this.#error = null
    this.#keyText = new Map()
    this.#stepOutput = false
    this.#stepKeys = []
    this.#msgKeys = new Map()
    this.#uttKey = new Map()
    this.#uttSpeech = new Map()
    this.#sentencesThisTurn = 0
    this.#resetFiller(true) // turno novo: o filler do turno anterior (se tocando) é cancelado
    this.#resetToolPhrase(true, 'new-turn')
    this.#toolNames = new Map()
    this.#resetDelay(true, 'new-turn')
  }

  // ---------------- preâmbulo pós-turno (regra v2 — SPEC → "Fillers") ----------------

  /** Espera do preâmbulo (deps → global → padrão; 0 = já). */
  #fillerDelay(): number {
    const d = this.#deps.fillerDelayMs ?? this.#deps.settings().defaults.fillers?.delayMs
    return typeof d === 'number' && Number.isFinite(d) && d >= 0 ? d : DEFAULT_FILLER_DELAY_MS
  }

  /**
   * Arma o preâmbulo do turno: só quando a resposta DEMORA — depois de `delayMs` (padrão 2500 ms)
   * sem a 1ª frase da resposta pronta nem outra frase curta no lugar (a frase de ferramenta
   * substitui; uma frase de demora também) — toca UM clipe `FILLER` escolhido pelo contexto da fala
   * (pergunta/comando/correção/pedido longo), sem repetir os últimos usados. Fala curta demais
   * ("oi", "valeu") ou com menos VOZ que `FILLER_MIN_SPEECH_MS` (`voicedMs` — tempo com voz, sem o
   * silêncio do fim de turno) não ganha preâmbulo.
   */
  #armFiller(text: string, voicedMs: number | null = null): void {
    this.#resetFiller(true)
    // turno novo: a frase de ferramenta volta a valer (1 por turno)
    this.#resetToolPhrase(true, 'new-turn')
    this.#toolDecided = false
    this.#armDelayPhrases() // frases de demora valem em todo turno respondido (fala curta inclusive)
    const resolved = this.#resolved()
    this.#fillerContext = classifyFillerContext(text)
    // curta = poucas palavras (e não pergunta) OU menos VOZ que `FILLER_MIN_SPEECH_MS` — medida
    // só no tempo com voz, nunca no silêncio do fim de turno
    const fewWords = fillerTooShort(text)
    const belowMin = fillerBelowMinSpeech(voicedMs)
    const short = fewWords || belowMin
    this.#filler = {
      turnStartedAt: this.#now(),
      toolsRunning: false,
      spokenThisTurn: false,
      usedThisTurn: short,
      responseInFlight: true,
      enabled: resolved.fillers.enabled
    }
    if (short || !resolved.fillers.enabled) {
      // o painel explica por que não houve preâmbulo neste turno
      this.#emitTimeline({
        ts: this.#now(),
        kind: 'decision',
        class: 'FILLER',
        played: false,
        reason: !resolved.fillers.enabled
          ? 'disabled'
          : belowMin && !fewWords
            ? 'below-min-speech'
            : 'short-speech',
        ...(voicedMs != null ? { speechMs: voicedMs } : {})
      })
      return
    }
    const delay = this.#fillerDelay()
    this.#fillerTimer = this.#setDelayTimer(() => this.#onFillerTimer(), delay)
  }

  /** Cancela o timer do preâmbulo (timers injetáveis — os mesmos das frases de demora). */
  #clearFillerTimer(): void {
    const t = this.#fillerTimer
    this.#fillerTimer = null
    if (t == null) return
    if (this.#deps.timers) this.#deps.timers.clear(t)
    else clearTimeout(t as ReturnType<typeof setTimeout>)
  }

  /**
   * Timer do filler disparou: timers podem sair ~1 ms adiantados (Node) — o atraso ainda não
   * cumprido é reagendado; cumprido, tenta disparar.
   */
  #onFillerTimer(): void {
    this.#fillerTimer = null
    const delay = this.#fillerDelay()
    const started = this.#filler.turnStartedAt
    if (started != null) {
      const remaining = started + delay - this.#now()
      if (remaining > 0) {
        this.#fillerTimer = this.#setDelayTimer(() => this.#onFillerTimer(), remaining)
        return
      }
    }
    void this.#tryFiller()
  }

  /** Tenta disparar o preâmbulo deste turno (idempotente — `usedThisTurn` segura 1 por turno). */
  async #tryFiller(): Promise<void> {
    if (!this.#sessionId) return
    if (!fillerShouldFire(this.#filler, this.#now(), this.#fillerDelay())) return
    // assistente audível (fila de turnos: resposta anterior ainda falando) — não interrompe
    if (this.#playbackActive) return
    this.#filler.usedThisTurn = true
    const decidedAt = this.#now()
    const ctx = this.#fillerContext
    const base = this.#filler.toolsRunning ? 'tools' : 'delay'
    const gen = this.#fillerGen
    const pool = resolveFillerPool(this.#pools().fillerPool)
    // a frase do contexto fora das recentes; clipe ausente tenta outras (até 3)
    let clip: { audio: Uint8Array; mime: string } | null = null
    let idx: number | null = null
    const tried: number[] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      const cand = pickFillerPhrase(pool, ctx, [...this.#fillerRecent, ...tried], () => this.#rng())
      if (cand == null || tried.includes(cand)) break
      tried.push(cand)
      idx = cand
      clip = await this.#deps.clip('FILLER', cand + 1)
      if (clip || gen !== this.#fillerGen) break
    }
    if (gen !== this.#fillerGen || !this.#sessionId) return // reset/stop durante a carga
    const n = idx != null ? idx + 1 : 0
    // 1ª frase chegou (ou a resposta caiu) durante a carga do clipe: não toca mais
    const blocked = this.#filler.spokenThisTurn || !this.#filler.responseInFlight
    const played = !!clip && !blocked
    const reason = played ? `${base}/${ctx}` : !clip ? `${base}/no-clip` : `${base}/spoken`
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'decision',
      class: 'FILLER',
      variant: n,
      played,
      latencyMs: Math.max(0, this.#now() - decidedAt),
      reason
    })
    this.#deps.logEval({
      ts: this.#now(),
      kind: 'filler',
      variant: Math.max(1, n),
      played,
      latencyMs: Math.max(0, this.#now() - decidedAt),
      reason
    })
    if (!played || !clip || idx == null) return
    this.#fillerRecent = [...this.#fillerRecent, idx].slice(-FILLER_RECENT_WINDOW)
    this.#uttSeq++
    const id = `u${this.#uttSeq}`
    this.#fillerUttId = id
    this.#playbackActive = true
    this.#delay.silentSince = null // algo tocando: o silêncio das frases de espera volta no idle
    this.#deps.emitUtterance({ id, audio: clip.audio, mime: clip.mime, kind: 'filler' })
    this.#emitTimeline({ ts: this.#now(), kind: 'clip-emitted', class: 'FILLER', id, variant: n })
  }

  /** Zera o filler do turno (timer/carga em voo); `cancelPlaying` cancela o clipe tocando. */
  #resetFiller(cancelPlaying: boolean): void {
    this.#clearFillerTimer()
    this.#fillerGen++
    this.#filler = { ...EMPTY_FILLER_STATE }
    const id = this.#fillerUttId
    this.#fillerUttId = null
    if (cancelPlaying && id) {
      this.#deps.emitUtteranceCancel(id)
      this.#emitTimeline({ ts: this.#now(), kind: 'clip-cancelled', class: 'FILLER', id })
    }
  }

  // ---------------- frase de ferramenta (SPEC → "Frases de ferramenta") ----------------

  /**
   * A 1ª tool que começa no turno: decide a frase de ferramenta (no máx. 1 por turno — a decisão
   * vale mesmo quando ela é pulada). Pula (`toolPhraseSkipReason`): desligada, tool sem frase, o
   * assistente já falou/cortou uma frase da resposta (ele mesmo anunciou), desligamento armado, o
   * usuário falando. Outro áudio tocando (preâmbulo, "manter viva") NÃO pula: a frase entra na fila
   * e toca logo depois dele. Preâmbulo que ainda não tocou é SUBSTITUÍDO (nenhum preâmbulo neste
   * turno).
   */
  #onFirstTool(toolCallId: string): void {
    if (this.#toolDecided || !this.#turn || !this.#sessionId) return
    const category = toolPhraseCategory(this.#toolNames.get(toolCallId) ?? '')
    // tool sem frase (`end_call`, `ask_user`): não conta como "a 1ª tool" — a próxima ainda vale
    if (!category) return
    this.#toolDecided = true
    const phase = this.#machine.phase
    const now = this.#now()
    const skip = toolPhraseSkipReason({
      enabled: this.#resolved().toolPhrases,
      category,
      answerStarted: this.#keyText.size > 0 || this.#delay.answerSpoken,
      hangup: !!this.#hangup,
      userSpeaking: phase === 'listening' || phase === 'transcribing'
    })
    if (skip) {
      this.#toolSkip(category, skip)
      return
    }
    // o preâmbulo ainda não tocou: a frase de ferramenta fica no lugar dele (timer/carga descartados)
    const preamblePending =
      this.#filler.turnStartedAt != null && this.#filler.enabled && !this.#filler.usedThisTurn
    this.#clearFillerTimer()
    this.#fillerGen++
    this.#filler.usedThisTurn = true
    if (preamblePending)
      this.#emitTimeline({
        ts: now,
        kind: 'decision',
        class: 'FILLER',
        played: false,
        reason: 'tool-phrase'
      })
    void this.#playToolPhrase(category, now)
  }

  /**
   * Prepara a frase da categoria (sem repetir as últimas): o clipe pré-gerado `TOOL_<n>` (latência
   * zero); sem clipe, síntese AO VIVO (como as frases de demora — caracteres no custo). Pronta: toca
   * JÁ, ou — com o preâmbulo/uma frase de espera/outro áudio tocando — entra na FILA e toca logo
   * depois dele (`playback-idle`). Cai (pronta ou na fila) se a resposta começou, o usuário falou ou
   * o desligamento armou. A tool já de volta NÃO descarta: o modelo ainda processa o resultado.
   */
  async #playToolPhrase(
    category: NonNullable<ReturnType<typeof toolPhraseCategory>>,
    decidedAt: number
  ): Promise<void> {
    const gen = this.#toolGen
    const pool = resolveToolPhrasePool(this.#pools().toolPool)
    const idx = pickToolPhrase(pool, category, this.#toolRecent, () => this.#rng())
    if (idx == null) return this.#toolSkip(category, 'no-phrase')
    const text = pool[idx].text
    this.#toolRecent = [...this.#toolRecent, idx].slice(-TOOL_PHRASE_RECENT_WINDOW)
    let r = await safeCall(() => this.#deps.clip('TOOL', idx + 1), Promise.resolve(null)).catch(
      () => null
    )
    if (gen !== this.#toolGen || !this.#sessionId) return
    let live = false
    if (!r) {
      const abort = new AbortController()
      this.#toolAbort = abort
      if (this.#meter) this.#meter.tts.chars += text.length
      try {
        r = await this.#phraseSynth(text, abort.signal)
        live = true
      } catch (e) {
        if (abort.signal.aborted || gen !== this.#toolGen) return
        this.#toolSkip(category, `tts-error: ${e instanceof Error ? e.message : String(e)}`, text)
        return
      } finally {
        if (this.#toolAbort === abort) this.#toolAbort = null
      }
      if (gen !== this.#toolGen || !this.#sessionId) return
    }
    const q: QueuedToolPhrase = {
      category,
      variant: idx + 1,
      text,
      audio: r.audio,
      mime: r.mime,
      live,
      decidedAt,
      wait: null
    }
    // a tool já de volta não conta (clipe OU síntese ao vivo): a frase pronta — paga, no caso da
    // síntese — ainda cabe enquanto o modelo processa o resultado
    const why = this.#toolDropReason()
    if (why) return this.#toolSkip(category, live ? `live/${why}` : why, text)
    // outro áudio tocando: na fila, logo depois dele (antes: pulada — `clip-playing`/3 s depois do
    // preâmbulo; o usuário quer a frase no instante da tool — "é a primeira coisa que acontece")
    const wait = toolPhraseWaitFor({
      fillerPlaying: !!this.#fillerUttId,
      delayPlaying: !!this.#delayPlaying,
      playbackActive: this.#playbackActive
    })
    if (wait) {
      this.#toolQueued = { ...q, wait }
      this.#emitTimeline({
        ts: this.#now(),
        kind: 'clip-queued',
        class: 'TOOL',
        variant: q.variant,
        reason: `after-${wait}`,
        text: text.slice(0, EVAL_TAIL_MAX_CHARS)
      })
      return
    }
    this.#emitToolPhrase(q)
  }

  /** Por que a frase de ferramenta pronta (ou na fila) não toca mais (null = toca). */
  #toolDropReason(): 'answer-first' | 'hangup' | 'user-speaking' | null {
    const phase = this.#machine.phase
    return this.#keyText.size > 0 || this.#delay.answerSpoken
      ? 'answer-first'
      : this.#hangup
        ? 'hangup'
        : phase === 'listening' || phase === 'transcribing'
          ? 'user-speaking'
          : null
  }

  /** Emite a frase de ferramenta pronta (decisão "tocou" na timeline; na fila → `.../after-<o quê>`). */
  #emitToolPhrase(q: QueuedToolPhrase): void {
    this.#uttSeq++
    const id = `u${this.#uttSeq}`
    this.#toolUttId = id
    this.#playbackActive = true
    this.#delay.silentSince = null // algo tocando: o silêncio das frases de demora volta no idle
    this.#deps.emitUtterance({ id, audio: q.audio, mime: q.mime, kind: 'tool' })
    this.#scheduleDelay()
    const now = this.#now()
    this.#emitTimeline({
      ts: now,
      kind: 'decision',
      class: 'TOOL',
      id,
      variant: q.variant,
      played: true,
      latencyMs: Math.max(0, now - q.decidedAt),
      text: q.text.slice(0, EVAL_TAIL_MAX_CHARS),
      reason: this.#toolReason(q, null)
    })
    this.#emitTimeline({ ts: now, kind: 'clip-emitted', class: 'TOOL', id, variant: q.variant })
  }

  /**
   * Motivo na timeline: `<categoria>[/live][/after-<filler|delay|audio>][/<por que caiu>]` (`live` =
   * síntese ao vivo; `after-…` = esperou na fila o fim do preâmbulo/frase de espera/outro áudio).
   */
  #toolReason(q: QueuedToolPhrase, dropped: string | null): string {
    return [q.category, q.live ? 'live' : null, q.wait ? `after-${q.wait}` : null, dropped]
      .filter(Boolean)
      .join('/')
  }

  /** O áudio que tocava terminou: a frase na fila toca agora (ou cai, se não cabe mais). */
  #flushQueuedTool(): void {
    const q = this.#toolQueued
    if (!q || !this.#sessionId) return
    this.#toolQueued = null
    const why = this.#toolDropReason()
    if (why) return this.#toolQueuedSkip(q, why)
    this.#emitToolPhrase(q)
  }

  /** Tira da fila a frase de ferramenta que ainda não tocou (motivo na timeline). */
  #dropQueuedTool(reason: string): void {
    const q = this.#toolQueued
    if (!q) return
    this.#toolQueued = null
    this.#toolQueuedSkip(q, reason)
  }

  #toolQueuedSkip(q: QueuedToolPhrase, reason: string): void {
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'decision',
      class: 'TOOL',
      variant: q.variant,
      played: false,
      reason: this.#toolReason(q, reason),
      text: q.text.slice(0, EVAL_TAIL_MAX_CHARS)
    })
  }

  /**
   * Frase de ferramenta que NÃO tocou (motivo na timeline — `<categoria>/<motivo>`, ou
   * `<categoria>/live/<motivo>` quando a síntese ao vivo ficou pronta tarde demais).
   */
  #toolSkip(category: string | null, reason: string, text?: string): void {
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'decision',
      class: 'TOOL',
      played: false,
      reason: `${category ?? 'none'}/${reason}`,
      ...(text ? { text: text.slice(0, EVAL_TAIL_MAX_CHARS) } : {})
    })
  }

  /**
   * Descarta a frase de ferramenta em voo e a da fila (`reason` na timeline); `cancelPlaying` corta
   * a que está tocando (fade).
   */
  #resetToolPhrase(cancelPlaying: boolean, reason = 'cancelled'): void {
    this.#toolGen++
    this.#toolAbort?.abort()
    this.#toolAbort = null
    this.#dropQueuedTool(reason)
    const id = this.#toolUttId
    if (cancelPlaying && id) {
      this.#toolUttId = null
      this.#deps.emitUtteranceCancel(id)
      this.#emitTimeline({ ts: this.#now(), kind: 'clip-cancelled', class: 'TOOL', id })
    }
  }

  // ---------------- frases de espera ("manter viva" + "obrigado por aguardar" — SPEC → "Frases de demora") ----------------

  /** Config das frases de espera (lida a cada uso — Configurações podem mudá-la). */
  #delayConfig(): VoiceDelayPhrases {
    return normalizeDelayPhrases(this.#deps.settings().defaults.delayPhrases)
  }

  #setDelayTimer(fn: () => void, ms: number): unknown {
    if (this.#deps.timers) return this.#deps.timers.set(fn, ms)
    const t = setTimeout(fn, ms)
    ;(t as { unref?: () => void }).unref?.()
    return t
  }

  #clearDelayTimer(): void {
    const t = this.#delayTimer
    this.#delayTimer = null
    if (t == null) return
    if (this.#deps.timers) this.#deps.timers.clear(t)
    else clearTimeout(t as ReturnType<typeof setTimeout>)
  }

  /** Com a resposta em voo, "Ouvindo…"/"Transcrevendo…" = o usuário falando. */
  #userSpeakingNow(): boolean {
    const phase = this.#machine.phase
    return this.#machine.responseInFlight && (phase === 'listening' || phase === 'transcribing')
  }

  /** Arma as frases de espera do turno (o turno foi enviado e a resposta vai ser falada). */
  #armDelayPhrases(): void {
    this.#resetDelay(false, 'new-turn')
    const now = this.#now()
    this.#delay = {
      ...EMPTY_DELAY_STATE,
      turnStartedAt: now,
      // algo ainda tocando (fila de turnos): o silêncio só começa no `playback-idle`
      silentSince: this.#playbackActive ? null : now
    }
    this.#toolsRunningIds.clear()
    this.#scheduleDelay()
  }

  /**
   * Desarma as frases de espera: timer, sínteses em voo (abortadas — o motivo vai à timeline) e,
   * com `cancelPlaying`, a frase tocando (o renderer corta com fade). Uma espera com "manter viva"
   * que acaba sem frase da resposta registra o agradecimento que não houve.
   */
  #resetDelay(cancelPlaying: boolean, reason: string): void {
    this.#clearDelayTimer()
    this.#delayGen++
    const ka = this.#keepAliveAbort
    this.#keepAliveAbort = null
    if (ka) {
      ka.abort(reason)
      this.#delaySkip('KEEPALIVE', reason)
    }
    const th = this.#thanks
    this.#thanks = null
    th?.abort?.abort(reason)
    if (this.#delay.waitKeepAlives > 0 && !this.#delay.thanked)
      this.#delaySkip('THANKS', reason, th?.text)
    this.#delay = { ...EMPTY_DELAY_STATE }
    this.#cancelDelayPlaying(cancelPlaying)
  }

  /** Corta (fade no renderer) a frase de espera tocando, se `cancel`. */
  #cancelDelayPlaying(cancel: boolean): void {
    const p = this.#delayPlaying
    if (!cancel || !p) return
    this.#delayPlaying = null
    this.#deps.emitUtteranceCancel(p.id)
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'clip-cancelled',
      class: p.kind === 'keepalive' ? 'KEEPALIVE' : 'THANKS',
      id: p.id
    })
  }

  /**
   * O usuário começou a falar: as frases de espera PAUSAM sem perder o turno — a "manter viva" em
   * síntese é abortada, a que toca é cortada e nada conta até a fala acabar. Ruído/"uhum"
   * (transcrição vazia) → `#resumeDelay`; fala de verdade vira turno continuado/próximo (rearma).
   */
  #pauseDelay(reason: string): void {
    this.#clearDelayTimer()
    const ka = this.#keepAliveAbort
    this.#keepAliveAbort = null
    if (ka) {
      ka.abort(reason)
      this.#delaySkip('KEEPALIVE', reason)
    }
    this.#delay.silentSince = null
    this.#cancelDelayPlaying(true)
  }

  /** A fala do usuário era ruído: a espera do turno segue — o silêncio conta de agora. */
  #resumeDelay(): void {
    if (this.#delay.turnStartedAt == null || this.#playbackActive || this.#userSpeakingNow()) return
    this.#delay.silentSince = this.#now()
    this.#scheduleDelay()
  }

  /** Decisão "não tocou" de uma frase de espera na timeline (o painel explica o motivo). */
  #delaySkip(cls: 'KEEPALIVE' | 'THANKS', reason: string, text?: string): void {
    this.#emitTimeline({
      ts: this.#now(),
      kind: 'decision',
      class: cls,
      played: false,
      reason,
      ...(text ? { text: text.slice(0, EVAL_TAIL_MAX_CHARS) } : {})
    })
  }

  /**
   * Por que uma frase "manter viva" não pode sair AGORA (null = pode): chamada ativa, sem
   * desligamento armado, resposta em voo e ainda falada (sem barge-in/retenção), usuário calado, a
   * sessão não está esperando o usuário (aprovação/pergunta), nada da resposta sintetizando nem uma
   * frase dela chegando no stream, e nada tocando.
   */
  #delayBlock(): string | null {
    if (!this.#sessionId) return 'stopped'
    if (this.#hangup) return 'hangup'
    if (this.#speakCancelled || this.#holdAnswer) return 'cancelled'
    // frase da resposta sintetizando (mesmo com o turno do agente já terminado de gerar) ou a
    // meio caminho no stream (o texto dela está chegando agora)
    if (this.#synthRunning || this.#synthQueue.length || this.#feed.trim()) return 'answer-coming'
    if (!this.#machine.responseInFlight) return 'no-response'
    if (this.#userSpeakingNow()) return 'user-speaking'
    if (this.#machine.phase === 'speaking') return 'answer-coming'
    if (this.#awaitingUser) return 'awaiting-user'
    if (this.#playbackActive) return 'assistant-audio'
    return null
  }

  /** Reagenda o timer para o momento em que a próxima "manter viva" fica devida. */
  #scheduleDelay(): void {
    this.#clearDelayTimer()
    if (!this.#sessionId || this.#delay.turnStartedAt == null || this.#keepAliveAbort) return
    if (!this.#machine.responseInFlight && !this.#synthRunning && !this.#synthQueue.length) {
      // a resposta terminou e nada dela falta sintetizar: a espera do turno acabou
      this.#resetDelay(false, 'response-done')
      return
    }
    const due = keepAliveDueAt(this.#delay, this.#delayConfig())
    if (due == null) return
    const wait = Math.max(0, due - this.#now())
    this.#delayTimer = this.#setDelayTimer(() => {
      this.#delayTimer = null
      this.#onDelayTimer()
    }, wait)
  }

  #onDelayTimer(): void {
    if (!this.#sessionId || this.#delay.turnStartedAt == null) return
    const cfg = this.#delayConfig()
    const now = this.#now()
    const due = keepAliveDueAt(this.#delay, cfg)
    if (due != null && now >= due && !this.#keepAliveAbort) {
      const why = this.#delayBlock()
      if (!why) void this.#fireKeepAlive(cfg)
      else if (why === 'assistant-audio' || why === 'user-speaking' || why === 'awaiting-user') {
        // algo tocando / o usuário falando / esperando o usuário: o `playback-idle`, o fim da fala
        // ou a volta a "rodando" recomeçam a contagem
        this.#delay.silentSince = null
      } else if (why === 'answer-coming') {
        this.#delay.silentSince = now // a resposta está chegando: recomeça (sem laço)
      } else {
        // a espera acabou de vez (desligamento, resposta cancelada/terminada, chamada encerrada)
        if (why !== 'no-response' && why !== 'stopped') this.#delaySkip('KEEPALIVE', why)
        this.#resetDelay(false, why)
        return
      }
    }
    this.#scheduleDelay()
  }

  /** Síntese da frase de espera (request à parte; sem o dep, a síntese de sentença). */
  #phraseSynth(text: string, signal: AbortSignal): Promise<{ audio: Uint8Array; mime: string }> {
    return this.#deps.synthPhrase
      ? this.#deps.synthPhrase(text, signal)
      : this.#deps.synth(text, signal)
  }

  /**
   * Frase "manter viva" devida: sorteia do pool do contexto (tool rodando × o modelo pensando), sem
   * repetir as últimas, sintetiza ao vivo e toca se, quando ficar pronta, a resposta ainda não está
   * sendo falada e nada toca. Só a FALADA conta no limite do turno; a pulada recomeça o silêncio.
   */
  async #fireKeepAlive(cfg: VoiceDelayPhrases): Promise<void> {
    const decidedAt = this.#now()
    this.#delay.silentSince = null // até tocar (ou ser pulada — aí a contagem recomeça)
    const ctx = keepAliveContext(this.#delay)
    const pools = resolveDelayPhrasePools(cfg)
    const pool = ctx === 'tool' ? pools.keepAliveTool : pools.keepAlive
    const idx = pickDelayPhrase(pool, this.#delayRecent[ctx], () => this.#rng())
    if (idx == null) return
    const text = pool[idx]
    const gen = this.#delayGen
    const abort = new AbortController()
    this.#keepAliveAbort = abort
    // caracteres enviados à síntese (custo da voz da chamada, como as sentenças)
    if (this.#meter) this.#meter.tts.chars += text.length
    let r: { audio: Uint8Array; mime: string }
    try {
      r = await this.#phraseSynth(text, abort.signal)
    } catch (e) {
      if (this.#keepAliveAbort === abort) this.#keepAliveAbort = null
      if (abort.signal.aborted || gen !== this.#delayGen) return // quem abortou já registrou
      // frase de espera nunca derruba a chamada: falha = pula (a resposta decide o resto)
      this.#delaySkip('KEEPALIVE', `tts-error: ${e instanceof Error ? e.message : String(e)}`, text)
      this.#delay.silentSince = this.#now()
      this.#scheduleDelay()
      return
    }
    if (this.#keepAliveAbort === abort) this.#keepAliveAbort = null
    if (abort.signal.aborted || gen !== this.#delayGen) return
    const why =
      this.#delayBlock() ?? (this.#delay.keepAlives >= KEEPALIVE_MAX_PER_TURN ? 'max' : null)
    if (why) {
      this.#delaySkip('KEEPALIVE', why, text)
      if (why !== 'assistant-audio' && why !== 'user-speaking' && why !== 'awaiting-user')
        this.#delay.silentSince = this.#now()
      this.#scheduleDelay()
      return
    }
    this.#delayRecent[ctx] = [...this.#delayRecent[ctx], idx].slice(-DELAY_RECENT_WINDOW)
    this.#delay.keepAlives++
    this.#delay.waitKeepAlives++
    this.#emitDelayUtterance('keepalive', text, r, decidedAt, `waiting/${ctx}`)
    // 1ª "manter viva" da espera: o agradecimento fica pronto JÁ (clipe ou síntese em paralelo) —
    // quando a resposta chegar ele toca na hora ou é pulado, nunca a atrasa
    void this.#prepareThanks(cfg)
    this.#scheduleDelay()
  }

  /**
   * Prepara o "obrigado por aguardar" do turno (idempotente): sorteia do pool (sem repetir os
   * últimos), carrega o clipe `THANKS_<n>` da voz atual e, sem ele, sintetiza AO VIVO em paralelo
   * (caracteres no custo). Fica guardado até a frase da resposta decidir (`#onAnswerAudio`).
   */
  async #prepareThanks(cfg: VoiceDelayPhrases): Promise<void> {
    if (this.#thanks || this.#delay.thanked || this.#delay.turnStartedAt == null) return
    const pool = resolveDelayPhrasePools(cfg).thanks
    const idx = pickDelayPhrase(pool, this.#delayRecent.thanks, () => this.#rng())
    if (idx == null) return
    const entry: ThanksEntry = { idx, text: pool[idx], abort: null, ready: null, source: null }
    this.#thanks = entry
    const gen = this.#delayGen
    const clip = await safeCall(
      () => this.#deps.clip('THANKS', idx + 1),
      Promise.resolve(null)
    ).catch(() => null)
    if (gen !== this.#delayGen || this.#thanks !== entry) return
    if (clip) {
      entry.ready = clip
      entry.source = 'clip'
      return
    }
    const abort = new AbortController()
    entry.abort = abort
    if (this.#meter) this.#meter.tts.chars += entry.text.length
    try {
      const r = await this.#phraseSynth(entry.text, abort.signal)
      if (abort.signal.aborted || gen !== this.#delayGen || this.#thanks !== entry) return
      entry.ready = r // bytes completos: esperam a resposta o tempo que for
      entry.source = 'live'
      entry.abort = null
    } catch (e) {
      if (abort.signal.aborted || gen !== this.#delayGen || this.#thanks !== entry) return
      this.#thanks = null
      this.#delaySkip(
        'THANKS',
        `tts-error: ${e instanceof Error ? e.message : String(e)}`,
        entry.text
      )
    }
  }

  /**
   * Uma frase da resposta ficou pronta (vai ser emitida agora): a "manter viva" em síntese é
   * abortada e a espera acaba. Se nela houve "manter viva" falada, o agradecimento toca ANTES da
   * frase só quando pronto e com a última frase de espera terminada há ≥ `thanksAfterMs`
   * (`thanksSkipReason`) — senão é pulado (a resposta nunca espera por ele).
   */
  #onAnswerAudio(): void {
    const s = this.#delay
    s.answerSpoken = true
    s.silentSince = null
    const ka = this.#keepAliveAbort
    this.#keepAliveAbort = null
    if (ka) {
      ka.abort('answer-first')
      this.#delaySkip('KEEPALIVE', 'answer-first')
    }
    if (s.turnStartedAt != null && s.waitKeepAlives > 0) {
      const th = this.#thanks
      const now = this.#now()
      const skip = thanksSkipReason({
        waitKeepAlives: s.waitKeepAlives,
        thanked: s.thanked,
        ready: !!th?.ready,
        shortPlaying: this.#playbackActive,
        lastWaitEndAt: s.lastShortEndAt,
        now,
        thanksAfterMs: this.#delayConfig().thanksAfterMs
      })
      if (!skip && th?.ready) {
        this.#thanks = null
        s.thanked = true
        this.#delayRecent.thanks = [...this.#delayRecent.thanks, th.idx].slice(-DELAY_RECENT_WINDOW)
        this.#emitDelayUtterance(
          'thanks',
          th.text,
          th.ready,
          s.lastShortEndAt ?? now,
          `after-wait${th.source === 'live' ? '/live' : ''}`
        )
      } else {
        // pulado: não pronto → a síntese em voo cai (outra espera prepara de novo); recente → o
        // preparado fica para uma próxima espera longa do mesmo turno
        if (skip === 'not-ready' && th) {
          th.abort?.abort('not-ready')
          this.#thanks = null
        }
        this.#delaySkip('THANKS', skip ?? 'not-ready', th?.text)
      }
    }
    s.waitKeepAlives = 0
    this.#scheduleDelay()
  }

  /** Emite a frase de espera na fila de utterances (kind `delay` — clipe: fora do histórico). */
  #emitDelayUtterance(
    kind: 'keepalive' | 'thanks',
    text: string,
    r: { audio: Uint8Array; mime: string },
    since: number,
    reason: string
  ): void {
    const cls = kind === 'keepalive' ? 'KEEPALIVE' : 'THANKS'
    this.#uttSeq++
    const id = `u${this.#uttSeq}`
    this.#delayPlaying = { id, kind }
    this.#playbackActive = true
    this.#delay.silentSince = null
    this.#filler.usedThisTurn = true // o momento do preâmbulo passou (nunca depois de uma destas)
    this.#deps.emitUtterance({ id, audio: r.audio, mime: r.mime, kind: 'delay' })
    const now = this.#now()
    const short = text.slice(0, EVAL_TAIL_MAX_CHARS)
    this.#emitTimeline({
      ts: now,
      kind: 'decision',
      class: cls,
      id,
      played: true,
      latencyMs: Math.max(0, now - since),
      text: short,
      reason
    })
    this.#emitTimeline({ ts: now, kind: 'clip-emitted', class: cls, id, text: short })
  }

  // ---------------- histórico e custos (marcadores, meta.voice) ----------------

  /**
   * Transcrição final da fala do usuário (o IPC repassa `voice:transcribe:stop` do dono da
   * chamada, ANTES do `turn`): duração/modelo da fala e o tempo de fala da chamada.
   */
  noteTranscript(r: VoiceCallTranscript): void {
    if (!this.#sessionId || !this.#meter) return
    const audioMs = finiteMs(r?.audioMs)
    if (typeof r?.text === 'string' && r.text.trim()) this.#meter.userSpeechMs += audioMs
    if (r?.backend === 'local') this.#meter.stt.localRequests++
    this.#lastTranscript = {
      text: typeof r?.text === 'string' ? r.text : '',
      ...(typeof r?.model === 'string' && r.model ? { model: r.model } : {}),
      ...(r?.backend ? { backend: r.backend } : {}),
      audioMs
    }
  }

  /** Uma transcrição pela API durante a chamada (parcial/especulação/segmento/final). */
  noteSttApiUsage(u: { local?: boolean; audioMs?: number | null; cost?: number }): void {
    const m = this.#meter
    if (!this.#sessionId || !m) return
    if (u?.local) {
      m.stt.localRequests++
      return
    }
    m.stt.apiRequests++
    m.stt.apiAudioMs += finiteMs(u?.audioMs)
    if (typeof u?.cost === 'number' && Number.isFinite(u.cost) && u.cost >= 0) {
      m.stt.cost = (m.stt.cost ?? 0) + u.cost
      m.stt.costedRequests++
    }
  }

  /** Áudio de resposta gerado pela síntese (ms — o IPC mede PCM/WAV das frases emitidas). */
  noteTtsAudio(ms: number): void {
    if (!this.#sessionId || !this.#meter) return
    this.#meter.tts.audioMs += finiteMs(ms)
  }

  /** `meta.voice` da próxima mensagem do usuário (consome o acumulado das falas). */
  #takeSpeechMeta(): VoiceMessageMeta {
    const acc = this.#speechAcc
    this.#speechAcc = { audioMs: 0, voicedMs: null }
    const v: VoiceMessageMeta = { source: 'call' }
    if (this.#meter) v.callId = this.#meter.callId
    if (acc.audioMs > 0) v.durationMs = Math.round(acc.audioMs)
    const model = acc.model ?? this.#meter?.stt.model
    if (model) v.sttModel = model
    return v
  }

  /** Começa a medição e grava o marcador de início. */
  #beginMeter(sessionId: string): void {
    this.#flushPendingEnd() // marcador de fim de uma chamada anterior ainda adiado: grava antes
    const { stt, tts } = this.#deps.settings(this.#chatId)
    const callId = this.#deps.newCallId?.() ?? crypto.randomUUID()
    const startedAt = this.#now()
    const sttModel =
      stt.mode === 'local'
        ? stt.local?.model || stt.local?.engine
        : stt.mode === 'gpu'
          ? 'whisper (GPU local)'
          : stt.api?.model
    const ttsBackend: VoiceCallUsage['tts']['backend'] =
      tts.backend === 'gpu'
        ? 'gpu'
        : tts.backend === 'local'
          ? 'local'
          : tts.api?.providerKind === 'elevenlabs'
            ? 'elevenlabs'
            : 'api'
    const ttsModel =
      ttsBackend === 'gpu'
        ? (tts.gpu?.engine ?? 'GPU local')
        : ttsBackend === 'local'
          ? tts.local?.engine
          : tts.api?.model
    this.#meter = {
      callId,
      sessionId,
      startedAt,
      turns: 0,
      userSpeechMs: 0,
      stt: {
        mode: stt.mode,
        ...(sttModel ? { model: sttModel } : {}),
        apiRequests: 0,
        apiAudioMs: 0,
        localRequests: 0,
        costedRequests: 0
      },
      tts: { backend: ttsBackend, ...(ttsModel ? { model: ttsModel } : {}), chars: 0, audioMs: 0 }
    }
    this.#lastTranscript = null
    this.#speechAcc = { audioMs: 0, voicedMs: null }
    this.#endCallIds = new Set()
    const mark: VoiceCallMark = { callId, phase: 'start', startedAt }
    this.#writeMarker(sessionId, CALL_START_TEXT, mark)
  }

  /** Fecha a medição e grava o marcador de fim (adiado enquanto o turno do agente roda). */
  #endMeter(by: VoiceCallEndedBy, reason: string | null, immediate = false): void {
    const m = this.#meter
    this.#meter = null
    if (!m) return
    const endedAt = this.#now()
    const write = (): void => {
      const usage: VoiceCallUsage = {
        turns: m.turns,
        userSpeechMs: Math.round(m.userSpeechMs),
        stt: { ...m.stt },
        tts: { ...m.tts },
        llm: this.#llmUsage(m.sessionId, m.callId)
      }
      if (m.tts.backend === 'api' && m.tts.chars > 0) {
        const price = safeCall(() => this.#deps.ttsUnitPrice?.() ?? null, null)
        if (typeof price === 'number' && Number.isFinite(price) && price >= 0) {
          usage.tts.cost = m.tts.chars * price
          usage.tts.estimated = true
        }
      }
      const mark: VoiceCallMark = {
        callId: m.callId,
        phase: 'end',
        startedAt: m.startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - m.startedAt),
        endedBy: by,
        ...(reason ? { reason: reason.slice(0, 300) } : {}),
        usage
      }
      this.#writeMarker(m.sessionId, callEndText(mark), mark)
    }
    const busy = !immediate && safeCall(() => !!this.#deps.sessionInfo(m.sessionId)?.busy, false)
    if (!busy) {
      write()
      return
    }
    // o turno do agente ainda roda (ex.: encerrou no meio da resposta): o marcador entra depois
    // dele — nunca no meio de um passo; no máximo 5 min de espera
    this.#flushPendingEnd()
    const timer = setTimeout(() => this.#flushPendingEnd(), 5 * 60_000)
    ;(timer as { unref?: () => void }).unref?.()
    this.#pendingEnd = { sessionId: m.sessionId, write, timer }
  }

  /** App fechando: o marcador de fim adiado (turno ainda rodando) é gravado já. */
  flushPendingMarkers(): void {
    this.#flushPendingEnd()
  }

  #flushPendingEnd(): void {
    const p = this.#pendingEnd
    if (!p) return
    this.#pendingEnd = null
    clearTimeout(p.timer)
    p.write()
  }

  /** Custo do LLM dos turnos da chamada (respostas com `meta.voice.callId`). */
  #llmUsage(sessionId: string, callId: string): VoiceCallUsage['llm'] {
    const out = { calls: 0, cost: 0, costed: 0 }
    const msgs = safeCall(
      () => this.#deps.sessionMessages?.(sessionId) ?? [],
      [] as StoredMessage[]
    )
    for (const m of msgs) {
      if (m.message.role !== 'assistant' || isDisplayOnly(m.meta)) continue
      if (m.meta?.voice?.callId !== callId) continue
      out.calls++
      const c = m.meta.usage?.cost
      if (typeof c === 'number' && Number.isFinite(c)) {
        out.cost += c
        out.costed++
      }
    }
    return out
  }

  #writeMarker(sessionId: string, content: string, mark: VoiceCallMark): void {
    try {
      this.#deps.appendMarker?.(sessionId, content, {
        synthetic: true,
        kind: 'voice-call',
        voiceCall: mark
      })
    } catch (e) {
      console.warn(
        '[clearchat] voz: marcador da chamada falhou:',
        e instanceof Error ? e.message : e
      )
    }
  }

  // ---------------- end_call: desligar depois de a despedida tocar ----------------

  /** O resultado ok de `end_call` chegou: a chamada cai quando a resposta terminar de tocar. */
  #armHangup(toolCallId: string): void {
    if (!this.#sessionId) return
    let reason: string | null = null
    try {
      const msgs = this.#deps.sessionMessages?.(this.#sessionId) ?? []
      for (const m of msgs) {
        const tc =
          m.message.role === 'assistant'
            ? m.message.tool_calls?.find((t) => t.id === toolCallId)
            : undefined
        if (!tc) continue
        const args = JSON.parse(tc.function.arguments || '{}') as { reason?: unknown }
        if (typeof args.reason === 'string' && args.reason.trim())
          reason = args.reason.trim().slice(0, 200)
      }
    } catch {
      reason = null
    }
    this.#hangup = { reason, timer: null }
    this.#resetDelay(false, 'hangup') // despedida: nada de "só mais um instante" depois dela
    this.#emitTimeline({ ts: this.#now(), kind: 'hangup-armed', ...(reason ? { reason } : {}) })
    this.#checkHangup()
  }

  /** O usuário voltou a falar (barge-in/fala nova): o desligamento pedido pelo agente é cancelado. */
  #cancelHangup(why: string | null): void {
    const h = this.#hangup
    if (!h) return
    this.#hangup = null
    if (h.timer) clearTimeout(h.timer)
    if (why) this.#emitTimeline({ ts: this.#now(), kind: 'hangup-cancelled', reason: why })
  }

  /**
   * Desliga se o agente pediu e a despedida já tocou (resposta terminada, nada na síntese nem
   * tocando). Com a resposta terminada mas o áudio ainda tocando, arma a espera máxima. True =
   * a chamada caiu.
   */
  #checkHangup(): boolean {
    const h = this.#hangup
    if (!h || !this.#sessionId) return false
    if (this.#machine.responseInFlight) return false
    const audible =
      this.#playbackActive ||
      this.#synthRunning ||
      this.#synthQueue.length > 0 ||
      this.#machine.phase !== 'listening'
    if (audible) {
      if (!h.timer) {
        const wait = this.#deps.hangupMaxWaitMs ?? 30_000
        h.timer = setTimeout(() => {
          if (this.#hangup === h) this.#hangUpNow()
        }, wait)
        ;(h.timer as { unref?: () => void }).unref?.()
      }
      return false
    }
    this.#hangUpNow()
    return true
  }

  #hangUpNow(): void {
    const h = this.#hangup
    this.#hangup = null
    if (h?.timer) clearTimeout(h.timer)
    this.stop(undefined, { by: 'agent', note: h?.reason ?? null })
  }

  #now(): number {
    return this.#deps.now ? this.#deps.now() : Date.now()
  }

  #rng(): number {
    return this.#deps.rng ? this.#deps.rng() : Math.random()
  }

  #emitState(): void {
    this.#deps.emitState(this.state())
  }

  /** Registra um evento da timeline (só com chamada ativa). */
  #emitTimeline(event: VoiceCallTimelineEvent): void {
    if (!this.#sessionId) return
    this.#deps.emitTimeline(event)
  }
}
