import { CircleAlert, CircleCheck, Eye, EyeOff, PlugZap } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ProviderTestResult } from '@shared/ipc'
import type { ChatgptLoginStatus } from '@shared/chatgpt'
import {
  AGY_PERSONAL_SETTING,
  isDeviceLoginKind,
  PROVIDER_KIND_LABEL,
  PROVIDER_KINDS,
  type ProviderKind
} from '@shared/providerKinds'
import { draftWithBaseUrl, draftWithKind, parseHeaders, type ProviderDraft } from '../lib/provider'
import { cn } from '../lib/format'
import { api } from '../lib/api'
import { Button, Label, Switch } from './ui/controls'
import { Select } from './ui/Select'
import { ApiInfo, C } from './ui/Tooltip'

const KIND_DESCRIPTION: Record<ProviderKind, string> = {
  openai: 'Qualquer API compatível com /chat/completions da OpenAI',
  openrouter: 'OpenAI-compatible + extras (custo, reasoning, cache, PDF em qualquer modelo)',
  anthropic: 'POST /messages nativo: PDF, prompt caching, x-api-key',
  elevenlabs:
    'Só voz: fala (TTS, WebSocket em streaming na chamada) — não aparece nos modelos de chat',
  'claude-code': 'Sua assinatura Claude (Pro/Max) pelo Claude Code instalado neste computador',
  antigravity: 'Sua conta Google pelo Antigravity CLI instalado neste computador',
  chatgpt: 'Sua assinatura ChatGPT pelo login oficial “Sign in with ChatGPT” neste computador'
}

/** Tipos oferecidos no formulário. */
const FORM_KINDS: ProviderKind[] = [...PROVIDER_KINDS]

function EngineHelp({ kind }: { kind: ProviderKind }): React.JSX.Element | null {
  if (kind === 'chatgpt')
    return (
      <>
        <p>
          Usa a cota da sua assinatura ChatGPT pelo login oficial da OpenAI para apps locais (“Sign
          in with ChatGPT”), sem chave de API. O login é deste computador: os tokens ficam cifrados
          aqui e nunca sincronizam.
        </p>
        <p>
          O turno é do ClearChat, como numa API: vão o system prompt, as tools (com a aprovação de
          sempre) e o histórico do chat inteiro em <C>POST https://api.openai.com/v1/responses</C> (
          <C>store: false</C>). A rota do plano não aceita temperatura, máximo de tokens e afins (o
          “Ver request” mostra o que foi omitido).
        </p>
        <p>Só no computador, por enquanto (o celular mostra os chats, mas o turno roda aqui).</p>
      </>
    )
  if (kind === 'antigravity')
    return (
      <>
        <p>
          O ClearChat roda cada turno pelo <C>agy</C> oficial deste computador (Antigravity CLI),
          logado com a sua conta Google — a cota é a da conta, sem chave de API. Instale o CLI e
          faça o login no terminal (<C>agy</C>); o app nunca lê o seu login.
        </p>
        <p>
          Vai o system prompt do ClearChat (num agente próprio, sem as partes padrão nem tools do
          agy) e as tools do ClearChat por uma ponte MCP local, com a aprovação de sempre. Quando
          outro modelo respondeu antes, o ClearChat monta uma conversa do agy com o histórico. Ao
          subir, o processo faz uma chamada curta de aquecimento (sem ela o 1º turno sai sem as
          tools).
        </p>
        <p>
          Gemini Enterprise: valem os termos que a empresa assinou. Conta pessoal: o Google diz que
          usar o agy dentro de outro app “não é suportado” nos planos de consumidor e pode suspender
          a conta — por isso só roda com o aceite abaixo.
        </p>
      </>
    )
  if (kind !== 'claude-code') return null
  return (
    <>
      <p>
        O ClearChat roda cada turno pelo <C>claude</C> oficial deste computador, logado com a sua
        conta Claude — a cota é a da assinatura, sem chave de API. Instale o Claude Code e faça o
        login no terminal (<C>claude</C>); o app nunca lê o seu login.
      </p>
      <p>
        Vai só o que o ClearChat manda: o system prompt dele, as tools dele (por uma ponte MCP
        local, com a aprovação de sempre) e o histórico do chat — importado na sessão do Claude Code
        quando outro modelo respondeu antes. Sem tools nativas, CLAUDE.md ou configurações suas do
        Claude Code. O “Ver request” mostra o que vai e a linha fixa que o Claude Code acrescenta.
      </p>
      <p>
        Uso pessoal: a Anthropic não permite oferecer o login Claude a outras pessoas por um app. Só
        no computador (o celular mostra os chats, mas o turno roda aqui).
      </p>
    </>
  )
}

function BaseUrlHelp({ kind }: { kind: ProviderKind }): React.JSX.Element {
  if (kind === 'elevenlabs')
    return (
      <p>
        ElevenLabs direta (provedor de <b>voz</b>, não de chat): a fala vai para{' '}
        <C>
          POST {'{baseUrl}'}/v1/text-to-speech/{'{voice_id}'}
        </C>{' '}
        (clipes e “Testar voz”) e, na chamada de voz, para o WebSocket{' '}
        <C>/v1/text-to-speech/{'{voice_id}'}/multi-stream-input</C> (o texto da resposta entra em
        streaming). Base padrão <C>https://api.elevenlabs.io</C>. O “Testar conexão” lista{' '}
        <C>GET {'{baseUrl}'}/v1/models</C>. Para usar, escolha este provedor em Configurações →
        Áudio → Fala.
      </p>
    )
  if (kind === 'anthropic')
    return (
      <p>
        API nativa da Anthropic: as requests vão para <C>POST {'{baseUrl}'}/messages</C> (streaming
        SSE, headers <C>x-api-key</C> e <C>anthropic-version</C>), com suporte a PDF (bloco{' '}
        <C>document</C>) e prompt caching (<C>cache_control</C>). A lista de modelos vem de{' '}
        <C>GET {'{baseUrl}'}/models</C>.
      </p>
    )
  if (kind === 'openrouter')
    return (
      <p>
        As requests vão para <C>POST {'{baseUrl}'}/chat/completions</C> (streaming SSE) com os
        extras do OpenRouter (<C>usage.include</C>, <C>reasoning</C>, <C>cache_control</C>, PDF via
        file-parser) e a lista de modelos (com modalidades e preços) vem de{' '}
        <C>GET {'{baseUrl}'}/models</C>.
      </p>
    )
  return (
    <p>
      As requests vão para <C>POST {'{baseUrl}'}/chat/completions</C> (streaming SSE) e a lista de
      modelos vem de <C>GET {'{baseUrl}'}/models</C>.
    </p>
  )
}

/** Aceite do risco da conta Google pessoal no Antigravity (setting LOCAL deste computador). */
function AgyPersonalRisk(): React.JSX.Element {
  const [on, setOn] = useState<boolean | null>(null)
  useEffect(() => {
    let alive = true
    void api.settings
      .get<boolean>(AGY_PERSONAL_SETTING)
      .then((v) => alive && setOn(v === true))
      .catch(() => alive && setOn(false))
    return () => {
      alive = false
    }
  }, [])
  return (
    <div className="flex items-center justify-between gap-3">
      <Label
        info={
          <ApiInfo title="Conta pessoal">
            <p>
              Com uma conta Google pessoal (grátis, AI Pro ou Ultra), o Google trata o uso do agy
              por outro app como fora dos termos e pode suspender a conta Google. Com Gemini
              Enterprise não precisa disto. Vale só neste computador.
            </p>
          </ApiInfo>
        }
      >
        Conta pessoal: por minha conta e risco
      </Label>
      <Switch
        checked={!!on}
        disabled={on === null}
        label="Conta pessoal: por minha conta e risco"
        testId="agy-personal-risk"
        onChange={(v) => {
          setOn(v)
          void api.settings.set(AGY_PERSONAL_SETTING, v ? true : null)
        }}
      />
    </div>
  )
}

export function SecretInput({
  value,
  onChange,
  placeholder,
  autoFocus
}: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  autoFocus?: boolean
}): React.JSX.Element {
  const [show, setShow] = useState(false)
  return (
    <div className="relative">
      <input
        type={show ? 'text' : 'password'}
        value={value}
        autoFocus={autoFocus}
        spellCheck={false}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="field pr-9 font-mono text-[12.5px]"
      />
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? 'Ocultar chave' : 'Mostrar chave'}
        className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-md p-1.5 text-subtle hover:bg-hover hover:text-fg"
      >
        {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
      </button>
    </div>
  )
}

export function TestResult({
  result
}: {
  result: ProviderTestResult | null
}): React.JSX.Element | null {
  if (!result) return null
  return (
    <div
      className={cn(
        'flex animate-slide-up items-start gap-2 rounded-lg border px-3 py-2 text-xs',
        result.ok
          ? 'border-success/20 bg-success/[0.06] text-success'
          : 'border-danger/25 bg-danger/[0.06] text-danger'
      )}
    >
      {result.ok ? (
        <CircleCheck className="mt-px size-3.5 shrink-0" />
      ) : (
        <CircleAlert className="mt-px size-3.5 shrink-0" />
      )}
      <span className="min-w-0 break-words">
        {result.ok
          ? `${result.detail ?? 'Conexão ok'}${result.modelCount != null ? ` · ${result.modelCount} modelos disponíveis` : ''}`
          : `${result.error || 'Falha na conexão'}${result.detail ? ` (${result.detail})` : ''}`}
      </span>
    </div>
  )
}

/** ChatGPT: login deste computador ("Continue with ChatGPT" — o texto que a OpenAI exige). */
function ChatgptLogin({ providerId }: { providerId?: string }): React.JSX.Element {
  const [status, setStatus] = useState<ChatgptLoginStatus | null>(null)
  const [busy, setBusy] = useState<'login' | 'logout' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  useEffect(() => {
    if (!providerId) return
    let alive = true
    void api.chatgpt.status(providerId).then((s) => alive && setStatus(s))
    return () => {
      alive = false
      void api.chatgpt.cancelLogin(providerId)
    }
  }, [providerId])
  if (!providerId)
    return (
      <p className="text-xs text-muted" data-testid="chatgpt-login-hint">
        Adicione o provedor; depois, em Editar, entre com a sua conta do ChatGPT.
      </p>
    )
  const login = async (): Promise<void> => {
    setBusy('login')
    setError(null)
    setNote(null)
    const r = await api.chatgpt.login(providerId)
    setBusy(null)
    if (!r.ok) setError(r.error)
    setStatus(await api.chatgpt.status(providerId))
  }
  const logout = async (): Promise<void> => {
    setBusy('logout')
    setError(null)
    const r = await api.chatgpt.logout(providerId)
    setBusy(null)
    setNote(
      r.revoked
        ? null
        : 'Saiu deste computador, mas a revogação no ChatGPT não foi confirmada — desconecte o app nas configurações do ChatGPT, se quiser.'
    )
    setStatus(await api.chatgpt.status(providerId))
  }
  return (
    <div className="space-y-2" data-testid="chatgpt-login">
      {status?.loggedIn ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-xs text-muted" data-testid="chatgpt-login-status">
            Conectado
            {status.email ? (
              <>
                {' '}
                como <b className="text-fg">{status.email}</b>
              </>
            ) : null}
          </span>
          <Button
            size="sm"
            variant="ghost"
            loading={busy === 'logout'}
            onClick={() => void logout()}
          >
            Sair
          </Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Button
            variant="primary"
            loading={busy === 'login'}
            onClick={() => void login()}
            data-testid="chatgpt-login-button"
          >
            Continue with ChatGPT
          </Button>
          {busy === 'login' ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void api.chatgpt.cancelLogin(providerId)}
            >
              Cancelar
            </Button>
          ) : status?.expired ? (
            <span className="text-xs text-warning">O login venceu — entre de novo.</span>
          ) : null}
        </div>
      )}
      {busy === 'login' && (
        <p className="text-xs text-muted">Conclua o login no navegador que abriu.</p>
      )}
      {error && <TestResult result={{ ok: false, error }} />}
      {note && <p className="text-xs text-muted">{note}</p>}
    </div>
  )
}

export function ProviderFields({
  draft,
  onChange,
  showHeaders = true,
  autoFocusKey,
  providerId
}: {
  draft: ProviderDraft
  onChange: (d: ProviderDraft) => void
  showHeaders?: boolean
  autoFocusKey?: boolean
  /** Provedor já salvo (o login do ChatGPT é por provedor). */
  providerId?: string
}): React.JSX.Element {
  const headersErr = typeof parseHeaders(draft.headersText) === 'string'
  return (
    <div className="space-y-4">
      <div>
        <Label>Nome</Label>
        <input
          className="field"
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
      </div>
      <div>
        <Label
          info={
            <ApiInfo title="Tipo / API">
              <p>
                Define o adaptador usado para falar com o provedor (formato da request, headers e
                recursos como PDF e cache).
              </p>
              <EngineHelp kind={draft.kind} />
            </ApiInfo>
          }
        >
          Tipo / API
        </Label>
        <Select<ProviderKind>
          value={draft.kind}
          options={(FORM_KINDS.includes(draft.kind) ? FORM_KINDS : [...FORM_KINDS, draft.kind]).map(
            (k) => ({
              value: k,
              label: PROVIDER_KIND_LABEL[k],
              description: KIND_DESCRIPTION[k]
            })
          )}
          onChange={(k) => onChange(draftWithKind(draft, k))}
        />
      </div>
      {draft.kind === 'antigravity' && <AgyPersonalRisk />}
      {draft.kind === 'chatgpt' && <ChatgptLogin providerId={providerId} />}
      {!isDeviceLoginKind(draft.kind) && (
        <>
          <div>
            <Label
              info={
                <ApiInfo title="Base URL">
                  <BaseUrlHelp kind={draft.kind} />
                </ApiInfo>
              }
            >
              Base URL
            </Label>
            <input
              className="field font-mono text-[12.5px]"
              spellCheck={false}
              value={draft.baseUrl}
              onChange={(e) => onChange(draftWithBaseUrl(draft, e.target.value))}
            />
          </div>
          <div>
            <Label
              info={
                <ApiInfo title="API key">
                  <p>
                    Enviada no header{' '}
                    {draft.kind === 'anthropic' ? (
                      <C>x-api-key: {'<chave>'}</C>
                    ) : draft.kind === 'elevenlabs' ? (
                      <C>xi-api-key: {'<chave>'}</C>
                    ) : (
                      <C>Authorization: Bearer {'<chave>'}</C>
                    )}{' '}
                    de cada request. Fica salva apenas no banco local; nos previews de request
                    aparece mascarada.
                  </p>
                </ApiInfo>
              }
            >
              API key
            </Label>
            <SecretInput
              value={draft.apiKey}
              autoFocus={autoFocusKey}
              placeholder={
                draft.kind === 'anthropic'
                  ? 'sk-ant-…'
                  : draft.kind === 'elevenlabs'
                    ? 'sk_…'
                    : 'sk-…'
              }
              onChange={(apiKey) => onChange({ ...draft, apiKey })}
            />
          </div>
          {showHeaders && (
            <div>
              <Label
                info={
                  <ApiInfo title="Headers extras">
                    <p>
                      Objeto JSON de strings mesclado aos headers HTTP de todas as requests deste
                      provedor (depois dos headers de autenticação e <C>Content-Type</C>).
                    </p>
                  </ApiInfo>
                }
                hint={headersErr ? <span className="text-danger">JSON inválido</span> : 'opcional'}
              >
                Headers extras
              </Label>
              <textarea
                className={cn(
                  'field min-h-[64px] font-mono text-[12px]',
                  headersErr && 'border-danger/50'
                )}
                spellCheck={false}
                placeholder='{ "X-Custom": "valor" }'
                value={draft.headersText}
                onChange={(e) => onChange({ ...draft, headersText: e.target.value })}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function TestButton({
  testing,
  onClick
}: {
  testing: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <Button
      variant="secondary"
      loading={testing}
      icon={<PlugZap className="size-3.5" />}
      onClick={onClick}
    >
      Testar conexão
    </Button>
  )
}
