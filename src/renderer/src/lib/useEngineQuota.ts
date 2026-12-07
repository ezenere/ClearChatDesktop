// Cota da assinatura de um provedor-motor (Claude Code / Antigravity) ou da assinatura ChatGPT: o
// chip do composer e o cabeçalho do provedor no seletor de modelo. Pede a leitura ao montar (motor:
// cache de 2 min no main — lida do CLI sem gastar cota; ChatGPT: o que os turnos trouxeram, por
// provedor) e guarda o que vier — o retorno do pedido (uma leitura do cache do main não gera evento)
// e o evento `engine-quota` (turnos), sempre a mais nova e nunca uma vazia (`newerQuota`; a do
// ChatGPT vazia apaga). Sem motor/ChatGPT, sem CLI funcionando ou sem janelas → null (nada aparece).
import { useEffect } from 'react'
import { isEngineKind, providerKind, type EngineKind } from '@shared/providerKinds'
import type { EngineQuota } from '@shared/types'
import { api } from './api'
import { newerQuota, quotaKey } from './quotaRings'
import { useStore } from '../store'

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

export function useEngineQuota(providerId: string | null): EngineQuotaInfo | null {
  const provider = useStore((s) => s.providers.find((p) => p.id === providerId) ?? null)
  const kind = provider ? providerKind(provider) : null
  const engine: QuotaKind | null =
    kind && (isEngineKind(kind) || kind === 'chatgpt') ? (kind as QuotaKind) : null
  const pid = engine === 'chatgpt' && providerId ? providerId : undefined
  const key = engine ? quotaKey({ kind: engine, providerId: pid }) : null
  const quota = useStore((s) => (key ? s.engineQuota[key] : undefined)) as EngineQuota | undefined
  useEffect(() => {
    if (!engine) return
    void api.engines
      .quota(engine, false, pid)
      .then(keepEngineQuota)
      .catch(() => null)
  }, [engine, pid])
  if (!engine || !quota || !quota.windows.length) return null
  return { engine, ...(pid ? { providerId: pid } : {}), name: engineName(engine), quota }
}

/** Relê a cota agora (clique no chip). ChatGPT: só o que o main tem (não há leitura grátis). */
export function refreshEngineQuota(engine: QuotaKind, providerId?: string): void {
  void api.engines
    .quota(engine, true, providerId)
    .then(keepEngineQuota)
    .catch(() => null)
}
