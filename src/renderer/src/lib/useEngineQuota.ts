// Cota da assinatura de um provedor-motor (Claude Code / Antigravity): o chip do composer e o
// cabeçalho do provedor no seletor de modelo. Pede a leitura ao montar (cache de 2 min no main —
// lida do CLI sem gastar cota) e guarda o que vier — o retorno do pedido (uma leitura do cache do
// main não gera evento) e o evento `engine-quota` (turnos), sempre a mais nova e nunca uma vazia
// (`newerQuota`). Sem motor, sem CLI funcionando ou sem janelas → null (nada aparece).
import { useEffect } from 'react'
import { isEngineKind, providerKind, type EngineKind } from '@shared/providerKinds'
import type { EngineQuota } from '@shared/types'
import { api } from './api'
import { newerQuota } from './quotaRings'
import { useStore } from '../store'

/** Guarda uma leitura na store (a mais nova; vazia/null não apaga a atual). */
export function keepEngineQuota(q: EngineQuota | null): void {
  const next = newerQuota(q ? useStore.getState().engineQuota[q.kind] : undefined, q)
  if (next) useStore.setState((s) => ({ engineQuota: { ...s.engineQuota, [next.kind]: next } }))
}

export interface EngineQuotaInfo {
  engine: EngineKind
  /** "Claude" / "Antigravity". */
  name: string
  quota: EngineQuota
}

export const engineName = (e: EngineKind): string =>
  e === 'claude-code' ? 'Claude' : 'Antigravity'

export function useEngineQuota(providerId: string | null): EngineQuotaInfo | null {
  const provider = useStore((s) => s.providers.find((p) => p.id === providerId) ?? null)
  const kind = provider ? providerKind(provider) : null
  const engine = kind && isEngineKind(kind) ? kind : null
  const quota = useStore((s) => (engine ? s.engineQuota[engine] : undefined)) as
    EngineQuota | undefined
  useEffect(() => {
    if (!engine) return
    void api.engines
      .quota(engine)
      .then(keepEngineQuota)
      .catch(() => null)
  }, [engine])
  if (!engine || !quota || !quota.windows.length) return null
  return { engine, name: engineName(engine), quota }
}

/** Relê a cota agora (clique no chip). */
export function refreshEngineQuota(engine: EngineKind): void {
  void api.engines
    .quota(engine, true)
    .then(keepEngineQuota)
    .catch(() => null)
}
