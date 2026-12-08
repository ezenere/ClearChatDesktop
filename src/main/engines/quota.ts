// Cota da assinatura (chip ao lado do gasto no composer, cabeçalho do provedor no seletor de modelo,
// linha do provedor em Configurações → Provedores): lida sem gastar cota — `get_usage` do Claude
// Code e `agy -p /usage` do Antigravity — com o cache de `quotaCache.ts` (no máximo uma leitura por chave a cada 2 min; o clique no chip
// relê), e atualizada pelo que os turnos trazem (`rate_limit_event` do Claude Code; cabeçalhos/
// eventos/limite atingido do ChatGPT — a assinatura ChatGPT só tem o que vem nos turnos, ver abaixo). Chave: o motor, ou `chatgpt:<provedor>` (cada login tem a
// sua cota). A última leitura de cada chave fica em disco (setting LOCAL `engineQuotaLast`, fora de
// SYNC_SETTING_KEYS — nunca sincroniza): ao reabrir o app ela aparece ("lida às…") até a próxima.
import type { EngineKind } from '@shared/providerKinds'
import type { EngineQuota, EngineQuotaWindow } from '@shared/types'
import { CHATGPT_LIMIT_WINDOW, type ChatgptQuotaUpdate } from '@shared/chatgpt'
import { emit } from '../events'
import { providersRepo, settingsRepo } from '../repo'
import {
  claudeControl,
  claudeUsageAsOf,
  claudeUsageEnv,
  parseClaudeUsage,
  rateLimitWindows,
  type ClaudeRateLimit
} from './claudeCode'
import { agyUsage, claudeRuntime } from './runtime'
import { agyWindows } from './antigravity'
import { createQuotaCache } from './quotaCache'

/** Setting local (deste aparelho) com a última cota de cada chave. */
export const QUOTA_LAST_SETTING = 'engineQuotaLast'

const CHATGPT_PREFIX = 'chatgpt:'
const chatgptKey = (providerId: string): string => `${CHATGPT_PREFIX}${providerId}`

// ---------------- disco ----------------

let persisted: Record<string, EngineQuota> | null = null

const isQuota = (q: unknown): q is EngineQuota =>
  !!q &&
  typeof q === 'object' &&
  Array.isArray((q as EngineQuota).windows) &&
  typeof (q as EngineQuota).at === 'number'

/** O que está gravado (uma vez por execução; provedores ChatGPT apagados saem). */
function loadPersisted(): Record<string, EngineQuota> {
  if (persisted) return persisted
  persisted = {}
  try {
    const raw = settingsRepo.get<Record<string, unknown>>(QUOTA_LAST_SETTING)
    const ids = new Set(providersRepo.list().map((p) => p.id))
    for (const [k, v] of Object.entries(raw ?? {}))
      if (isQuota(v) && (!k.startsWith(CHATGPT_PREFIX) || ids.has(k.slice(CHATGPT_PREFIX.length))))
        persisted[k] = v
  } catch {
    /* banco indisponível: segue sem a última leitura */
  }
  return persisted
}

function persist(key: string, q: EngineQuota): void {
  const all = loadPersisted()
  all[key] = q
  try {
    settingsRepo.set(QUOTA_LAST_SETTING, all)
  } catch {
    /* disco: a cota em memória continua valendo */
  }
}

// ---------------- leitura ----------------

const quotas = createQuotaCache({
  emit: (quota) => {
    persist(quota.kind === 'chatgpt' ? chatgptKey(quota.providerId ?? '') : quota.kind, quota)
    emit({ type: 'engine-quota', quota })
  },
  make: (key, windows, at) =>
    key.startsWith(CHATGPT_PREFIX)
      ? { kind: 'chatgpt', providerId: key.slice(CHATGPT_PREFIX.length), windows, at }
      : { kind: key as EngineKind, windows, at },
  read: async (key) => {
    // assinatura ChatGPT: sem leitura fora dos turnos (ver "ChatGPT (assinatura)" abaixo)
    if (key.startsWith(CHATGPT_PREFIX)) return null
    if (key === 'claude-code') {
      const rt = await claudeRuntime()
      if ('error' in rt) return null
      const r = await claudeControl(
        { bin: rt.bin, env: claudeUsageEnv(rt.env), cwd: rt.env.HOME || process.cwd() },
        { subtype: 'get_usage', skip_behaviors: true }
      )
      // conta sem limites de plano (API, nuvem) → nada a mostrar; senão `rate_limits` null = o CLI
      // ainda não leu o uso (tenta de novo). `asOf`: um retrato guardado mais velho que o da tela não
      // volta o anel para trás (quotaCache)
      return r.rate_limits_available === false
        ? null
        : { windows: parseClaudeUsage(r), asOf: claudeUsageAsOf(r) }
    }
    if (key !== 'antigravity') return null
    const quota = await agyUsage()
    const windows = quota ? agyWindows(quota) : []
    return windows.length ? windows : null
  }
})

/** A última leitura gravada vira o ponto de partida do cache (sem evento). */
function primed(key: string): string {
  const q = loadPersisted()[key]
  if (q) quotas.prime(key, q)
  return key
}

/** Cota atual de um motor (cache de 2 min; `force` relê). null = indisponível. */
export function engineQuota(kind: EngineKind, force = false): Promise<EngineQuota | null> {
  return quotas.get(primed(kind), force)
}

/**
 * A última cota conhecida de um motor, SEM ler (memória ou disco). O runner usa para saber quando
 * o limite volta numa falha `limit` cujo texto não diz (protocolo 1.23.0, `MessageMeta.failure`).
 */
export function engineQuotaPeek(kind: EngineKind): EngineQuota | null {
  return quotas.peek(primed(kind))
}

/** Aviso de cota num turno do Claude Code. */
export function noteClaudeRateLimit(r: ClaudeRateLimit): void {
  quotas.note('claude-code', rateLimitWindows(r))
}

// ---------------- ChatGPT (assinatura) ----------------
// Só o que os turnos trazem: cabeçalhos `x-codex-primary/secondary-*`, o evento `codex.rate_limits` e
// o erro de limite atingido. 2026-12-08: a leitura sem turno pela rota do Codex (`wham/usage`) saiu —
// o token do "Sign in with ChatGPT" não tem `chatgpt_account_id` e a OpenAI confirmou que essa rota
// não aceita esse login ("not supported at the moment" — openai/sign-in-with-chatgpt-devkit#3,
// 2026-10-01); hoje esse login também não recebe os cabeçalhos nem o evento (openai/codex#54219),
// então o chip só aparece com o limite atingido — e, se a OpenAI passar a mandar, sozinho.

const sameWindows = (a: EngineQuotaWindow[], b: EngineQuotaWindow[]): boolean =>
  a.length === b.length &&
  a.every(
    (w, i) =>
      w.id === b[i].id &&
      w.usedPercent === b[i].usedPercent &&
      Math.abs((w.resetsAt ?? 0) - (b[i].resetsAt ?? 0)) < 60_000
  )

/** Cota da assinatura ChatGPT de um provedor (a última conhecida, sem ler). null = nada ainda. */
export function chatgptQuota(providerId: string): EngineQuota | null {
  return quotas.peek(primed(chatgptKey(providerId)))
}

/** Cota da assinatura ChatGPT de um provedor (lê o uso se a guardada tiver mais de 2 min). */
export function chatgptQuotaRead(providerId: string, force = false): Promise<EngineQuota | null> {
  return quotas.get(primed(chatgptKey(providerId)), force)
}

/**
 * O que um turno disse da cota: janelas novas substituem as anteriores; limite atingido sem janela
 * em 100% → a janela "limite" (100%, com quando volta, se veio); um turno ok tira essa marca.
 * Lista vazia também é publicada (o chip some — a marca era tudo o que havia).
 */
export function noteChatgptQuota(providerId: string, u: ChatgptQuotaUpdate): void {
  const key = primed(chatgptKey(providerId))
  const cur = quotas.peek(key)
  let windows = u.windows?.length ? u.windows : (cur?.windows ?? [])
  if (u.limitReached) {
    if (!windows.some((w) => w.id !== CHATGPT_LIMIT_WINDOW && w.usedPercent >= 100))
      windows = [
        ...windows.filter((w) => w.id !== CHATGPT_LIMIT_WINDOW),
        {
          id: CHATGPT_LIMIT_WINDOW,
          label: 'limite',
          usedPercent: 100,
          ...(u.limitReached.resetsAt ? { resetsAt: u.limitReached.resetsAt } : {})
        }
      ]
  } else if (u.ok || u.windows?.length)
    windows = windows.filter((w) => w.id !== CHATGPT_LIMIT_WINDOW)
  if (!cur && !windows.length) return
  // turno ok sem nada novo: não republica (o "lida às" fica o da última leitura de verdade)
  if (cur && !u.windows?.length && sameWindows(cur.windows, windows)) return
  quotas.put(key, { kind: 'chatgpt', providerId, windows, at: Date.now() })
}
