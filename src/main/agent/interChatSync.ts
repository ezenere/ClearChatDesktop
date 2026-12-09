// Ponte entre o runner (list_chats / send_to_chat) e o sync para mensagens entre chats de
// DISPOSITIVOS DIFERENTES (protocolo 1.26.0, docs/SYNC_PROTOCOL.md §8.6 "Destinos entre dispositivos").
// Só tipos e o ponto de instalação — sem Electron e sem importar o runner nem o motor do sync: quem
// implementa é `sync/interChat.ts`, instalado por `sync/index.ts`; sem sync instalado, tudo é local.
import type { InterChatSendMeta } from '@shared/interChat'
import type { ChatConfig } from '@shared/types'
import type { ChatListEntry } from '../tools/util'

/** Chat só ao vivo de OUTRO dispositivo (anúncio, §23.4) — destino possível do send_to_chat. */
export interface RemoteLiveChat {
  id: string
  title: string
  model: string
  status: ChatListEntry['status']
  updatedAt: number
  /** Nome do dispositivo que executa o chat. */
  device: string
  /** Host `online` e fora da tolerância/reconexão: aparece no list_chats e recebe mensagens. */
  available: boolean
}

/** Como o chat de destino é entregue. `local` = neste dispositivo (entrega de sempre). */
export type InterChatPlan =
  | { kind: 'local' }
  | {
      kind: 'remote'
      /** Nome do dispositivo que executa o destino. */
      hostName: string
      /** Chat só ao vivo (senão: online, host `online` em outro dispositivo). */
      live: boolean
      /**
       * O destino tem o `send_to_chat`? Só sabido para chat ao vivo (config lida do host);
       * `undefined` = o runner confere pela cópia local do chat.
       */
      canSendToChat?: boolean
      /** Manda a mensagem ao host (comando `send` com `meta` inter-chat). Lança com o motivo da recusa. */
      deliver: (text: string, meta: InterChatSendMeta) => Promise<{ queued: boolean }>
    }

/** Onde um chat guardado neste dispositivo roda, para o list_chats. */
export type ChatPlacement =
  | { kind: 'here' }
  /** Executado agora por outro dispositivo `online`: vai à seção "Rodam em outros dispositivos". */
  | { kind: 'elsewhere'; device: string; status: ChatListEntry['status'] }
  /** Host offline/em tolerância, chat divergente ou sem conexão com o servidor: fora da lista. */
  | { kind: 'hidden' }

export interface InterChatSync {
  /** Onde o chat (guardado aqui) roda — list_chats. */
  placement(chatId: string): ChatPlacement
  /** Chats só ao vivo de outros dispositivos conhecidos (`available` false = reconectando). */
  liveChats(): RemoteLiveChat[]
  /**
   * Decide a entrega: local ou comando ao host (online em outro dispositivo, ou só ao vivo). Lança
   * com o motivo quando não dá para entregar (host offline, divergente, sem conexão…) — NUNCA cai em
   * entrega local para um chat executado em outro lugar (criaria conteúdo só daqui, §9).
   */
  plan(chatId: string, mainSessionId: string | null): Promise<InterChatPlan>
  /**
   * O chat de ORIGEM é alcançável a partir de outro dispositivo (online com o registro no servidor, ou
   * só ao vivo anunciado)? Decide a dica "se precisar responder…" do cabeçalho (§8.6, "Pode responder?").
   */
  reachable(chatId: string): boolean
}

let current: InterChatSync | null = null

/** Instalado pelo sync (`sync/index.ts`); `null` = sem sync (testes, app sem conta). */
export function setInterChatSync(s: InterChatSync | null): void {
  current = s
}

export function interChatSync(): InterChatSync | null {
  return current
}

/** `ChatConfig` basta para saber se o destino tem uma tool (a principal vê tudo o que está ligado). */
export function configHasTool(config: Pick<ChatConfig, 'enabledTools'>, tool: string): boolean {
  return ((config.enabledTools ?? []) as readonly string[]).includes(tool)
}
