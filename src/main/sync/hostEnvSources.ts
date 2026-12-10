// Liga os comandos do ambiente do host (sync/hostEnv.ts — `host.env`, `models.list`, `fs.dirs`,
// `chat.root`; protocolo 1.28.0, §8.6 "Ambiente do host") às fontes reais deste computador: repos,
// lista de modelos (o mesmo cache do seletor daqui), checagem local de cada provedor (CLI instalado
// e logado, login do ChatGPT, URL), descoberta de skills, estado dos conectores, cota em cache, modo
// de envio das tools e janela da sessão principal (runner). Nada aqui gasta cota nem chama modelo.
// Fica fora de hostEnv.ts porque precisa do Electron (repos, runtime dos motores).
import { app } from 'electron'
import { homedir } from 'os'
import { hostPlatformOf, type HostEnvProvider, type HostEnvQuota } from '@shared/hostEnv'
import { isChatProvider, providerKind } from '@shared/providerKinds'
import { normalizeSkillsConfig } from '@shared/skills'
import { SYNC_PROTOCOL_VERSION } from '@shared/sync'
import type { EngineQuota, Provider } from '@shared/types'
import { chatsRepo, providersRepo } from '../repo'
import { invalidateModels, listModels, modelsFetchedAt } from '../providers'
import { mainContextWindow, toolSearchModeFor } from '../agent/runner'
import { defaultEnvInfo } from '../agent/request'
import { shellInfoLite } from '../tools/shellEnv'
import { bwrapAvailable } from '../tools/bash'
import { discover } from '../skills'
import { listViews } from '../mcp/api'
import { chatgptQuota, engineQuotaPeek } from '../engines/quota'
import { mcpHostState, onHost, type HostEnvSources } from './hostEnv'

/** O provedor pode rodar NESTE computador? (sem gastar cota: só checagens locais, com cache). */
async function availability(
  p: Provider,
  device: string
): Promise<{ available: boolean; reason?: string }> {
  const kind = providerKind(p)
  if (kind === 'claude-code') {
    const { claudeRuntime, claudeAccountCheck } = await import('../engines/runtime')
    const rt = await claudeRuntime()
    if ('error' in rt)
      return { available: false, reason: `O Claude Code não está instalado no ${device}.` }
    // initialize do `claude` (não chama modelo; cache de 10 min)
    const problem = await claudeAccountCheck()
    return problem ? { available: false, reason: onHost(problem, device) } : { available: true }
  }
  if (kind === 'antigravity') {
    const { agyRuntime, agyAccountProblem } = await import('../engines/runtime')
    const rt = await agyRuntime('info')
    if ('error' in rt)
      return { available: false, reason: `O Antigravity não está instalado no ${device}.` }
    const problem = agyAccountProblem(rt.home)
    return problem ? { available: false, reason: onHost(problem, device) } : { available: true }
  }
  if (kind === 'chatgpt') {
    const { chatgptStatus } = await import('../chatgpt/auth')
    const st = chatgptStatus(p.id)
    if (st.loggedIn) return { available: true }
    return {
      available: false,
      reason: st.expired
        ? `O login do ChatGPT venceu no ${device} — entre de novo por lá.`
        : `Sem login do ChatGPT no ${device} — entre por Configurações → Provedores de lá.`
    }
  }
  if (!/^https?:\/\//i.test(p.baseUrl.trim()))
    return { available: false, reason: 'Base URL inválida (use http:// ou https://).' }
  return { available: true }
}

const quotaOut = (q: EngineQuota): HostEnvQuota => ({
  kind: q.kind,
  ...(q.providerId ? { providerId: q.providerId } : {}),
  windows: q.windows.map((w) => ({
    id: w.id,
    label: w.label,
    usedPercent: w.usedPercent,
    ...(w.resetsAt ? { resetsAt: w.resetsAt } : {})
  })),
  at: q.at
})

export function createHostEnvSources(o: {
  deviceName: () => string
  /** Grava a raiz pelo mesmo caminho da tela de configuração (sync/index.ts). */
  applyRoot: (chatId: string, cwd: string) => void
}): HostEnvSources {
  const chatProvider = (id: string): Provider | null => {
    const p = providersRepo.get(id)
    return p && isChatProvider(p) ? p : null
  }
  return {
    device: () => ({
      client: 'desktop',
      platform: hostPlatformOf(process.platform),
      os: defaultEnvInfo().os,
      appVersion: app.getVersion(),
      protocol: SYNC_PROTOCOL_VERSION
    }),
    home: () => homedir(),
    chatRoot(chatId) {
      const chat = chatsRepo.get(chatId)
      if (!chat) return null
      return { cwd: chat.config.cwd || homedir(), confine: chat.config.confineToRoot !== false }
    },
    shell: () => shellInfoLite() ?? null,
    bwrap: () => bwrapAvailable(),
    async providers() {
      const device = o.deviceName()
      const list = providersRepo.list().filter(isChatProvider)
      return Promise.all(
        list.map(async (p): Promise<HostEnvProvider> => {
          try {
            const a = await availability(p, device)
            return a.available
              ? { id: p.id, available: true }
              : { id: p.id, available: false, ...(a.reason ? { reason: a.reason } : {}) }
          } catch (e) {
            return { id: p.id, available: false, reason: (e as Error).message }
          }
        })
      )
    },
    async skills(chatId) {
      const chat = chatsRepo.get(chatId)
      if (!chat) return []
      const sc = normalizeSkillsConfig(chat.config.skills)
      const off = new Set(sc.disabled)
      const d = await discover({ cwd: chat.config.cwd || null })
      return d.skills.map((s) => ({
        name: s.name,
        description: s.description,
        origin: s.locationLabel,
        enabled: sc.enabled && !off.has(s.name)
      }))
    },
    mcp: () => listViews().map((v) => ({ id: v.server.id, ...mcpHostState(v.status) })),
    quota() {
      // só o que já está em cache (nunca dispara leitura)
      const out: HostEnvQuota[] = []
      for (const k of ['claude-code', 'antigravity'] as const) {
        const q = engineQuotaPeek(k)
        if (q?.windows.length) out.push(quotaOut(q))
      }
      for (const p of providersRepo.list())
        if (providerKind(p) === 'chatgpt') {
          const q = chatgptQuota(p.id)
          if (q?.windows.length) out.push(quotaOut({ ...q, providerId: p.id }))
        }
      return out
    },
    toolSearch(chatId) {
      // 'off' = tools completas, sem compactar (§8.6, 1.28.0)
      const v = toolSearchModeFor({ chatId })
      return { mode: v.mode, ...(v.reason ? { reason: v.reason } : {}) }
    },
    contextWindow: (chatId) => mainContextWindow(chatId),
    hasProvider: (id) => !!chatProvider(id),
    availability: async (id) => {
      const p = chatProvider(id)
      return p ? availability(p, o.deviceName()) : { available: false }
    },
    async listModels(id, refresh) {
      const p = chatProvider(id)
      if (!p) throw new Error('Provedor não encontrado.')
      if (refresh) invalidateModels(id)
      const models = await listModels(p)
      return { models, fetchedAt: modelsFetchedAt(id) ?? Date.now() }
    },
    applyRoot: (chatId, cwd) => o.applyRoot(chatId, cwd)
  }
}

/** Controle remoto: a lista de um provedor de API buscada aqui (host celular ou antigo). */
export async function localModelsOf(providerId: string, refresh: boolean): Promise<ModelList> {
  const p = providersRepo.get(providerId)
  if (!p) throw new Error('Provedor não encontrado.')
  if (refresh) invalidateModels(providerId)
  return listModels(p)
}

type ModelList = Awaited<ReturnType<typeof listModels>>
