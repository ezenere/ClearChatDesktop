// Liga a linha de situação do `list_models` (tools/providerStatusLine.ts) às fontes reais do app: a
// cota guardada/lida das assinaturas (engines/quota.ts), a última falha e o último sucesso de cada
// provedor (providerStatus.ts) e o saldo/uso do OpenRouter (tools/openrouterInfo.ts — a chave do
// próprio provedor, `GET /key`; nunca logada). A lógica está nos módulos puros (testados); aqui só a
// fiação, que precisa do Electron.
import { providerKind } from '@shared/providerKinds'
import type { Provider } from '@shared/types'
import { adapterFor } from './agent/adapters'
import { chatgptQuota, chatgptQuotaRead, engineQuota, engineQuotaPeek } from './engines/quota'
import { providerStatus } from './providerStatus'
import { createOpenRouterReader } from './tools/openrouterInfo'
import { providerStatusLine, type StatusDeps } from './tools/providerStatusLine'

const openrouter = createOpenRouterReader()

/** O provedor completo de uma linha de situação (`ModelSource.status`). */
const byId = new Map<string, Provider>()

const deps: StatusDeps = {
  record: (id) => providerStatus.get(id),
  peekQuota: (p) =>
    p.kind === 'chatgpt'
      ? chatgptQuota(p.id)
      : p.kind === 'claude-code' || p.kind === 'antigravity'
        ? engineQuotaPeek(p.kind)
        : null,
  readQuota: (p) =>
    p.kind === 'chatgpt'
      ? chatgptQuotaRead(p.id)
      : p.kind === 'claude-code' || p.kind === 'antigravity'
        ? engineQuota(p.kind)
        : Promise.resolve(null),
  openrouter: async (p) => {
    const provider = byId.get(p.id)
    // sem chave não há o que consultar (a API responderia 401)
    if (!provider?.apiKey) return null
    return openrouter(provider.baseUrl, adapterFor(providerKind(provider)).getHeaders(provider))
  }
}

/** `ModelSource.status` de um provedor: a linha de situação (null = nada a dizer; nunca lança). */
export function providerSituation(provider: Provider): () => Promise<string | null> {
  return () => {
    byId.set(provider.id, provider)
    return providerStatusLine(
      { id: provider.id, name: provider.name, kind: providerKind(provider) },
      deps
    )
  }
}
