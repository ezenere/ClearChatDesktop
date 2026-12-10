// Provider do ambiente do chat (lib/chatEnv.ts): em volta da tela do chat e das configurações dele.
// Num chat que roda em outro dispositivo (protocolo 1.28.0, §8.6 "Ambiente do host"), entrega o
// ambiente do HOST a tudo o que está dentro; chat local → nada muda.
import type { ReactNode } from 'react'
import { ChatEnvCtx, useHostEnv } from '../lib/chatEnv'

export function ChatEnvProvider({
  chatId,
  refresh = false,
  children
}: {
  chatId: string | null | undefined
  /** Pedir de novo ao host ao montar (abrir as configurações do chat). */
  refresh?: boolean
  children: ReactNode
}): React.JSX.Element {
  const value = useHostEnv(chatId, refresh)
  return <ChatEnvCtx.Provider value={value}>{children}</ChatEnvCtx.Provider>
}
