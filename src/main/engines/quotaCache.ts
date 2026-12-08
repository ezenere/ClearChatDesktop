// Cache da cota dos motores (o chip de anéis no composer) — puro, testes em e2e/engines.test.ts; a
// ligação com o CLI fica em `quota.ts`.
//
// 2026-12-06 ("só aparece depois da primeira mensagem; se clica, desaparece"): uma leitura sem
// janelas (o `get_usage` do Claude Code responde `rate_limits: null` enquanto ainda não leu o uso)
// era publicada por cima da boa e o chip sumia até o próximo aviso de cota de um turno. Agora uma
// leitura vazia tenta de novo uma vez e, sem nada, fica a anterior — nunca se publica "nada".
// 2026-12-07 ("o uso aparece ao abrir a lista"): a leitura é pedida por várias telas (seletor de
// modelo, lista de provedores, chip, foco da janela) — no máximo UMA leitura por chave a cada
// `ttlMs`, mesmo quando a anterior falhou (só o clique, `force`, relê antes). A chave é o motor ou
// `chatgpt:<provedor>` (cada login ChatGPT tem a sua cota); `prime` põe a última leitura guardada
// em disco como ponto de partida (velha: a próxima consulta relê).
import type { EngineKind } from '@shared/providerKinds'
import type { EngineQuota, EngineQuotaWindow } from '@shared/types'

/**
 * Leitura com a hora em que o provedor mediu (`asOf`, ms). 2026-12-08 ("clico para atualizar e volta
 * para o anterior"): o `get_usage` do Claude Code pode responder com o retrato que o CLI guardou (até
 * 1 h), mais velho que o aviso de cota do último turno já na tela — sem a hora, ele era publicado como
 * novo e o anel voltava para trás.
 */
export interface QuotaReading {
  windows: EngineQuotaWindow[]
  asOf?: number
}

/** Lê as janelas: `[]` = nada agora (pode vir na próxima); `null` = indisponível (não tenta de novo). */
export type QuotaReader = (key: string) => Promise<EngineQuotaWindow[] | QuotaReading | null>

/** Folga entre o relógio do provedor e o deste computador ao comparar um retrato com o da tela. */
const STALE_SKEW_MS = 30_000

export interface QuotaCacheOptions {
  read: QuotaReader
  /** Avisa as janelas (evento `engine-quota`). */
  emit: (q: EngineQuota) => void
  /** Leitura publicada → cota (padrão: a chave é o motor). */
  make?: (key: string, windows: EngineQuotaWindow[], at: number) => EngineQuota
  /** Validade de uma leitura e intervalo mínimo entre leituras (padrão 2 min). */
  ttlMs?: number
  /** Novas tentativas depois de uma leitura vazia (padrão 1) e o intervalo (padrão 1,5 s). */
  retries?: number
  retryMs?: number
  now?: () => number
}

export interface QuotaCache {
  /** Cota atual (cache; `force` relê). Leitura vazia/falha → a anterior (ou null). */
  get: (key: string, force?: boolean) => Promise<EngineQuota | null>
  /** Janelas que chegaram por outro caminho (o aviso de cota de um turno). Vazio = ignorado. */
  note: (key: string, windows: EngineQuotaWindow[]) => void
  /** Publica uma cota pronta (a do ChatGPT vinda de um turno, que pode ser vazia de propósito). */
  put: (key: string, q: EngineQuota) => void
  /** A cota guardada agora (sem ler). */
  peek: (key: string) => EngineQuota | null
  /** Última leitura guardada em disco: vale como a anterior, sem evento; se velha, a próxima relê. */
  prime: (key: string, q: EngineQuota) => void
  /** Esquece a chave (provedor apagado). */
  forget: (key: string) => void
}

export function createQuotaCache(o: QuotaCacheOptions): QuotaCache {
  const ttl = o.ttlMs ?? 2 * 60_000
  const now = o.now ?? Date.now
  const make =
    o.make ??
    ((key: string, windows: EngineQuotaWindow[], at: number): EngineQuota => ({
      kind: key as EngineKind,
      windows,
      at
    }))
  const cache = new Map<string, EngineQuota>()
  const inflight = new Map<string, Promise<EngineQuota | null>>()
  /** Quando cada chave foi lida pela última vez (deu certo ou não). */
  const tried = new Map<string, number>()

  const store = (key: string, q: EngineQuota): EngineQuota => {
    cache.set(key, q)
    o.emit(q)
    return q
  }
  const publish = (key: string, windows: EngineQuotaWindow[]): EngineQuota =>
    store(key, make(key, windows, now()))

  const fetchQuota = async (key: string): Promise<EngineQuota | null> => {
    for (let i = 0; ; i++) {
      const res = await o.read(key)
      const reading = Array.isArray(res) ? { windows: res } : res
      if (reading?.windows.length) {
        const t = now()
        const asOf =
          typeof reading.asOf === 'number' && Number.isFinite(reading.asOf)
            ? Math.min(reading.asOf, t)
            : t
        // retrato mais velho que o que já está na tela (o aviso de um turno, uma leitura mais nova):
        // fica o mais novo, sem evento
        const c = cache.get(key)
        if (c && asOf < c.at - STALE_SKEW_MS) return c
        return store(key, make(key, reading.windows, asOf))
      }
      if (res === null || i >= (o.retries ?? 1)) return null
      await new Promise((r) => setTimeout(r, o.retryMs ?? 1500))
    }
  }

  return {
    get(key, force = false) {
      const c = cache.get(key)
      const t = now()
      if (!force && c && t - c.at < ttl) return Promise.resolve(c)
      // uma leitura em andamento serve a todos (inclusive o clique)
      const running = inflight.get(key)
      if (running) return running
      // tentativa recente (mesmo sem resultado): não martela o CLI/servidor
      if (!force && t - (tried.get(key) ?? -Infinity) < ttl) return Promise.resolve(c ?? null)
      tried.set(key, t)
      // a anterior no momento da resposta: um aviso de turno pode ter chegado no meio
      const p = fetchQuota(key)
        .then(
          (q) => q ?? cache.get(key) ?? null,
          () => cache.get(key) ?? null
        )
        .finally(() => inflight.delete(key))
      inflight.set(key, p)
      return p
    },
    note(key, windows) {
      if (windows.length) publish(key, windows)
    },
    put(key, q) {
      store(key, q)
    },
    peek(key) {
      return cache.get(key) ?? null
    },
    prime(key, q) {
      const c = cache.get(key)
      if (!c || c.at < q.at) cache.set(key, q)
    },
    forget(key) {
      cache.delete(key)
      tried.delete(key)
    }
  }
}
