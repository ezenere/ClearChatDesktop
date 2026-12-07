// Trocar o modelo de um subagente (pílula do modelo na subsessão, 2026-12-07). PURO (main e
// renderer). A subsessão guarda o próprio par provedor/modelo (`session.providerId`/`model`) e a
// sessão é conteúdo do chat: só o dispositivo que o executa grava (sincroniza pelo caminho normal).
// Não há comando remoto para isso — no controle remoto o seletor fica desabilitado com o motivo.
import type { ChatHostInfo } from './sync'
import type { ModelRef } from './models'

/** Por que ESTE dispositivo não pode trocar o modelo de um subagente agora (null = pode). */
export function subagentModelBlock(
  info: Pick<ChatHostInfo, 'mode' | 'host' | 'live'> | null | undefined
): string | null {
  if (!info) return null
  if (info.live?.role === 'viewer')
    return `Chat ao vivo de ${info.live.hostName}: o modelo do subagente só pode ser trocado lá.`
  const host = info.host?.name || 'outro dispositivo'
  switch (info.mode) {
    case 'remote':
      return `Este chat roda em ${host}: o modelo do subagente só pode ser trocado lá.`
    case 'host-offline':
      return `${host}, onde este chat roda, está offline — use “Executar neste dispositivo” para trocar aqui.`
    case 'diverged':
      return 'Chat divergente: escolha qual versão manter antes de trocar o modelo.'
    default:
      return null
  }
}

/** Limite do id do modelo aceito do renderer (ids reais têm bem menos). */
const MODEL_MAX = 300

/** Valida o par vindo do renderer (null = inválido). */
export function parseSubagentModelRef(v: unknown): ModelRef | null {
  if (!v || typeof v !== 'object') return null
  const { providerId, model } = v as Record<string, unknown>
  if (typeof providerId !== 'string' || typeof model !== 'string') return null
  const p = providerId.trim()
  const m = model.trim()
  if (!p || !m || m.length > MODEL_MAX) return null
  return { providerId: p, model: m }
}
