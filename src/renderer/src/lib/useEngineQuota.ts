// Cota da assinatura de um provedor-motor (Claude Code / Antigravity) ou da assinatura ChatGPT: o
// chip do composer, o cabeçalho do provedor no seletor de modelo e a linha do provedor em
// Configurações → Provedores. Pede a leitura ao montar e quando a janela do app volta ao foco (o
// main segura: no máximo uma leitura por motor/login a cada 2 min — o clique no chip relê) e guarda
// o que vier — o retorno do pedido (uma leitura do cache do main não gera evento) e o evento
// `engine-quota` (turnos), sempre a mais nova e nunca uma vazia (`newerQuota`; a do ChatGPT vazia
// apaga). Sem motor/ChatGPT, sem leitura ou sem janelas → null (nada aparece).
import { useEffect } from 'react'
import { isEngineKind, providerKind, type EngineKind } from '@shared/providerKinds'
import type { EngineQuota, Provider } from '@shared/types'
import { api } from './api'
import { newerQuota, quotaKey } from './quotaRings'
import { useStore } from '../store'
import { useChatEnv } from './chatEnv'
import { hostQuotaOf } from './hostEnv'

/** Quem tem cota de assinatura no chip: os motores e a assinatura ChatGPT. */
export type QuotaKind = EngineKind | 'chatgpt'

/** Guarda uma leitura na store (a mais nova; vazia/null não apaga a atual, salvo a do ChatGPT). */
export function keepEngineQuota(q: EngineQuota | null): void {
  if (!q) return
  const key = quotaKey(q)
  const next = newerQuota(useStore.getState().engineQuota[key], q)
  if (next) useStore.setState((s) => ({ engineQuota: { ...s.engineQuota, [key]: next } }))
}

export interface EngineQuotaInfo {
  engine: QuotaKind
  /** ChatGPT: o provedor (login) da cota. */
  providerId?: string
  /** "Claude" / "Antigravity" / "ChatGPT". */
  name: string
  quota: EngineQuota
}

export const engineName = (e: QuotaKind): string =>
  e === 'claude-code' ? 'Claude' : e === 'chatgpt' ? 'ChatGPT' : 'Antigravity'

/** Tipo de cota de um provedor (null = provedor por API, sem cota de assinatura). */
export function quotaKindOf(p: Pick<Provider, 'baseUrl'> & { kind?: unknown }): QuotaKind | null {
  const kind = providerKind(p)
  return isEngineKind(kind) || kind === 'chatgpt' ? (kind as QuotaKind) : null
}

/** Pede a cota de um provedor de assinatura (o main decide se lê ou devolve a do cache). */
export function requestQuota(
  provider: Pick<Provider, 'id' | 'baseUrl'> & { kind?: unknown },
  force = false
): void {
  const engine = quotaKindOf(provider)
  if (!engine) return
  void api.engines
    .quota(engine, force, engine === 'chatgpt' ? provider.id : undefined)
    .then(keepEngineQuota)
    .catch(() => null)
}

export function useEngineQuota(providerId: string | null): EngineQuotaInfo | null {
  const provider = useStore((s) => s.providers.find((p) => p.id === providerId) ?? null)
  const engine = provider ? quotaKindOf(provider) : null
  const pid = engine === 'chatgpt' && providerId ? providerId : undefined
  const key = engine ? quotaKey({ kind: engine, providerId: pid }) : null
  const localQuota = useStore((s) => (key ? s.engineQuota[key] : undefined)) as
    EngineQuota | undefined
  // chat que roda em outro dispositivo (1.28.0): a cota é a do HOST (a que ele já tem em cache)
  const { remote, env } = useChatEnv()
  const quota = remote
    ? engine
      ? (hostQuotaOf(env, engine, pid) ?? undefined)
      : undefined
    : localQuota
  useEffect(() => {
    if (!engine || remote) return
    const ask = (): void => {
      void api.engines
        .quota(engine, false, pid)
        .then(keepEngineQuota)
        .catch(() => null)
    }
    ask()
    // voltar para a janela do app: relê se a leitura tiver mais de 2 min (o main segura o resto)
    window.addEventListener('focus', ask)
    return () => window.removeEventListener('focus', ask)
  }, [engine, pid, remote])
  if (!engine || !quota || !quota.windows.length) return null
  return { engine, ...(pid ? { providerId: pid } : {}), name: engineName(engine), quota }
}

/** Relê a cota agora (clique no chip). */
export function refreshEngineQuota(engine: QuotaKind, providerId?: string): void {
  void api.engines
    .quota(engine, true, providerId)
    .then(keepEngineQuota)
    .catch(() => null)
}
