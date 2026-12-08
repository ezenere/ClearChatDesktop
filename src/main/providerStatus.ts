// Situação por provedor para o `list_models` (pedido do usuário 2026-12-08: "o agente precisa saber,
// ANTES de lançar subagentes, se um provedor está sem crédito ou no limite"): a última falha
// classificada (`@shared/providerFailure` — `credit`/`limit`, com quando volta) e a hora do último
// sucesso de cada provedor. Fica no setting LOCAL `providerStatusLast` (deste aparelho, fora de
// SYNC_SETTING_KEYS — nunca sincroniza; mesmo padrão de `engineQuotaLast`). Sem Electron nem banco
// aqui: o armazenamento entra por `setProviderStatusStorage` (index.ts → janitor.ts), então o módulo
// é testado direto (e2e/providerStatus.test.ts).
import type { ProviderFailure } from '@shared/types'

/** Setting local com `{ [providerId]: ProviderRecord }`. */
export const PROVIDER_STATUS_SETTING = 'providerStatusLast'

/** Falha `limit` sem hora de volta: vale por 5 h (a janela mais curta das assinaturas). */
export const LIMIT_NO_RESET_MS = 5 * 3_600_000
/** Sucessos seguidos não regravam o setting a cada passo: no máximo a cada 10 min. */
const OK_PERSIST_MS = 10 * 60_000

export interface StoredFailure extends ProviderFailure {
  /** Quando a falha aconteceu (ms). */
  at: number
  /** Modelo pedido na chamada que falhou (informativo). */
  model?: string
}

export interface ProviderRecord {
  failure?: StoredFailure
  /** Último sucesso (ms) — uma resposta de modelo que voltou sem erro. */
  okAt?: number
}

export interface StatusStorage {
  load: () => unknown
  save: (all: Record<string, ProviderRecord>) => void
}

/**
 * A falha que ainda vale agora, ou null: só se NÃO houve sucesso depois dela e, se for `limit`,
 * só enquanto `resetsAt` está no futuro (sem `resetsAt`: por 5 h depois da falha). `credit` vale
 * até o próximo sucesso.
 */
export function activeFailure(rec: ProviderRecord | undefined, now: number): StoredFailure | null {
  const f = rec?.failure
  if (!f) return null
  if (rec.okAt != null && rec.okAt > f.at) return null
  if (f.kind === 'limit') {
    if (f.resetsAt != null ? f.resetsAt <= now : now - f.at >= LIMIT_NO_RESET_MS) return null
  }
  return f
}

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** O que veio do disco (qualquer coisa): só entradas bem formadas. */
function parseRecords(raw: unknown): Record<string, ProviderRecord> {
  const out: Record<string, ProviderRecord> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const r = v as Record<string, unknown>
    const rec: ProviderRecord = {}
    const okAt = num(r.okAt)
    if (okAt != null) rec.okAt = okAt
    const f = r.failure as Record<string, unknown> | undefined
    const at = num(f?.at)
    if (f && (f.kind === 'credit' || f.kind === 'limit') && at != null) {
      const resetsAt = num(f.resetsAt)
      rec.failure = {
        kind: f.kind,
        at,
        ...(resetsAt != null ? { resetsAt } : {}),
        ...(typeof f.window === 'string' && f.window ? { window: f.window.slice(0, 40) } : {}),
        ...(typeof f.model === 'string' && f.model ? { model: f.model.slice(0, 200) } : {})
      }
    }
    if (rec.failure || rec.okAt != null) out[id] = rec
  }
  return out
}

export interface ProviderStatusStore {
  /** Uma chamada ao provedor falhou por crédito/limite (já classificada). */
  noteFailure: (providerId: string, f: ProviderFailure, model?: string) => void
  /** Uma chamada ao provedor deu certo. */
  noteOk: (providerId: string) => void
  get: (providerId: string) => ProviderRecord | undefined
  /** `activeFailure` do provedor agora. */
  active: (providerId: string) => StoredFailure | null
  /** Liga o armazenamento em disco (carrega o que já havia e junta com o que veio antes). */
  setStorage: (s: StatusStorage | null) => void
  /** Esquece os provedores que não existem mais (só `keep` fica). */
  prune: (keep: ReadonlySet<string>) => void
}

export function createProviderStatus(
  o: { storage?: StatusStorage; now?: () => number } = {}
): ProviderStatusStore {
  const now = o.now ?? Date.now
  let storage = o.storage ?? null
  const records: Record<string, ProviderRecord> = {}
  let loaded = false
  /** Último `okAt` que foi para o disco, por provedor. */
  const persistedOk = new Map<string, number>()

  const load = (): void => {
    if (loaded || !storage) return
    loaded = true
    let disk: Record<string, ProviderRecord> = {}
    try {
      disk = parseRecords(storage.load())
    } catch {
      /* disco indisponível: segue só com a memória */
    }
    for (const [id, d] of Object.entries(disk)) {
      const m = records[id]
      records[id] = {
        ...d,
        ...m,
        // o mais novo de cada campo vence
        ...(d.failure && (!m?.failure || d.failure.at > m.failure.at)
          ? { failure: d.failure }
          : {}),
        ...(d.okAt != null && (m?.okAt == null || d.okAt > m.okAt) ? { okAt: d.okAt } : {})
      }
      if (d.okAt != null) persistedOk.set(id, d.okAt)
    }
  }
  const save = (): void => {
    if (!storage) return
    try {
      storage.save(records)
    } catch {
      /* a memória continua valendo */
    }
  }

  return {
    noteFailure(providerId, f, model) {
      load()
      const at = now()
      records[providerId] = {
        ...records[providerId],
        failure: {
          kind: f.kind,
          at,
          ...(f.resetsAt != null ? { resetsAt: f.resetsAt } : {}),
          ...(f.window ? { window: f.window } : {}),
          ...(model ? { model } : {})
        }
      }
      save()
    },
    noteOk(providerId) {
      load()
      const at = now()
      const rec = records[providerId] ?? {}
      records[providerId] = { ...rec, okAt: at }
      // um sucesso que encerra uma falha vai para o disco na hora; os demais, de tempos em tempos
      const clears = !!rec.failure && rec.failure.at <= at && (rec.okAt ?? 0) <= rec.failure.at
      if (clears || at - (persistedOk.get(providerId) ?? 0) >= OK_PERSIST_MS) {
        persistedOk.set(providerId, at)
        save()
      }
    },
    get(providerId) {
      load()
      return records[providerId]
    },
    active(providerId) {
      load()
      return activeFailure(records[providerId], now())
    },
    setStorage(s) {
      storage = s
      loaded = false
      load()
    },
    prune(keep) {
      load()
      const gone = Object.keys(records).filter((id) => !keep.has(id))
      if (!gone.length) return
      for (const id of gone) delete records[id]
      save()
    }
  }
}

/** A instância do app (o storage entra na inicialização — janitor.ts). */
export const providerStatus = createProviderStatus()
