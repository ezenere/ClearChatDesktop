// Login OAuth de um conector fora dos componentes: a linha da lista e a página do conector mostram o
// mesmo "Aguardando o navegador…" e o mesmo erro — trocar de página no meio do login não o perde.
import { useSyncExternalStore } from 'react'
import { api } from '../../lib/api'
import { useStore } from '../../store'

export interface McpLoginState {
  /** Navegador aberto, esperando o usuário terminar (ou cancelar). */
  waiting: boolean
  /** Falha do último login (cancelar não conta como erro). */
  error: string | null
}

const IDLE: McpLoginState = { waiting: false, error: null }
const states = new Map<string, McpLoginState>()
const cancelled = new Set<string>()
const listeners = new Set<() => void>()

function put(id: string, s: McpLoginState): void {
  states.set(id, s)
  for (const l of listeners) l()
}

function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

/** Abre o login no navegador e espera (até o main desistir ou o usuário cancelar). */
export async function mcpLogin(id: string): Promise<void> {
  cancelled.delete(id)
  put(id, { waiting: true, error: null })
  const { run, loadMcp } = useStore.getState()
  const r = await run(() => api.mcp.login(id), 'Falha ao entrar')
  put(id, { waiting: false, error: r && !r.ok && !cancelled.has(id) ? r.error : null })
  await loadMcp()
}

export function cancelMcpLogin(id: string): void {
  cancelled.add(id)
  void useStore.getState().run(() => api.mcp.cancelLogin(id))
}

export function useMcpLogin(id: string): McpLoginState {
  return useSyncExternalStore(subscribe, () => states.get(id) ?? IDLE)
}
