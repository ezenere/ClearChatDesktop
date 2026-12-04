// Tipos de provider (adaptadores). Ver SPEC.md → "Adaptadores de provider".
// - 'openai'     → OpenAI-compatible genérico: POST {baseUrl}/chat/completions, GET {baseUrl}/models.
// - 'openrouter' → OpenAI-compatible + extras do OpenRouter (usage.include, reasoning, cache_control,
//                   input_modalities no /models, file-parser de PDF para qualquer modelo, /key).
// - 'anthropic'  → API nativa da Anthropic: POST {baseUrl}/messages (x-api-key + anthropic-version),
//                   GET {baseUrl}/models (capabilities.image_input / pdf_input). PDF via bloco `document`.
// - 'elevenlabs' → provedor de VOZ (não é de chat): ElevenLabs direta — TTS REST/WebSocket
//                   (`/v1/text-to-speech/…`), header `xi-api-key`, "Testar conexão" = GET /v1/models.
//                   Não aparece nos seletores de modelo de chat (`isChatProvider`).
// - 'claude-code' / 'antigravity' → MOTORES de assinatura (protocolo 1.19.0, plano-assinaturas.md):
//                   o app dirige o CLI oficial instalado e logado pelo usuário neste computador
//                   (`claude`, `agy`) — sem URL nem chave; as tools do ClearChat vão por uma ponte
//                   MCP local. Só no desktop (o celular mostra "roda só no computador").
// - 'chatgpt'    → assinatura ChatGPT pelo login oficial "Sign in with ChatGPT" para apps locais
//                   (protocolo 1.19.0): OAuth com PKCE neste computador (o login nunca sincroniza) e
//                   POST {baseUrl}/responses (Responses API, store:false) — o loop é o do ClearChat,
//                   como numa API. Só no desktop por enquanto (o callback do login é em 127.0.0.1).
import type { Provider } from './types'

export const PROVIDER_KINDS = [
  'openai',
  'openrouter',
  'anthropic',
  'elevenlabs',
  'claude-code',
  'antigravity',
  'chatgpt'
] as const
export type ProviderKind = (typeof PROVIDER_KINDS)[number]

/** Motores de assinatura: CLI oficial no computador, sem URL/chave. */
export const ENGINE_KINDS = ['claude-code', 'antigravity'] as const
export type EngineKind = (typeof ENGINE_KINDS)[number]
export const isEngineKind = (k: unknown): k is EngineKind =>
  typeof k === 'string' && (ENGINE_KINDS as readonly string[]).includes(k)

/**
 * Assinaturas com login NESTE computador (motores e ChatGPT): sem chave nem URL no cadastro, o
 * login nunca sincroniza e, por enquanto, só o desktop roda.
 */
export const DEVICE_LOGIN_KINDS = [...ENGINE_KINDS, 'chatgpt'] as const
export type DeviceLoginKind = (typeof DEVICE_LOGIN_KINDS)[number]
export const isDeviceLoginKind = (k: unknown): k is DeviceLoginKind =>
  typeof k === 'string' && (DEVICE_LOGIN_KINDS as readonly string[]).includes(k)

/**
 * Cache (`cache_control`) e body extra do chat valem neste tipo? Não nas assinaturas com login no
 * computador: os motores rodam pelo CLI (o cache é dele e não há body HTTP) e a rota do ChatGPT
 * aceita só os campos dela — o request.ts omite os dois com nota.
 */
export const acceptsRequestExtras = (k: ProviderKind): boolean => !isDeviceLoginKind(k)

/** Formato Messages API da Anthropic (a nativa e o motor Claude Code, que recebe o mesmo formato). */
export const usesMessagesFormat = (k: ProviderKind): boolean =>
  k === 'anthropic' || k === 'claude-code'

export const PROVIDER_KIND_LABEL: Record<ProviderKind, string> = {
  openai: 'OpenAI-compatible (genérico)',
  openrouter: 'OpenRouter',
  anthropic: 'Anthropic (API nativa)',
  elevenlabs: 'ElevenLabs (voz)',
  'claude-code': 'Claude Code (assinatura)',
  antigravity: 'Antigravity (assinatura Google)',
  chatgpt: 'ChatGPT (assinatura)'
}

/** Aceite do risco da conta Google pessoal no Antigravity (setting LOCAL do dispositivo). */
export const AGY_PERSONAL_SETTING = 'engineAntigravityPersonalRisk'

/** Num aparelho sem o CLI/login (o celular): a assinatura não roda aqui. */
export const engineElsewhereText = (k: DeviceLoginKind): string =>
  k === 'chatgpt'
    ? 'O ChatGPT (assinatura) roda só no computador onde você entrou com a sua conta — envie por lá ou troque de modelo neste chat.'
    : `${k === 'claude-code' ? 'O Claude Code (assinatura)' : 'O Antigravity (assinatura Google)'} roda só no computador onde o ${k === 'claude-code' ? '`claude`' : '`agy`'} está instalado e logado — envie por lá ou troque de modelo neste chat.`

/** URL "simbólica" dos motores (não é chamada — aparece no "Ver request"). */
export const ENGINE_URL: Record<EngineKind, string> = {
  'claude-code': 'claude-code://local',
  antigravity: 'antigravity://local'
}

export const PROVIDER_KIND_DEFAULT_URL: Record<ProviderKind, string> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  anthropic: 'https://api.anthropic.com/v1',
  elevenlabs: 'https://api.elevenlabs.io',
  'claude-code': ENGINE_URL['claude-code'],
  antigravity: ENGINE_URL.antigravity,
  chatgpt: 'https://api.openai.com/v1'
}

/** O que cada tipo serve: chat (LLM) e/ou voz (TTS/STT). */
export type ProviderCapability = 'chat' | 'tts' | 'stt'
export const PROVIDER_KIND_CAPABILITIES: Record<ProviderKind, readonly ProviderCapability[]> = {
  openai: ['chat', 'tts', 'stt'],
  openrouter: ['chat', 'tts', 'stt'],
  anthropic: ['chat'],
  elevenlabs: ['tts'], // STT (Scribe) direto ainda não implementado
  'claude-code': ['chat'],
  antigravity: ['chat'],
  chatgpt: ['chat']
}

/** O tipo serve como provedor de chat (aparece nos seletores de modelo)? */
export const isChatProviderKind = (kind: ProviderKind): boolean =>
  PROVIDER_KIND_CAPABILITIES[kind].includes('chat')

export const ANTHROPIC_VERSION = '2023-06-01'

export const isProviderKind = (v: unknown): v is ProviderKind =>
  typeof v === 'string' && (PROVIDER_KINDS as readonly string[]).includes(v)

/** Tipo inferido pela base URL (migração de providers antigos / sugestão no formulário). */
export function inferProviderKind(baseUrl: string): ProviderKind {
  const u = (baseUrl ?? '').toLowerCase()
  if (u.includes('openrouter.ai')) return 'openrouter'
  if (u.includes('api.anthropic.com')) return 'anthropic'
  if (u.includes('elevenlabs.io')) return 'elevenlabs'
  if (u.startsWith('claude-code://')) return 'claude-code'
  if (u.startsWith('antigravity://')) return 'antigravity'
  return 'openai'
}

/** Tipo efetivo do provider (campo `kind`, ou inferido pela URL se ausente/inválido). */
export function providerKind(p: Pick<Provider, 'baseUrl'> & { kind?: unknown }): ProviderKind {
  return isProviderKind(p.kind) ? p.kind : inferProviderKind(p.baseUrl)
}

/** O provider serve para chat (LLM)? Provedores só de voz (ElevenLabs) ficam fora dos seletores. */
export const isChatProvider = (p: Pick<Provider, 'baseUrl'> & { kind?: unknown }): boolean =>
  isChatProviderKind(providerKind(p))
