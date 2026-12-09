// Mensagens entre chats de DISPOSITIVOS DIFERENTES — lado do sync (protocolo 1.26.0, docs/SYNC_PROTOCOL.md
// §8.6 "Destinos entre dispositivos" e §23.7). Implementa a ponte `InterChatSync` do runner sobre o
// motor do sync, sem Electron (testado contra o servidor falso em e2e/interChatDevices.test.ts):
//   - quais chats rodam AGORA em outro dispositivo (online com host `online`; só ao vivo anunciados);
//   - a decisão de entrega (local × comando `send` ao host) e o `send` em si;
//   - se o chat de origem é alcançável por outro dispositivo (a dica "se precisar responder…").
// Nunca espera resposta de outro dispositivo; sem fila: host offline/em tolerância → falha com o motivo.
import type { InterChatSendMeta } from '@shared/interChat'
import type { LiveChatView } from '@shared/sync'
import {
  configHasTool,
  type ChatPlacement,
  type InterChatPlan,
  type InterChatSync,
  type RemoteLiveChat
} from '../agent/interChatSync'
import type { ChatListEntry } from '../tools/util'
import { NoHostError } from './host'
import type { SyncEngine } from './engine'

function liveStatus(v: LiveChatView): ChatListEntry['status'] {
  if (v.status === 'running') return 'running'
  if (v.status !== 'waiting') return 'idle'
  if (v.pending.approvals > 0) return 'awaiting_approval'
  if (v.pending.retries > 0 && !v.pending.questions) return 'awaiting_retry'
  return 'awaiting_input'
}

export function createInterChatSync(getEngine: () => SyncEngine | null): InterChatSync {
  /** O motor com conta pronta; sem ele (deslogado/bloqueado) tudo é deste dispositivo. */
  const eng = (): SyncEngine | null => {
    const e = getEngine()
    return e && e.active ? e : null
  }

  const sendTo = async (
    e: SyncEngine,
    chatId: string,
    sessionId: string,
    text: string,
    meta: InterChatSendMeta
  ): Promise<{ queued: boolean }> => {
    try {
      const r = await e.host.sendCommand(chatId, 'send', {
        sessionId,
        text,
        attachments: [],
        skills: [],
        createdAt: Date.now(),
        meta
      })
      return { queued: !!r.queued }
    } catch (err) {
      // o servidor diz que o chat ficou sem host entre a decisão e o envio: nunca entrega aqui
      // (criaria conteúdo só deste dispositivo — §9); sem fila
      if (err instanceof NoHostError)
        throw new Error('esse chat ficou sem host agora — tente de novo em instantes.', {
          cause: err
        })
      throw err
    }
  }

  return {
    placement(chatId): ChatPlacement {
      const e = eng()
      if (!e) return { kind: 'here' }
      switch (e.host.mode(chatId)) {
        case 'remote':
          return {
            kind: 'elsewhere',
            device: e.host.hostName(chatId),
            status: e.host.info(chatId).running ? 'running' : 'idle'
          }
        // host offline / divergente: o envio falha, então o chat nem entra na lista
        case 'host-offline':
        case 'diverged':
          return { kind: 'hidden' }
        // sem conexão com o servidor: o que roda em outro lugar não recebe mensagem
        case 'offline':
          return e.host.hostedElsewhere(chatId) ? { kind: 'hidden' } : { kind: 'here' }
        default:
          return { kind: 'here' }
      }
    },

    liveChats(): RemoteLiveChat[] {
      const e = eng()
      if (!e) return []
      return e.liveViewer
        .views()
        .filter((v) => e.host.isViewerChat(v.chatId))
        .map((v) => ({
          id: v.chatId,
          title: v.title,
          model: v.model.modelName || v.model.model || '',
          status: liveStatus(v),
          updatedAt: v.updatedAt,
          device: v.host.name,
          available: v.host.status === 'online' && !v.settling
        }))
    },

    async plan(chatId, mainSessionId): Promise<InterChatPlan> {
      const e = eng()
      if (!e) return { kind: 'local' }
      const name = e.host.hostName(chatId)
      const mode = e.host.mode(chatId)
      // chat só ao vivo de OUTRO dispositivo (§23.7): comandos ao host, nunca entrega local
      if (e.host.isViewerChat(chatId)) {
        if (mode === 'offline')
          throw new Error(
            `sem conexão com o servidor, e esse chat roda em outro dispositivo (${name}).`
          )
        if (mode !== 'remote')
          throw new Error(
            `o dispositivo que executa esse chat (${name}) está offline ou reconectando.`
          )
        // sessão principal e tools do destino, lidas do host (com o `epoch` ao vivo conferido)
        const peek = await e.liveViewer.peekChat(chatId)
        return {
          kind: 'remote',
          hostName: name,
          live: true,
          canSendToChat: configHasTool(peek.config, 'send_to_chat'),
          deliver: (text, meta) => sendTo(e, chatId, peek.mainSessionId, text, meta)
        }
      }
      if (mode === 'remote') {
        if (!mainSessionId) throw new Error('o chat não tem sessão principal aqui.')
        return {
          kind: 'remote',
          hostName: name,
          live: false,
          deliver: (text, meta) => sendTo(e, chatId, mainSessionId, text, meta)
        }
      }
      if (mode === 'host-offline')
        throw new Error(`o dispositivo que executa esse chat (${name}) está offline.`)
      if (mode === 'diverged')
        throw new Error('esse chat está divergente (o usuário precisa escolher a versão).')
      if (mode === 'offline' && e.host.hostedElsewhere(chatId))
        throw new Error(
          `sem conexão com o servidor, e esse chat roda em outro dispositivo (${name}).`
        )
      return { kind: 'local' }
    },

    reachable(chatId): boolean {
      const e = eng()
      if (!e) return false
      const st = e.live.storage(chatId)
      if (st === null || st === 'live_pending') return false
      // "Só ao vivo" deste aparelho: alcançável só depois de anunciado e com a conexão de pé
      if (st === 'live') return e.live.isAnnounced(chatId)
      // online: precisa já estar no servidor (um chat criado agora ainda não enviado não está)
      const r = e.record('chat', chatId)
      return !!r && !r.deleted && !!r.base
    }
  }
}
