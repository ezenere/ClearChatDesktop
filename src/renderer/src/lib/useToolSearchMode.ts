// Busca nativa de tools (protocolo 1.12.0): o modo efetivo de envio das tools de um chat/persona,
// calculado no main com o mesmo resolvedor da request (IPC `agent.toolSearchMode`). Recalcula
// quando a config muda (modelo, provedor, compactação, tools…) e quando o chat muda (uma queda
// para a versão local no meio do turno, mídia nova no histórico).
// Chat que roda em outro dispositivo (1.28.0, §8.6 "Ambiente do host"): o modo é o que o HOST
// informou no `host.env` (catálogo, histórico e falhas lembradas são os de lá) — sem o detalhe das
// definições (as prévias `</>` montadas aqui ficam escondidas nesse caso).
import { useEffect, useMemo, useState } from 'react'
import type { ToolSearchModeView } from '@shared/toolSearch'
import type { ChatConfig } from '@shared/types'
import { api } from './api'
import { useChatEnv } from './chatEnv'
import { hostToolSearchView } from './hostEnv'
import { useStore } from '../store'

export function useToolSearchMode(
  cfg: ChatConfig,
  chatId?: string | null
): ToolSearchModeView | null {
  const { remote, env } = useChatEnv()
  const isRemote = !!remote && (!chatId || remote.chatId === chatId)
  const [view, setView] = useState<ToolSearchModeView | null>(null)
  const touched = useStore((s) =>
    chatId ? (s.chats.find((c) => c.id === chatId)?.updatedAt ?? 0) : 0
  )
  const key = `${chatId ?? ''}|${touched}|${JSON.stringify(cfg)}`
  useEffect(() => {
    if (isRemote) return
    let alive = true
    api.agent
      .toolSearchMode({ chatId: chatId ?? null, cfg })
      .then((v) => alive && setView(v))
      .catch(() => alive && setView(null))
    return () => {
      alive = false
    }
    // a chave já resume chatId + cfg + última alteração do chat
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, isRemote])
  const hostView = useMemo(
    () => (isRemote ? hostToolSearchView(cfg, env) : null),
    [isRemote, cfg, env]
  )
  return isRemote ? hostView : view
}
