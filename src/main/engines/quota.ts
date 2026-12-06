// Cota da assinatura dos motores (chip ao lado do modelo no composer): lida do CLI sem gastar cota
// — `get_usage` do Claude Code, `agy -p /usage` do Antigravity — com cache curto, e atualizada
// pelos avisos que chegam nos turnos (`rate_limit_event` do Claude Code). Só local. A regra do
// cache (leitura vazia não apaga a anterior) fica em `quotaCache.ts`.
import type { EngineKind } from '@shared/providerKinds'
import type { EngineQuota } from '@shared/types'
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
