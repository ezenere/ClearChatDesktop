import { CircleAlert, CircleCheck, Eye, EyeOff, PlugZap } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ProviderTestResult } from '@shared/ipc'
import type { ChatgptLoginStatus } from '@shared/chatgpt'
import {
  AGY_PERSONAL_SETTING,
  isDeviceLoginKind,
  PROVIDER_KIND_LABEL,
  type ProviderKind
} from '@shared/providerKinds'
import { providerFormKinds } from '@shared/providerRules'
import { draftWithBaseUrl, draftWithKind, parseHeaders, type ProviderDraft } from '../lib/provider'
import { cn } from '../lib/format'
import { api } from '../lib/api'
import { useStore } from '../store'
import { Button, IconButton, Label, Switch } from './ui/controls'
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
      <IconButton
        size="xs"
        label={show ? 'Ocultar chave' : 'Mostrar chave'}
        onClick={() => setShow((s) => !s)}
        className="absolute top-1/2 right-1.5 -translate-y-1/2"
      >
        {show ? <EyeOff /> : <Eye />}
      </IconButton>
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
    <div className={cn('alert animate-slide-up', result.ok ? 'alert-success' : 'alert-danger')}>
      {result.ok ? <CircleCheck /> : <CircleAlert />}
      <span className="min-w-0 break-words">
        {result.ok
          ? `${result.detail ?? 'Conexão ok'}${result.modelCount != null ? ` · ${result.modelCount} modelos disponíveis` : ''}`
          : `${result.error || 'Falha na conexão'}${result.detail ? ` (${result.detail})` : ''}`}
      </span>
    </div>
  )
}

const loginErrorText = (e: string): string =>
  /cancelad/i.test(e) ? 'Login cancelado.' : `O login não foi concluído: ${e}`

/**
 * ChatGPT: login deste computador ("Continue with ChatGPT" — o texto que a OpenAI exige). Vale para
 * o provedor salvo e para o novo (no id gerado pelo formulário — ver `useNewProviderId`).
 */
function ChatgptLogin({
  providerId,
  onStatus
}: {
  providerId: string
  onStatus?: (s: ChatgptLoginStatus | null) => void
}): React.JSX.Element {
  const [status, setStatus] = useState<ChatgptLoginStatus | null>(null)
  const [busy, setBusy] = useState<'login' | 'logout' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  // o formulário precisa saber se entrou (o Adicionar do ChatGPT novo espera o login)
  useEffect(() => onStatus?.(status), [status, onStatus])
  useEffect(() => {
    let alive = true
    void api.chatgpt.status(providerId).then((s) => alive && setStatus(s))
    return () => {
      alive = false
      void api.chatgpt.cancelLogin(providerId)
    }
  }, [providerId])
  const login = async (): Promise<void> => {
    setBusy('login')
    setError(null)
    setNote(null)
    const r = await api.chatgpt.login(providerId)
    setBusy(null)
    if (!r.ok) setError(loginErrorText(r.error))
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
          <span className="text-[13px] text-muted" data-testid="chatgpt-login-status">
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
              data-testid="chatgpt-login-cancel"
              onClick={() => void api.chatgpt.cancelLogin(providerId)}
            >
              Cancelar
            </Button>
          ) : status?.expired ? (
            <span className="text-[13px] text-warning">O login venceu — entre de novo.</span>
          ) : null}
        </div>
      )}
      {busy === 'login' && (
        <p className="text-[13px] text-subtle">Conclua o login no navegador que abriu.</p>
      )}
      {error && (
        <div data-testid="chatgpt-login-error">
          <TestResult result={{ ok: false, error }} />
        </div>
      )}
      {note && <p className="text-[13px] text-subtle">{note}</p>}
    </div>
  )
}

export function ProviderFields({
  draft,
  onChange,
  showHeaders = true,
  autoFocusKey,
  providerId,
  onChatgptStatus
}: {
  draft: ProviderDraft
  onChange: (d: ProviderDraft) => void
  showHeaders?: boolean
  autoFocusKey?: boolean
  /**
   * Id do provedor: o salvo ou, no novo, o gerado pelo formulário (`useNewProviderId`) — o login
   * do ChatGPT é por provedor e acontece no próprio formulário, antes de salvar.
   */
  providerId: string
  /** Estado do login do ChatGPT (null = tipo não é ChatGPT ou ainda carregando). */
  onChatgptStatus?: (s: ChatgptLoginStatus | null) => void
}): React.JSX.Element {
  const headersErr = typeof parseHeaders(draft.headersText) === 'string'
  // Claude Code e Antigravity: um de cada (o CLI do computador é um só) — o tipo de um motor que
  // outro provedor já usa não aparece; o atual sempre fica
  const providers = useStore((s) => s.providers)
  const kinds = providerFormKinds(providers, draft.kind, providerId)
  // o tipo vem primeiro: ele decide quais campos aparecem (e o nome padrão)
  return (
    <div className="space-y-4">
      <div data-testid="provider-kind-field">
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
          label="Tipo / API"
          options={kinds.map((k) => ({
            value: k,
            label: PROVIDER_KIND_LABEL[k],
            description: KIND_DESCRIPTION[k]
          }))}
          onChange={(k) => onChange(draftWithKind(draft, k))}
        />
      </div>
      <div data-testid="provider-name-field">
        <Label>Nome</Label>
        <input
          className="field"
          aria-label="Nome"
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
      </div>
      {draft.kind === 'antigravity' && <AgyPersonalRisk />}
      {draft.kind === 'chatgpt' && (
        <ChatgptLogin providerId={providerId} onStatus={onChatgptStatus} />
      )}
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
                  headersErr && 'border-danger hover:border-danger'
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
      variant="ghost"
      loading={testing}
      icon={<PlugZap className="size-3.5" />}
      onClick={onClick}
    >
      Testar conexão
    </Button>
  )
}
