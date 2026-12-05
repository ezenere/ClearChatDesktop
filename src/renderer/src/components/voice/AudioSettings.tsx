// Configurações → Áudio em páginas (2026-12-04): na página, microfone e idioma do ditado; nas
// subpáginas, Ditado (push-to-talk, nível, silêncio), Transcrição e Fala (UM seletor de Modelo cada —
// provedores cadastrados + "Local (CPU)"/"Local (GPU)" quando há modelo instalado — e os
// "Parâmetros"), Chamada de voz (disponível, encerrar, modelo da chamada; › fim da sua vez, falar por
// cima, preâmbulos, frases de espera/ferramenta, tags) e Modelos locais (CPU e GPU — baixar/remover,
// runtime, Modo avançado, suas vozes). Cada controle grava na hora via `saveVoiceSetting` (espelho
// reativo `useVoiceSettings` — o composer e a chamada acompanham) e falha de gravação vira aviso
// visível. Os provedores vêm do store (cadastro só em Configurações → Provedores); a chave real nunca
// sai do main (contrato testado em `e2e/voiceSettings.test.ts`).
import { ChevronRight, TriangleAlert, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  VoiceModelInfo,
  VoiceRuntimeStatus,
  VoiceSettingKind,
  VoiceSettingsMap
} from '@shared/ipc'
import type { SttSettings, TtsSettings, VoiceCallDefaults } from '@shared/voice'
import {
  BARGE_IN_RANGES,
  DEFAULT_AUDIO_INPUT,
  DEFAULT_BARGE_IN,
  DEFAULT_FILLER_DELAY_MS,
  DEFAULT_FILLER_POOL,
  FILLER_DELAY_MS_RANGE,
  DEFAULT_STT_SETTINGS,
  DEFAULT_TTS_SETTINGS,
  DEFAULT_TURN_SILENCE_MS,
  DEFAULT_VOICE_CALL_DEFAULTS,
  resolveBargeIn
} from '@shared/voice'
import type { AudioInputSettings } from '@shared/voice'
import { api, errorMessage } from '../../lib/api'
import { pttHotkeyProblem } from '../../lib/audio/hotkey'
import { menuInputDevices } from '../../lib/audio/devices'
import { formatHotkeyLabel, hotkeyFromEvent } from '../../lib/voice/hotkeyLabel'
import { loadVoiceSettings, saveVoiceSetting } from '../../lib/voice/voiceSettings'
import { useStore } from '../../store'
import { useEscapeLayer } from '../ui/escape'
import type { LocalModelAction } from '../../lib/voice/modelList'
import { OptionRow, ToggleRow } from '../panel/fields'
import { Button, IconButton, Kbd, Switch } from '../ui/controls'
import { FillerPoolFields } from './PhrasePoolFields'
import { Select } from '../ui/Select'
import { Chip } from '../ui/Chip'
import { AudioSection, DISCLOSURE, NumberRow, SubHeading, WarnNote } from './audioUi'
import { SttHelp, SttSettingsSection } from './SttSettingsSection'
import { TtsHelp, TtsSettingsSection } from './TtsSettingsSection'
import { VoiceCallModelEditor } from './VoiceCallModelEditor'
import { DelayPhrasesSettings } from './DelayPhrasesSettings'
import { ToolPhrasesSettings } from './ToolPhrasesSettings'
import { LocalModelsScreen } from './LocalModelsScreen'
import { MicActivationLevel } from './MicActivationLevel'
import { AudioTagsField } from './AudioTagsField'
import { SettingsPages } from '../SettingsPages'
import { buildPages } from '../ui/pageNodes'
import { settingsTabShape } from '../../lib/settingsNav'
import { sttModelRef, ttsModelRef } from '../../lib/voice/voiceModelOptions'
import { DEFAULT_AUDIO_TAGS_PROMPT } from '@shared/audioTags'
import type { ProviderOption } from '../../lib/voice/voiceSettingsHelpers'
import { useInputDeviceList } from '../../lib/voice/useInputDevices'
import { DICTATION_LANGUAGES } from '../../lib/voice/languages'
import { bumpVoiceEnv } from '../../lib/voice/voiceResolution'

/** Idiomas comuns do ditado (o campo aceita livre — "Outro…" abre o texto). */
const LANGUAGES = DICTATION_LANGUAGES
const CUSTOM_LANGUAGE = '__custom__'

/** Ajuda da página Áudio ((?) ao lado do título). */
function AudioHelp(): React.JSX.Element {
  return (
    <>
      Ditado, transcrição, fala e chamada de voz deste computador: valem para os chats sem voz
      própria e não vão para os seus outros dispositivos (cada um tem os motores, modelos e o
      microfone dele). Cada persona/chat pode escolher a própria voz e transcrição (Configurações →
      Personas → Voz, ou Configurações do chat → Voz — essa escolha sincroniza; onde ela não
      existir, vale o padrão daquele dispositivo), ligar/desligar a chamada e ter modelo, tools e
      prompt próprios. Os provedores de transcrição e fala são os de Configurações → Provedores; os
      modelos que rodam no computador ficam em “Modelos locais”.
    </>
  )
}

/** "este dispositivo" ao lado do título Áudio (os padrões não sincronizam). */
function DeviceChip(): React.JSX.Element {
  return (
    <Chip
      testId="audio-device-note"
      tip="Padrões deste dispositivo (não sincronizam) — cada persona pode ter a própria voz e transcrição."
    >
      este dispositivo
      <span className="sr-only">
        {' '}
        — Padrões deste dispositivo (não sincronizam) — cada persona pode ter a própria voz e
        transcrição.
      </span>
    </Chip>
  )
}

const LOCAL_HELP =
  'Transcrição e fala que rodam no seu computador — sem internet na hora de usar e sem o áudio/texto sair daqui: na CPU, o whisper.cpp/Vosk/Nemotron (transcrição) e o Kokoro (fala) — baixar, remover, vozes; na GPU, o Modo avançado (hardware, runtime, motores de voz e transcrição, parâmetros e as suas vozes). Os instalados aparecem no seletor de Modelo de Transcrição e de Fala, nos grupos “Local (CPU)” e “Local (GPU)”.'

const secs = (ms: number): string =>
  `${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`

/**
 * Configurações → Áudio: a página (microfone e idioma) e as subpáginas Ditado, Transcrição, Fala,
 * Chamada de voz (› fim da vez, falar por cima, preâmbulos, frases, tags) e Modelos locais. O estado
 * vive aqui (fica montado enquanto se navega entre as subpáginas da aba).
 */
export function AudioSettings(): React.JSX.Element | null {
  const voice = api.voice
  const [input, setInput] = useState<AudioInputSettings>(DEFAULT_AUDIO_INPUT)
  const [stt, setStt] = useState<SttSettings>(DEFAULT_STT_SETTINGS)
  const [tts, setTts] = useState<TtsSettings>(DEFAULT_TTS_SETTINGS)
  /** Padrões globais da chamada de voz (turnos, preâmbulos… — SPEC → "Chamada de voz"). */
  const [callDefaults, setCallDefaults] = useState<VoiceCallDefaults>(DEFAULT_VOICE_CALL_DEFAULTS)
  /** Falha ao gravar alguma setting (aviso visível no topo — nada falha em silêncio). */
  const [saveError, setSaveError] = useState<string | null>(null)
  /** Prontidão dos runtimes locais (whisper/onnxruntime/espeak-ng); null = sem probe no main. */
  const [runtime, setRuntime] = useState<VoiceRuntimeStatus | null>(null)
  /** Rascunho do idioma livre ("Outro…") enquanto digita; null = lista comum. */
  const [langDraft, setLangDraft] = useState<string | null>(null)
  /** Provedores cadastrados (store — o cadastro é só em Configurações → Provedores). */
  const storeProviders = useStore((s) => s.providers)
  const providers = useMemo<ProviderOption[]>(
    () => storeProviders.map((p) => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, kind: p.kind })),
    [storeProviders]
  )
  /** Modelos locais (catálogo + estado em disco, `voice:models:list`). */
  const [models, setModels] = useState<VoiceModelInfo[]>([])
  /** Progresso de download por modelo id (evento `voice:models:progress`). */
  const [modelProgress, setModelProgress] = useState<
    Record<string, { bytes: number; total: number }>
  >({})
  /** Erro de download/remoção de modelo (aviso legível no painel). */
  const [modelError, setModelError] = useState<string | null>(null)
  const { devices: allDevices, loaded: devicesLoaded } = useInputDeviceList()
  const { systemLabel, devices } = menuInputDevices(allDevices)

  useEffect(() => {
    let alive = true
    void loadVoiceSettings().then((all) => {
      if (!alive) return
      setInput(all.audioInput)
      setStt(all.sttSettings)
      setTts(all.ttsSettings)
      setCallDefaults(all.voiceCallDefaults)
    })
    void voice?.models
      .list()
      .then((list) => {
        if (alive) setModels(list)
      })
      .catch(() => void 0)
    void voice?.runtime
      ?.status()
      .then((r) => {
        if (alive) setRuntime(r)
      })
      .catch(() => void 0)
    return () => {
      alive = false
    }
  }, [voice])

  // progresso dos downloads em voo (main → renderer); o estado 'downloading' vem junto
  useEffect(
    () =>
      api.onVoiceModelProgress?.((e) => {
        setModelProgress((p) => ({ ...p, [e.id]: { bytes: e.bytes, total: e.total } }))
        setModels((ms) => ms.map((m) => (m.id === e.id ? { ...m, state: 'downloading' } : m)))
      }),
    []
  )

  /** Relê stt/tts do main (o main grava sozinho ao instalar/remover modelos locais). */
  const reloadVoiceGroups = useCallback((): void => {
    void loadVoiceSettings()
      .then((all) => {
        setStt(all.sttSettings)
        setTts(all.ttsSettings)
      })
      .catch(() => void 0)
  }, [])

  /** Grava `sttSettings` (provedor/modelo/opções — a chave fica no provedor). */
  const commitStt = useCallback(async (next: SttSettings): Promise<boolean> => {
    setStt(next)
    try {
      const saved = await saveVoiceSetting('sttSettings', next)
      setSaveError(null)
      setStt(saved)
      return true
    } catch (e) {
      setSaveError(`Não foi possível salvar: ${errorMessage(e)}`)
      return false
    }
  }, [])
  /** Grava `ttsSettings` (provedor/modelo/voz/opções — a chave fica no provedor). */
  const commitTts = useCallback(async (next: TtsSettings): Promise<boolean> => {
    setTts(next)
    try {
      const saved = await saveVoiceSetting('ttsSettings', next)
      setSaveError(null)
      setTts(saved)
      return true
    } catch (e) {
      setSaveError(`Não foi possível salvar: ${errorMessage(e)}`)
      return false
    }
  }, [])

  if (!voice) {
    return (
      <SettingsPages
        root={{
          id: 'audio',
          title: 'Áudio',
          render: () => (
            <p className="text-sm text-subtle" data-testid="audio-settings">
              API de voz indisponível neste build.
            </p>
          )
        }}
      />
    )
  }

  /** Grava um grupo e devolve o valor normalizado (null = falhou; o aviso fica visível no topo). */
  const persist = async <K extends VoiceSettingKind>(
    kind: K,
    value: unknown
  ): Promise<VoiceSettingsMap[K] | null> => {
    try {
      const saved = await saveVoiceSetting(kind, value)
      setSaveError(null)
      return saved
    } catch (e) {
      setSaveError(`Não foi possível salvar: ${errorMessage(e)}`)
      return null
    }
  }

  const saveInput = (patch: Partial<AudioInputSettings>): void => {
    const next = { ...input, ...patch }
    setInput(next)
    void persist('audioInput', next).then((saved) => saved && setInput(saved))
  }

  /** Grava `voiceCallDefaults` (padrões globais da chamada de voz — herdados por persona/chat). */
  const saveCallDefaults = (patch: Partial<VoiceCallDefaults>): void => {
    const next = { ...callDefaults, ...patch }
    setCallDefaults(next)
    void persist('voiceCallDefaults', next).then((saved) => saved && setCallDefaults(saved))
  }

  // ---- modelos locais (download/remoção com progresso) ----

  const refreshModels = (): void => {
    void voice.models
      .list()
      .then(setModels)
      .catch(() => void 0)
  }

  /** Probe dos runtimes locais (`voice.runtime.status`, quando o main expõe) — "pronto" de verdade. */
  const refreshRuntime = (): void => {
    void voice.runtime
      ?.status()
      .then(setRuntime)
      .catch(() => void 0)
  }

  /** O main sincroniza `installed` nas settings ao instalar/remover — relê os grupos. */
  const refreshModelSettings = (): void => {
    reloadVoiceGroups()
    refreshRuntime()
    // a disponibilidade da voz das personas/chats (ícones do composer, aba Voz) muda junto
    bumpVoiceEnv()
  }

  /** Ação da linha do modelo (`modelAction`): baixar/rebaixar, cancelar ou remover. */
  const runModelAction = (model: VoiceModelInfo, action: LocalModelAction['action']): void => {
    if (!action) return
    setModelError(null)
    if (action === 'cancel') {
      void voice.models.cancel({ id: model.id }).catch(() => void 0)
      return
    }
    if (action === 'remove') {
      setModels((ms) =>
        ms.map((m) =>
          m.id === model.id ? { ...m, state: 'notInstalled', installedBytes: null } : m
        )
      )
      void voice.models
        .remove({ id: model.id })
        .then(refreshModelSettings)
        .catch((e) => {
          setModelError(errorMessage(e))
          refreshModels()
        })
      return
    }
    // 'download' | 'retry': baixa com progresso (`voice:models:progress`); cancelado resolve null
    setModels((ms) => ms.map((m) => (m.id === model.id ? { ...m, state: 'downloading' } : m)))
    setModelProgress((p) => ({ ...p, [model.id]: { bytes: 0, total: model.sizeBytes } }))
    void voice.models
      .download({ id: model.id })
      .then((info) => {
        if (info) setModels((ms) => ms.map((m) => (m.id === model.id ? info : m)))
        else refreshModels() // cancelado: volta ao estado em disco
        refreshModelSettings()
      })
      .catch((e) => {
        setModelError(errorMessage(e))
        refreshModels()
      })
  }

  const langIsCommon = LANGUAGES.some((l) => l.value === input.language)
  // microfone salvo fora da lista (desconectado): opção marcada com aviso (a captura usa o padrão)
  const micMissing =
    devicesLoaded &&
    input.deviceId !== null &&
    allDevices.every((d) => !!d.deviceId) &&
    !allDevices.some((d) => d.deviceId === input.deviceId)
  const pttProblem = input.pttKey ? pttHotkeyProblem(input.pttKey) : null
  /** O PTT só está ATIVO com uma tecla válida — ligado sem tecla aparece desligado. */
  const pttActive = input.pttEnabled && !!input.pttKey && !pttProblem
  const turn = callDefaults.turn
  const bargeIn = resolveBargeIn(turn)

  const saveErrorBox = saveError && (
    <div
      role="alert"
      data-testid="voice-settings-error"
      className="alert alert-danger items-center"
    >
      <TriangleAlert aria-hidden />
      <span className="min-w-0 flex-1 text-danger">{saveError}</span>
      <IconButton
        size="xs"
        label="Dispensar erro de gravação"
        onClick={() => setSaveError(null)}
        className="-my-1 text-danger"
      >
        <X />
      </IconButton>
    </div>
  )

  const sttRef = sttModelRef(stt)
  const ttsRef = ttsModelRef(tts)
  const ttsVoice =
    tts.backend === 'api' ? tts.api.voice : tts.backend === 'local' ? tts.local?.voice : null
  const where = (mode: string): string =>
    mode === 'local' ? ' · no computador' : mode === 'gpu' ? ' · GPU' : ''

  const micPage = (
    <div className="space-y-4" data-testid="audio-settings" data-view="main">
      {saveErrorBox}
      {/* opções simples = linhas do card agrupado (select à direita) */}
      <div>
        <OptionRow
          label="Microfone padrão"
          help="Microfone usado no ditado por voz e na chamada de voz (o menu do botão de microfone do composer mostra a mesma lista). Se o microfone escolhido for desconectado, a gravação usa o padrão do sistema e avisa."
          status={
            micMissing ? (
              <WarnNote testId="mic-missing-warning" role="note">
                O microfone salvo não está conectado — a gravação usa o padrão do sistema até ele
                voltar.
              </WarnNote>
            ) : devicesLoaded && devices.length === 0 ? (
              'Nenhum microfone encontrado (ou permissão ainda não concedida).'
            ) : undefined
          }
          control={
            <Select
              value={input.deviceId ?? '__default__'}
              label="Microfone padrão"
              className="w-[280px]"
              onChange={(v) => saveInput({ deviceId: v === '__default__' ? null : v })}
              options={[
                {
                  value: '__default__',
                  label: systemLabel ? `Padrão do sistema (${systemLabel})` : 'Padrão do sistema'
                },
                ...(micMissing && input.deviceId
                  ? [
                      {
                        value: input.deviceId,
                        label: 'Microfone salvo (desconectado)',
                        description: 'Não encontrado — a gravação usa o padrão do sistema'
                      }
                    ]
                  : []),
                ...devices.map((d, i) => ({
                  value: d.deviceId,
                  label: d.label || `Microfone ${i + 1}`
                }))
              ]}
            />
          }
        />
        <OptionRow
          label="Idioma do ditado"
          help="Idioma pedido à transcrição (melhora a precisão). Idiomas fora da lista também são aceitos (código livre, ex.: 'nl')."
          control={
            <>
              {!langIsCommon || langDraft !== null ? (
                <input
                  type="text"
                  value={langDraft ?? input.language}
                  spellCheck={false}
                  aria-label="Idioma (código)"
                  data-testid="language-custom"
                  placeholder="ex.: nl, pl, tr"
                  onChange={(e) => setLangDraft(e.target.value)}
                  onBlur={() => {
                    const v = (langDraft ?? '').trim()
                    setLangDraft(null)
                    // vazio não grava (o normalizador manda '' de volta ao padrão pt-BR)
                    if (v) saveInput({ language: v })
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                  className="field h-8 w-[120px] py-0 font-mono text-[12.5px]"
                />
              ) : null}
              <Select
                value={langIsCommon ? input.language : CUSTOM_LANGUAGE}
                label="Idioma do ditado"
                className="w-[220px]"
                onChange={(v) => {
                  if (v === CUSTOM_LANGUAGE) setLangDraft(langIsCommon ? '' : input.language)
                  else {
                    setLangDraft(null)
                    saveInput({ language: v })
                  }
                }}
                options={[
                  ...LANGUAGES,
                  {
                    value: CUSTOM_LANGUAGE,
                    label: 'Outro (digitar)…',
                    description: 'Código livre (ISO)'
                  }
                ]}
              />
            </>
          }
        />
      </div>
    </div>
  )

  const dictationPage = (
    <AudioSection title="Ditado" bare testId="dictation-settings">
      {saveErrorBox}
      {/* push-to-talk: a linha da opção leva a tecla embaixo (mesmo card das vizinhas) */}
      <OptionRow
        label="Push-to-talk"
        help={
          'Segure a tecla para falar e solte para parar e transcrever. Só funciona com a janela do ClearChat em foco e fica desligada enquanto o ditado não está disponível (chamada de voz, pergunta pendente, Configurações abertas).\nA tecla precisa ser F1–F24 ou ter Ctrl/Alt/Meta — uma tecla que digita deixaria de funcionar no app.\nO clique no microfone do composer funciona com ou sem push-to-talk.'
        }
        control={
          <Switch
            checked={pttActive}
            label="Push-to-talk"
            onChange={(v) => input.pttKey && !pttProblem && saveInput({ pttEnabled: v })}
          />
        }
      >
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {/* "sem tecla" já diz que o push-to-talk está inativo (sem linha extra) */}
          <span data-testid={input.pttKey ? undefined : 'ptt-inactive-hint'}>
            <Kbd>{input.pttKey ? formatHotkeyLabel(input.pttKey) : 'sem tecla'}</Kbd>
          </span>
          <KeyCaptureField
            value={input.pttKey}
            // tecla nova liga o push-to-talk (definir a tecla é a intenção de usar)
            onChange={(pttKey) => saveInput({ pttKey, pttEnabled: true })}
          />
          {input.pttKey && (
            <Button size="sm" variant="ghost" onClick={() => saveInput({ pttKey: null })}>
              Remover tecla
            </Button>
          )}
        </div>
        {pttProblem && (
          <div className="mt-2">
            <WarnNote testId="ptt-key-invalid">
              A tecla salva não vale como push-to-talk: {pttProblem}
            </WarnNote>
          </div>
        )}
      </OptionRow>

      <MicActivationLevel
        value={input.activationDb}
        deviceId={input.deviceId}
        onChange={(activationDb) => saveInput({ activationDb })}
      />

      <ToggleRow
        label="Parar por silêncio"
        checked={input.silenceStopEnabled}
        onChange={(v) => saveInput({ silenceStopEnabled: v })}
        help={
          'Encerra a gravação do ditado sozinha quando você para de falar. O tempo conta de silêncio CONTÍNUO (falar de novo zera a contagem).\nA chamada de voz tem o próprio silêncio de turno (Chamada de voz › Fim da sua vez de falar).'
        }
      />
      <NumberRow
        label="Silêncio que encerra a gravação"
        help="Milissegundos de silêncio contínuo (padrão 5000). 0 = sem limite: a gravação só para no botão, na tecla do push-to-talk ou em Esc."
        value={input.silenceStopMs}
        min={0}
        step={100}
        unit="ms"
        disabled={!input.silenceStopEnabled}
        testId="silence-stop-ms"
        ariaLabel="Silêncio que encerra a gravação (ms)"
        onCommit={(silenceStopMs) => saveInput({ silenceStopMs: Math.round(silenceStopMs) })}
      />
    </AudioSection>
  )

  const callPage = (
    <AudioSection title="Chamada de voz" bare testId="voice-call-settings">
      {saveErrorBox}
      <ToggleRow
        label="Chamada de voz disponível"
        checked={callDefaults.enabled}
        onChange={(enabled) => saveCallDefaults({ enabled })}
        help="Desligada, o botão de telefone some de todos os chats (exceto os que ligam a chamada explicitamente na própria config)."
      />
      <ToggleRow
        label="O agente pode encerrar a chamada"
        checked={callDefaults.endCall}
        onChange={(endCall) => saveCallDefaults({ endCall })}
        help="Tool end_call nos turnos da chamada (sem aprovação): quando você se despede ou pede para desligar, o agente diz uma despedida curta e a chamada cai depois de ela tocar — voltar a falar antes cancela. Persona/chat podem mudar (Configurações do chat → Voz)."
      />
      <div className="pt-1" data-testid="voice-call-model-settings">
        <VoiceCallModelEditor
          value={callDefaults.model}
          onChange={(model) => saveCallDefaults({ model })}
          scope="global"
          inherited="o modelo de cada chat"
        />
      </div>
    </AudioSection>
  )

  const turnPage = (
    <AudioSection title="Fim da sua vez de falar" bare testId="voice-call-turn-settings">
      <ToggleRow
        label="Fim de turno adaptativo"
        checked={turn.adaptive}
        onChange={(adaptive) => saveCallDefaults({ turn: { ...turn, adaptive } })}
        help='Aos ~250 ms de pausa o app transcreve o que você já disse (motor local) e decide: pergunta/comando fecha a vez rápido; frase que termina em vírgula, "e", "mas", "porque"… espera mais. Se você não voltar a falar, essa transcrição já é a final.'
      />
      <ToggleRow
        label="Especular pela API"
        checked={turn.speculativeApi}
        onChange={(speculativeApi) => saveCallDefaults({ turn: { ...turn, speculativeApi } })}
        help="Transcrição especulativa pela API quando não há motor local. Com as parciais ao vivo ligadas ela já acontece (a especulação reaproveitada vira a final — sem custo extra no caso comum, texto ~1 s antes); isto liga também sem as parciais."
      />
      <NumberRow
        label="Silêncio que encerra a fala"
        help={`Silêncio contínuo que encerra a SUA vez quando não há transcrição especulativa (fim de turno adaptativo desligado, ou STT só por API sem especulação) — padrão ${DEFAULT_TURN_SILENCE_MS} ms. Independente do "Parar por silêncio" do ditado.`}
        value={turn.silenceStopMs ?? DEFAULT_TURN_SILENCE_MS}
        min={200}
        max={10000}
        step={100}
        unit="ms"
        testId="voice-call-turn-silence"
        ariaLabel="Silêncio que encerra a fala na chamada (ms)"
        onCommit={(v) =>
          // o padrão volta a ser "segue o padrão" (null) — muda junto se o padrão mudar
          saveCallDefaults({
            turn: { ...turn, silenceStopMs: v === DEFAULT_TURN_SILENCE_MS ? null : v }
          })
        }
      />
      <SubHeading>Com o fim de turno adaptativo</SubHeading>
      <NumberRow
        label="Fala completa"
        help='Silêncio que fecha uma fala completa: pergunta, comando ou fecho ("obrigado").'
        value={turn.completeSilenceMs}
        min={200}
        max={5000}
        step={50}
        unit="ms"
        testId="voice-call-turn-complete"
        ariaLabel="Silêncio para fala completa (ms)"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, completeSilenceMs: v } })}
      />
      <NumberRow
        label="Afirmação"
        help="Silêncio que fecha uma afirmação (o ponto final do STT não prova que você terminou — pode ser uma história no meio)."
        value={turn.statementSilenceMs}
        min={200}
        max={10000}
        step={50}
        unit="ms"
        testId="voice-call-turn-statement"
        ariaLabel="Silêncio para afirmação (ms)"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, statementSilenceMs: v } })}
      />
      <NumberRow
        label="Fala inacabada"
        help="Silêncio que fecha uma fala inacabada (termina em vírgula, conectivo ou hesitação) — o teto."
        value={turn.unfinishedSilenceMs}
        min={200}
        max={10000}
        step={50}
        unit="ms"
        testId="voice-call-turn-unfinished"
        ariaLabel="Silêncio para fala inacabada (ms)"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, unfinishedSilenceMs: v } })}
      />
    </AudioSection>
  )

  const bargePage = (
    <AudioSection title="Falar por cima da resposta" bare testId="voice-call-barge-settings">
      <NumberRow
        label="Volume ao falar por cima"
        help={`Quando você fala por cima da resposta (por “Abaixar a voz depois de”), a voz do assistente ABAIXA para esta fração do volume (e continua tocando) em vez de parar na hora — uma tosse, um “uhum” ou um barulho não interrompem nada. 0 = mudo; 1 = não abaixa. Padrão ${Math.round(DEFAULT_BARGE_IN.duckGain * 100)} %.`}
        value={Math.round(bargeIn.duckGain * 100)}
        min={0}
        max={100}
        step={5}
        unit="%"
        testId="voice-call-duck-gain"
        ariaLabel="Volume do assistente enquanto você fala por cima (%)"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, duckGain: v / 100 } })}
      />
      <NumberRow
        label="Abaixar a voz depois de"
        help={`Quanto tempo de voz SEGUIDA por cima da resposta (acima do nível de ativação do microfone) até a voz do assistente abaixar. Pausas curtas entre as palavras não zeram a contagem; um silêncio maior, sim — clique, pancada na mesa, tosse curta ou barulho isolado nunca abaixam nada. Padrão ${DEFAULT_BARGE_IN.onsetMs} ms.`}
        value={bargeIn.onsetMs}
        min={BARGE_IN_RANGES.onsetMs.min}
        max={BARGE_IN_RANGES.onsetMs.max}
        step={50}
        unit="ms"
        testId="voice-call-duck-onset"
        ariaLabel="Abaixar a voz depois de (ms de voz seguida)"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, duckOnsetMs: v } })}
      />
      <NumberRow
        label="Interromper depois de falar"
        help={`Se você continuar falando por cima por este tempo (só o tempo com voz conta, desde o começo da fala por cima), o assistente para de falar e a sua fala vira o próximo turno (barge-in). Também interrompe com ${DEFAULT_BARGE_IN.words}+ palavras reconhecidas na transcrição ao vivo (palavras abaixo) ou com um pedido curto de parada (“para”, “espera”, “chega”, “peraí”) — sempre só depois de a voz ter abaixado. Falando antes de ouvir a resposta, o mesmo tempo de fala para o agente que ainda está trabalhando (tools inclusive); sua fala vira uma mensagem nova. Padrão ${DEFAULT_BARGE_IN.voicedMs} ms.`}
        value={bargeIn.voicedMs}
        min={BARGE_IN_RANGES.voicedMs.min}
        max={BARGE_IN_RANGES.voicedMs.max}
        step={50}
        unit="ms"
        testId="voice-call-barge-in-voiced"
        ariaLabel="Interromper depois de falar por cima (ms de voz)"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, bargeInVoicedMs: v } })}
      />
      <NumberRow
        label="Interromper com palavras"
        help={`Palavras reais (“uhum”, “sim”, “tá” não contam) na transcrição ao vivo da sua fala por cima que já interrompem o assistente — precisa das parciais ao vivo ligadas em Transcrição. Padrão ${DEFAULT_BARGE_IN.words}.`}
        value={bargeIn.words}
        min={BARGE_IN_RANGES.words.min}
        max={BARGE_IN_RANGES.words.max}
        step={1}
        testId="voice-call-barge-in-words"
        ariaLabel="Interromper com quantas palavras"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, bargeInWords: v } })}
      />
      <NumberRow
        label="Volume volta depois de"
        help={`Você parou de falar por cima antes de interromper: depois deste silêncio o volume do assistente volta ao normal e o som curto é descartado (não vira turno). Padrão ${DEFAULT_BARGE_IN.restoreMs} ms.`}
        value={bargeIn.restoreMs}
        min={BARGE_IN_RANGES.restoreMs.min}
        max={BARGE_IN_RANGES.restoreMs.max}
        step={50}
        unit="ms"
        testId="voice-call-duck-restore"
        ariaLabel="Volume volta depois de (ms de silêncio)"
        onCommit={(v) => saveCallDefaults({ turn: { ...turn, duckRestoreMs: v } })}
      />
    </AudioSection>
  )

  const fillersPage = (
    <AudioSection title="Preâmbulos" bare testId="voice-acts-settings">
      <ToggleRow
        label="Preâmbulos"
        checked={callDefaults.fillers.enabled}
        onChange={(v) => saveCallDefaults({ fillers: { ...callDefaults.fillers, enabled: v } })}
        help='Preâmbulo curto ("Hum, deixa eu ver aqui.", "Beleza, só um minutinho.") escolhido pelo tipo de pedido, só quando a resposta DEMORA (veja "Espera do preâmbulo"). No máximo 1 por turno; a resposta espera ele terminar. Fala muito curta ("sim", "valeu") não ganha preâmbulo; quando o assistente usa uma ferramenta, a frase de ferramenta ("Vou pesquisar isso.") fica no lugar dele.'
      />
      <NumberRow
        label="Espera do preâmbulo"
        help={`Falar “deixa eu ver…” só se a resposta demorar mais que isto depois da sua fala: se a 1ª frase da resposta (ou a frase de ferramenta) sair antes, o preâmbulo nem toca. 0 = sempre, logo depois da sua fala. Padrão ${DEFAULT_FILLER_DELAY_MS / 1000} s.`}
        value={callDefaults.fillers.delayMs}
        min={FILLER_DELAY_MS_RANGE.min}
        max={FILLER_DELAY_MS_RANGE.max}
        step={100}
        unit="ms"
        testId="voice-call-filler-delay"
        ariaLabel="Espera do preâmbulo (ms)"
        onCommit={(v) => saveCallDefaults({ fillers: { ...callDefaults.fillers, delayMs: v } })}
      />
      {/* `fillers.prompt` ainda não é consumido (a decisão é por regra): campo escondido até ser */}
      {callDefaults.fillers.enabled && (
        <details data-testid="voice-call-fillers-pools" className="group">
          <summary className={DISCLOSURE}>
            <ChevronRight
              aria-hidden
              className="size-3 transition-transform group-open:rotate-90"
            />
            Editar os preâmbulos
          </summary>
          <div className="mt-2 space-y-3">
            {callDefaults.fillers.pool && (
              <div className="flex items-center gap-2 text-[13px] text-subtle">
                <span>Preâmbulos personalizados — gere os clipes de novo depois de editar.</span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="ml-auto"
                  data-testid="voice-call-fillers-reset"
                  onClick={() =>
                    saveCallDefaults({ fillers: { ...callDefaults.fillers, pool: null } })
                  }
                >
                  Restaurar padrão
                </Button>
              </div>
            )}
            <FillerPoolFields
              key={callDefaults.fillers.pool ? 'custom' : 'default'}
              pool={callDefaults.fillers.pool ?? DEFAULT_FILLER_POOL}
              onCommit={(pool) => saveCallDefaults({ fillers: { ...callDefaults.fillers, pool } })}
            />
          </div>
        </details>
      )}
    </AudioSection>
  )

  const dp = callDefaults.delayPhrases
  const tp = callDefaults.toolPhrases
  const root = buildPages(settingsTabShape('audio'), {
    '': {
      help: <AudioHelp />,
      aside: <DeviceChip />,
      render: () => micPage
    },
    dictation: {
      group: 'Microfone',
      description: 'Push-to-talk, nível de ativação e parar por silêncio',
      summary: pttActive
        ? `push-to-talk ${formatHotkeyLabel(input.pttKey!)}`
        : input.silenceStopEnabled && input.silenceStopMs > 0
          ? `para após ${secs(input.silenceStopMs)} de silêncio`
          : 'sem parada por silêncio',
      help: 'Gravação de voz no composer (botão de microfone ou push-to-talk): a fala vira texto no rascunho — o envio é sempre manual. O microfone também vale para a chamada de voz.',
      render: () => dictationPage
    },
    stt: {
      group: 'Modelos',
      title: 'Transcrição (voz → texto)',
      description: 'Modelo que transcreve o ditado e a chamada',
      summary: sttRef ? `${sttRef.model}${where(stt.mode)}` : 'sem modelo',
      help: <SttHelp />,
      render: () => (
        <>
          {saveErrorBox}
          <SttSettingsSection
            bare
            stt={stt}
            language={input.language}
            providers={providers}
            models={models}
            runtime={runtime}
            onCommit={commitStt}
          />
        </>
      )
    },
    tts: {
      group: 'Modelos',
      title: 'Fala (texto → voz)',
      description: 'Modelo e voz que falam as respostas na chamada',
      summary: ttsRef
        ? `${ttsRef.model}${ttsVoice ? ` · ${ttsVoice}` : ''}${where(tts.backend)}`
        : 'sem modelo',
      help: <TtsHelp />,
      render: () => (
        <>
          {saveErrorBox}
          <TtsSettingsSection
            bare
            tts={tts}
            providers={providers}
            models={models}
            runtime={runtime}
            onCommit={commitTts}
          />
        </>
      )
    },
    local: {
      group: 'Modelos',
      description: 'Baixar e remover modelos que rodam no computador (CPU e GPU)',
      summary: (() => {
        const n = models.filter((m) => m.state === 'installed').length
        return n ? `${n} instalado${n === 1 ? '' : 's'}` : 'nenhum instalado'
      })(),
      help: LOCAL_HELP,
      render: () => (
        <div className="space-y-4" data-testid="audio-settings" data-view="local">
          {saveErrorBox}
          <LocalModelsScreen
            stt={stt}
            tts={tts}
            onCommitStt={commitStt}
            onCommitTts={commitTts}
            models={models}
            modelProgress={modelProgress}
            modelError={modelError}
            runtime={runtime}
            onModelAction={runModelAction}
            onDismissModelError={() => setModelError(null)}
          />
        </div>
      )
    },
    call: {
      group: 'Chamada de voz',
      description: 'Padrões da conversa falada — cada persona e chat pode ajustar',
      summary: callDefaults.enabled ? 'disponível' : { text: 'desligada', changed: true },
      help: (
        <>
          <p>
            Conversa falada com o agente (botão de telefone no composer): você fala, o silêncio
            encerra a sua vez, a fala vira mensagem do chat e a resposta é falada. Estes são os
            padrões GLOBAIS — cada persona/chat pode ligar/desligar a chamada e ter modelo, tools e
            prompt próprios (Configurações do chat → Voz).
          </p>
          <p>
            Precisa da transcrição (STT) e da fala (TTS) configuradas; o que faltar é avisado ao
            tentar entrar na chamada.
          </p>
          <p data-testid="voice-call-no-hidden-prompt">
            O app não acrescenta prompt próprio na chamada: o único texto a mais é o “Prompt do modo
            voz” de cada persona/chat (Voz — vazio por padrão) e, com as tags de voz ligadas, a
            instrução delas.
          </p>
        </>
      ),
      render: () => callPage
    },
    'call/turn': {
      group: 'Conversa',
      description: 'Quanto silêncio encerra a sua fala',
      summary: turn.adaptive
        ? 'adaptativo'
        : `${secs(turn.silenceStopMs ?? DEFAULT_TURN_SILENCE_MS)} de silêncio`,
      render: () => turnPage
    },
    'call/barge': {
      group: 'Conversa',
      description: 'Abaixar a voz e interromper quando você fala junto',
      summary: `volume ${Math.round(bargeIn.duckGain * 100)} %`,
      render: () => bargePage
    },
    'call/fillers': {
      group: 'Frases faladas pelo assistente',
      description: '“Hum, deixa eu ver aqui” quando a resposta demora',
      summary: callDefaults.fillers.enabled ? 'ligados' : 'desligados',
      help: 'Frase curta logo depois da sua fala enquanto a resposta não começa ("Hum, deixa eu ver aqui."), decidida por regras simples (sem classificador treinado). Estes são os padrões GLOBAIS — persona/chat podem sobrescrever. A chamada é meia-duplex: nada toca enquanto você fala.',
      render: () => fillersPage
    },
    'call/waiting': {
      group: 'Frases faladas pelo assistente',
      description: '“Só mais um instante” e “obrigado por aguardar”',
      summary: dp?.enabled === false ? 'desligadas' : 'ligadas',
      render: () => (
        <DelayPhrasesSettings
          value={callDefaults.delayPhrases}
          onChange={(delayPhrases) => saveCallDefaults({ delayPhrases })}
        />
      )
    },
    'call/tool-phrases': {
      group: 'Frases faladas pelo assistente',
      description: '“Vou pesquisar isso” quando ele usa uma ferramenta',
      summary: tp?.enabled === false ? 'desligadas' : 'ligadas',
      render: () => (
        <ToolPhrasesSettings
          value={callDefaults.toolPhrases}
          onChange={(toolPhrases) => saveCallDefaults({ toolPhrases })}
        />
      )
    },
    'call/tags': {
      group: 'Frases faladas pelo assistente',
      description: '[risos], [sussurra]… nos modelos de fala que entendem',
      summary: callDefaults.audioTags ? 'ligadas' : 'desligadas',
      render: () => (
        <AudioTagsField
          global
          value={callDefaults.audioTags}
          inherited={callDefaults.audioTags}
          inheritedFrom="Padrão do app"
          prompt={callDefaults.audioTagsPrompt}
          inheritedPrompt={DEFAULT_AUDIO_TAGS_PROMPT}
          onChange={(v) => saveCallDefaults({ audioTags: v ?? false })}
          onPromptChange={(audioTagsPrompt) => saveCallDefaults({ audioTagsPrompt })}
        />
      )
    }
  })!
  return <SettingsPages root={root} />
}

/**
 * Captura da tecla do push-to-talk: mostra a atual e grava a próxima pressionada. Esc cancela SÓ a
 * captura (camada própria na pilha de Esc — o modal de Configurações continua aberto). Tecla que
 * não vale como PTT (`pttHotkeyProblem`: digitaria texto) é recusada com o motivo, e a captura
 * continua esperando.
 */
function KeyCaptureField({
  value,
  onChange
}: {
  value: string | null
  onChange: (v: string) => void
}): React.JSX.Element {
  const [capturing, setCapturing] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  useEscapeLayer(capturing, () => {
    setCapturing(false)
    setProblem(null)
  })
  useEffect(() => {
    if (!capturing) return
    const onKey = (e: KeyboardEvent): void => {
      // Esc é da camada de Esc (fecha só a captura)
      if (e.key === 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      const hotkey = hotkeyFromEvent(e)
      if (!hotkey) return
      const why = pttHotkeyProblem(hotkey)
      if (why) {
        setProblem(`${formatHotkeyLabel(hotkey)}: ${why}`)
        return
      }
      setProblem(null)
      onChange(hotkey)
      setCapturing(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [capturing, onChange])
  return (
    <>
      <Button
        size="sm"
        variant={capturing ? 'primary' : 'secondary'}
        data-testid="ptt-key-capture"
        onClick={() => {
          setProblem(null)
          setCapturing((c) => !c)
        }}
      >
        {capturing ? 'Pressione a tecla… (Esc cancela)' : value ? 'Alterar tecla' : 'Definir tecla'}
      </Button>
      {problem && (
        <span
          role="alert"
          data-testid="ptt-key-problem"
          className="basis-full text-[12px] leading-snug text-warning"
        >
          {problem}
        </span>
      )}
    </>
  )
}
