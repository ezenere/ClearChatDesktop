// Cota da assinatura dos motores (chip ao lado do modelo no composer): lida do CLI sem gastar cota
// — `get_usage` do Claude Code, `agy -p /usage` do Antigravity — com cache curto, e atualizada
// pelos avisos que chegam nos turnos (`rate_limit_event` do Claude Code). Só local. A regra do
// cache (leitura vazia não apaga a anterior) fica em `quotaCache.ts`. A assinatura ChatGPT (não é
// motor: a chamada é HTTP) entra no mesmo chip pelo fim do arquivo (`noteChatgptQuota`).
import type { EngineKind } from '@shared/providerKinds'
import type { EngineQuota, EngineQuotaWindow } from '@shared/types'
import { CHATGPT_LIMIT_WINDOW, type ChatgptQuotaUpdate } from '@shared/chatgpt'
import { emit } from '../events'
import {
  claudeControl,
  parseClaudeUsage,
  rateLimitWindows,
  type ClaudeRateLimit
} from './claudeCode'
import { agyUsage, claudeRuntime } from './runtime'
import { agyWindows } from './antigravity'
import { createQuotaCache } from './quotaCache'

const quotas = createQuotaCache({
  emit: (quota) => emit({ type: 'engine-quota', quota }),
  read: async (kind) => {
    if (kind === 'claude-code') {
      const rt = await claudeRuntime()
      if ('error' in rt) return null
      const r = await claudeControl(
        { bin: rt.bin, env: rt.env, cwd: rt.env.HOME || process.cwd() },
        { subtype: 'get_usage', skip_behaviors: true }
      )
      // conta sem limites de plano (API, nuvem) → nada a mostrar; senão `rate_limits` null = o CLI
      // ainda não leu o uso (tenta de novo)
      return r.rate_limits_available === false ? null : parseClaudeUsage(r)
    }
    const quota = await agyUsage()
    const windows = quota ? agyWindows(quota) : []
    return windows.length ? windows : null
  }
})

/** Cota atual de um motor (cache de 2 min; `force` relê). null = indisponível. */
export function engineQuota(kind: EngineKind, force = false): Promise<EngineQuota | null> {
  return quotas.get(kind, force)
}

/** Aviso de cota num turno do Claude Code. */
export function noteClaudeRateLimit(r: ClaudeRateLimit): void {
  quotas.note('claude-code', rateLimitWindows(r))
}

// ---------------- ChatGPT (assinatura) ----------------
// A rota do plano não tem endpoint de uso documentado (developers.openai.com/siwc: "Manage usage"
// aponta para chatgpt.com/settings/usage; o Codex app-server diz `usageUnavailable` para provedor
// sem login próprio nem `usage_url`), então a cota é só o que os turnos trazem — cabeçalhos/eventos
// de rate limit (família do Codex CLI) e o erro de limite atingido. Por provedor (cada um é um
// login), em memória: depois de reabrir o app, aparece no 1º turno.

const chatgpt = new Map<string, EngineQuota>()

const sameWindows = (a: EngineQuotaWindow[], b: EngineQuotaWindow[]): boolean =>
  a.length === b.length &&
  a.every(
    (w, i) =>
      w.id === b[i].id &&
      w.usedPercent === b[i].usedPercent &&
      Math.abs((w.resetsAt ?? 0) - (b[i].resetsAt ?? 0)) < 60_000
  )

/** Cota da assinatura ChatGPT de um provedor (a última que um turno trouxe). null = nada ainda. */
export function chatgptQuota(providerId: string): EngineQuota | null {
  return chatgpt.get(providerId) ?? null
}

/**
 * O que um turno disse da cota: janelas novas substituem as anteriores; limite atingido sem janela
 * em 100% → a janela "limite" (100%, com quando volta, se veio); um turno ok tira essa marca.
 * Lista vazia também é publicada (o chip some — a marca era tudo o que havia).
 */
export function noteChatgptQuota(providerId: string, u: ChatgptQuotaUpdate): void {
  const cur = chatgpt.get(providerId)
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
  const q: EngineQuota = { kind: 'chatgpt', providerId, windows, at: Date.now() }
  chatgpt.set(providerId, q)
  emit({ type: 'engine-quota', quota: q })
}
