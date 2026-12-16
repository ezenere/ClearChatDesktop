// Adaptadores 'openai' (genérico) e 'openrouter': transporte OpenAI-compatible
// (POST {baseUrl}/chat/completions, Authorization: Bearer). O body é montado em request.ts.
import type { Provider } from '@shared/types'

/**
 * Headers: Content-Type, Authorization, assinatura de app (HTTP-Referer/X-Title, qualquer provider)
 * e por último provider.headers (sobrescrevem).
 */
export function buildHeaders(
  provider: Pick<Provider, 'apiKey' | 'headers'>,
  appSignature: Record<string, string> = {}
): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  if (provider.apiKey) h['Authorization'] = `Bearer ${provider.apiKey}`
  Object.assign(h, appSignature)
  for (const [k, v] of Object.entries(provider.headers ?? {})) {
    if (typeof v === 'string') h[k] = v
  }
  return h
}

export function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`
}

/**
 * Sessão do OpenRouter (SYNC: nada; roteamento + telemetria): `session_id` agrupa as chamadas do
 * mesmo chat nas Sessões do dashboard e fixa a rota no provedor que tem o cache quente desde a
 * primeira chamada. Sem ele, o OpenRouter deriva a sessão do hash das primeiras mensagens — muda
 * quando o prefixo muda (compactação, tools novas) e a rota pode cair num provedor frio.
 *
 * A chave de rota é SÓ a sessão (não inclui o modelo): chamadas de modelos diferentes com o mesmo
 * `session_id` ficam presas ao mesmo provedor. Por isso o id é `<session>:<model>:<type>` — cada
 * modelo (e cada tipo de chamada) tem sua rota, e o dashboard agrupa por prefixo de chat.
 * `type`: 'chat' (turno normal), 'judge', 'title', 'capture'.
 */
export function openRouterSessionId(
  sessionId: string | undefined,
  model?: string,
  type: 'chat' | 'judge' | 'title' | 'capture' = 'chat'
): string | undefined {
  const s = sessionId?.trim()
  if (!s) return undefined
  const m = model?.trim() || 'unknown'
  const id = `${s}:${m}:${type}`
  return id.length <= 256 ? id : undefined
}
