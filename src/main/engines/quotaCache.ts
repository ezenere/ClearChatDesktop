// Cache da cota dos motores (o chip de anéis no composer) — puro, testes em e2e/engines.test.ts; a
// ligação com o CLI fica em `quota.ts`.
//
// 2026-12-06 ("só aparece depois da primeira mensagem; se clica, desaparece"): uma leitura sem
// janelas (o `get_usage` do Claude Code responde `rate_limits: null` enquanto ainda não leu o uso)
// era publicada por cima da boa e o chip sumia até o próximo aviso de cota de um turno. Agora uma
// leitura vazia tenta de novo uma vez e, sem nada, fica a anterior — nunca se publica "nada".
import type { EngineKind } from '@shared/providerKinds'
import type { EngineQuota, EngineQuotaWindow } from '@shared/types'

/** Lê as janelas: `[]` = nada agora (pode vir na próxima); `null` = indisponível (não tenta de novo). */
export type QuotaReader = (kind: EngineKind) => Promise<EngineQuotaWindow[] | null>

export interface QuotaCacheOptions {
  read: QuotaReader
  /** Avisa as janelas (evento `engine-quota`). */
  emit: (q: EngineQuota) => void
  /** Validade de uma leitura (padrão 2 min). */
  ttlMs?: number
  /** Novas tentativas depois de uma leitura vazia (padrão 1) e o intervalo (padrão 1,5 s). */
  retries?: number
  retryMs?: number
  now?: () => number
}

export interface QuotaCache {
  /** Cota atual (cache; `force` relê). Leitura vazia/falha → a anterior (ou null). */
  get: (kind: EngineKind, force?: boolean) => Promise<EngineQuota | null>
  /** Janelas que chegaram por outro caminho (o aviso de cota de um turno). Vazio = ignorado. */
  note: (kind: EngineKind, windows: EngineQuotaWindow[]) => void
}

export function createQuotaCache(o: QuotaCacheOptions): QuotaCache {
  const ttl = o.ttlMs ?? 2 * 60_000
  const now = o.now ?? Date.now
  const cache = new Map<EngineKind, EngineQuota>()
  const inflight = new Map<EngineKind, Promise<EngineQuota | null>>()

  const publish = (kind: EngineKind, windows: EngineQuotaWindow[]): EngineQuota => {
    const q: EngineQuota = { kind, windows, at: now() }
    cache.set(kind, q)
    o.emit(q)
    return q
  }

  const fetchQuota = async (kind: EngineKind): Promise<EngineQuota | null> => {
    for (let i = 0; ; i++) {
      const windows = await o.read(kind)
      if (windows?.length) return publish(kind, windows)
      if (windows === null || i >= (o.retries ?? 1)) return null
      await new Promise((r) => setTimeout(r, o.retryMs ?? 1500))
    }
  }

  return {
    get(kind, force = false) {
      const c = cache.get(kind)
      if (c && !force && now() - c.at < ttl) return Promise.resolve(c)
      const running = inflight.get(kind)
      if (running) return running
      // a anterior no momento da resposta: um aviso de turno pode ter chegado no meio
      const p = fetchQuota(kind)
        .then(
          (q) => q ?? cache.get(kind) ?? null,
          () => cache.get(kind) ?? null
        )
        .finally(() => inflight.delete(kind))
      inflight.set(kind, p)
      return p
    },
    note(kind, windows) {
      if (windows.length) publish(kind, windows)
    }
  }
}
