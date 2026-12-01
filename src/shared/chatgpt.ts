// ChatGPT (assinatura) — constantes e partes puras do login oficial "Sign in with ChatGPT" para apps
// locais (developers.openai.com/siwc/token-sharing-open-source, conferido em 2026-12-01) e da
// Responses API com o token do plano. O login e a chamada ficam no main (chatgpt/auth.ts,
// agent/adapters/responses.ts); aqui só o que o renderer e os testes também usam.
import type { ModelInfo, ReasoningEffort } from './types'

export const CHATGPT_ISSUER = 'https://auth.openai.com'
export const CHATGPT_AUTHORIZE_PATH = '/api/accounts/authorize'
export const CHATGPT_TOKEN_PATH = '/api/accounts/oauth/token'
export const CHATGPT_RESOURCE = 'https://api.openai.com/v1'
/** Escopo que autoriza usar o plano (um id_token válido sozinho não basta). */
export const CHATGPT_DIRECT_SCOPE = 'chatgpt.tokens.use.direct'
export const CHATGPT_SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_DIRECT_SCOPE}`
/** Cliente do 1º login (registro dinâmico); o emitido (`oaiapp_…`) vale dali em diante. */
export const CHATGPT_DYNAMIC_CLIENT = 'dynamic_agent_client'
/** Nome sugerido na tela de consentimento da OpenAI (o usuário pode trocar lá). */
export const CHATGPT_AGENT_NAME = 'ClearChat'
/** Caminho do callback em 127.0.0.1 (o esquema, o host e o caminho não podem mudar entre logins). */
export const CHATGPT_CALLBACK_PATH = '/auth/callback'
/**
 * Namespace das tools na Responses API (a rota do plano exige tools agrupadas). Nome neutro: o
 * modelo vê `tools`.
 */
export const CHATGPT_NAMESPACE = 'tools'

/** Estado do login deste computador num provedor ChatGPT (o que o renderer mostra). */
export interface ChatgptLoginStatus {
  loggedIn: boolean
  email?: string
  /** O login existe, mas a renovação falhou de vez — precisa entrar de novo. */
  expired?: boolean
}

/** Erros da rota do plano (página "Errors and recovery") → texto pt-BR. */
export function chatgptErrorText(
  code: string | undefined,
  message?: string,
  param?: string
): string {
  const detail = message ? ` (${message})` : ''
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return 'Limite de uso da assinatura ChatGPT atingido. Veja o uso no ChatGPT (Configurações → Uso) e, enquanto isso, troque de modelo neste chat.'
    case 'subscription_sharing_user_not_eligible':
      return `Esta conta ou workspace do ChatGPT não pode usar o plano por aqui${detail}.`
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return `O ChatGPT não conseguiu conferir o uso da assinatura agora — tente de novo em instantes${detail}.`
    case 'subscription_sharing_unsupported_capability':
      return `A assinatura ChatGPT não aceita algo deste pedido${param ? ` (${param})` : ''}${detail}.`
    case 'subscription_sharing_route_not_supported':
      return `Rota não suportada pela assinatura ChatGPT${detail}.`
    case 'subscription_sharing_invalid_user':
      return `O ChatGPT não validou a sua conta${detail}. Se continuar, entre de novo em Configurações → Provedores.`
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return `O login do ChatGPT não autoriza esta operação${detail}.`
    default:
      return `ChatGPT: ${message || code || 'erro desconhecido'}`
  }
}

const isEffort = (v: unknown): v is ReasoningEffort =>
  typeof v === 'string' && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v)

/**
 * `GET {api}/models` com o token do plano → os modelos com `visibility: "list"`, na ordem do
 * servidor (`slug` vai como `model`; `display_name` é o nome). Campos além desses são lidos só se
 * vierem (esforços, janela, modalidades).
 */
export function parseChatgptModels(json: unknown): ModelInfo[] {
  const list = (json as { models?: unknown })?.models
  if (!Array.isArray(list)) return []
  const out: ModelInfo[] = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, unknown>
    if (m.visibility !== 'list' || typeof m.slug !== 'string' || !m.slug) continue
    const levels = Array.isArray(m.supported_reasoning_levels)
      ? (m.supported_reasoning_levels as unknown[])
          .map((l) => (l && typeof l === 'object' ? (l as { effort?: unknown }).effort : l))
          .filter(isEffort)
      : []
    const ctx =
      typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : undefined
    const modalities = Array.isArray(m.input_modalities)
      ? (m.input_modalities as unknown[]).filter((x): x is string => typeof x === 'string')
      : undefined
    out.push({
      id: m.slug,
      name: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
      ...(ctx ? { contextLength: ctx } : {}),
      supportsTools: true,
      ...(modalities?.length ? { inputModalities: modalities } : {}),
      ...(levels.length ? { supportedParams: ['reasoning_effort'] } : {}),
      ...(levels.length
        ? {
            reasoning: {
              efforts: levels,
              ...(isEffort(m.default_reasoning_level)
                ? { defaultEffort: m.default_reasoning_level }
                : {})
            }
          }
        : {})
    })
  }
  return out
}
