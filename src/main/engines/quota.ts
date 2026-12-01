// Cota da assinatura dos motores (chip ao lado do modelo no composer): lida do CLI sem gastar cota
// — `get_usage` do Claude Code, `agy -p /usage` do Antigravity — com cache curto, e atualizada
// pelos avisos que chegam nos turnos (`rate_limit_event` do Claude Code). Só local.
import type { EngineKind } from '@shared/providerKinds'
import type { EngineQuota, EngineQuotaWindow } from '@shared/types'
import { emit } from '../events'
import {
  claudeControl,
  parseClaudeUsage,
  rateLimitWindows,
  type ClaudeRateLimit
} from './claudeCode'
import { agyUsage, claudeRuntime } from './runtime'
import { agyWindows } from './antigravity'

const TTL_MS = 2 * 60_000
const cache = new Map<EngineKind, EngineQuota>()
const inflight = new Map<EngineKind, Promise<EngineQuota | null>>()

function publish(kind: EngineKind, windows: EngineQuotaWindow[]): EngineQuota {
  const q: EngineQuota = { kind, windows, at: Date.now() }
  cache.set(kind, q)
  emit({ type: 'engine-quota', quota: q })
  return q
}

async function fetchQuota(kind: EngineKind): Promise<EngineQuota | null> {
  if (kind === 'claude-code') {
    const rt = await claudeRuntime()
    if ('error' in rt) return null
    const r = await claudeControl(
      { bin: rt.bin, env: rt.env, cwd: rt.env.HOME || process.cwd() },
      { subtype: 'get_usage', skip_behaviors: true }
    )
    return publish(kind, parseClaudeUsage(r))
  }
  const quota = await agyUsage()
  return quota ? publish(kind, agyWindows(quota)) : null
}

/** Cota atual de um motor (cache de 2 min; `force` relê). null = indisponível. */
export async function engineQuota(kind: EngineKind, force = false): Promise<EngineQuota | null> {
  const c = cache.get(kind)
  if (c && !force && Date.now() - c.at < TTL_MS) return c
  const running = inflight.get(kind)
  if (running) return running
  const p = fetchQuota(kind)
    .catch(() => c ?? null)
    .finally(() => inflight.delete(kind))
  inflight.set(kind, p)
  return p
}

/** Aviso de cota num turno do Claude Code. */
export function noteClaudeRateLimit(r: ClaudeRateLimit): void {
  const windows = rateLimitWindows(r)
  if (windows.length) publish('claude-code', windows)
}
