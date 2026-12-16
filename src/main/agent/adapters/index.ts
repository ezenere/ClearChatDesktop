// Adaptadores por tipo de provider (ver SPEC.md → "Adaptadores de provider").
// Cada adaptador define o TRANSPORTE: endpoint de chat, headers e headers do /models. O body é
// montado por buildRequest (request.ts: OpenAI-compatible ou buildAnthropicBody), o parse do
// stream por streamChat (llm.ts, despachando por BuiltRequest.kind) e o /models por providers.ts.
import { ENGINE_URL, providerKind, type EngineKind, type ProviderKind } from '@shared/providerKinds'
import type { Provider } from '@shared/types'
import { anthropicHeaders, messagesUrl } from './anthropic'
import { buildHeaders, chatCompletionsUrl } from './openai'
import { responsesUrl } from './responses'

export { openRouterSessionId } from './openai'

export interface ProviderAdapter {
  kind: ProviderKind
  /** URL do endpoint de chat (streaming). */
  chatUrl(baseUrl: string): string
  /** Headers da chamada de chat (auth + assinatura de app + provider.headers). */
  headers(
    provider: Pick<Provider, 'apiKey' | 'headers'>,
    signature?: Record<string, string>
  ): Record<string, string>
  /** Headers de GETs (/models, /key): sem content-type. */
  getHeaders(provider: Pick<Provider, 'apiKey' | 'headers'>): Record<string, string>
}

const withoutContentType = (h: Record<string, string>): Record<string, string> => {
  const out = { ...h }
  for (const k of Object.keys(out)) if (k.toLowerCase() === 'content-type') delete out[k]
  return out
}

const openaiLike = (kind: ProviderKind): ProviderAdapter => ({
  kind,
  chatUrl: chatCompletionsUrl,
  headers: buildHeaders,
  getHeaders: (p) => withoutContentType(buildHeaders(p))
})

/** Motores de assinatura: nada de HTTP — o turno vai pelo CLI (engines/). */
const engine = (kind: EngineKind): ProviderAdapter => ({
  kind,
  chatUrl: () => ENGINE_URL[kind],
  headers: () => ({}),
  getHeaders: () => ({})
})

const ADAPTERS: Record<ProviderKind, ProviderAdapter> = {
  openai: openaiLike('openai'),
  openrouter: openaiLike('openrouter'),
  anthropic: {
    kind: 'anthropic',
    chatUrl: messagesUrl,
    headers: anthropicHeaders,
    getHeaders: (p) => withoutContentType(anthropicHeaders(p))
  },
  // provedor só de VOZ (TTS/STT — `voice/elevenlabs*.ts`): nunca serve de chat; os headers servem
  // para os GETs da API dela (`xi-api-key`)
  elevenlabs: {
    kind: 'elevenlabs',
    chatUrl: () => {
      throw new Error(
        'A ElevenLabs é um provedor de voz (fala/transcrição), não de chat — escolha outro provedor para o modelo.'
      )
    },
    headers: (p) => elevenLabsAuthHeaders(p),
    getHeaders: (p) => elevenLabsAuthHeaders(p)
  },
  'claude-code': engine('claude-code'),
  antigravity: engine('antigravity'),
  // assinatura ChatGPT: Responses API com o token do login deste computador (entra no envio —
  // llm.ts); o /models também vai com ele (providers.ts)
  chatgpt: {
    kind: 'chatgpt',
    chatUrl: responsesUrl,
    headers: () => ({ 'Content-Type': 'application/json' }),
    getHeaders: () => ({})
  }
}

function elevenLabsAuthHeaders(p: Pick<Provider, 'apiKey' | 'headers'>): Record<string, string> {
  const h: Record<string, string> = { ...(p.headers ?? {}) }
  if (p.apiKey) h['xi-api-key'] = p.apiKey
  return h
}

export function adapterFor(
  p: ProviderKind | (Pick<Provider, 'baseUrl'> & { kind?: unknown })
): ProviderAdapter {
  return ADAPTERS[typeof p === 'string' ? p : providerKind(p)]
}

export { buildHeaders, chatCompletionsUrl }
