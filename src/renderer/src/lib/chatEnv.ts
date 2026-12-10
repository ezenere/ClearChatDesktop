// Ambiente do chat na tela (protocolo 1.28.0, §8.6 "Ambiente do host"): num chat que roda em OUTRO
// dispositivo, as opções e avisos que dependem da máquina (provedores e modelos, raiz e home, sandbox,
// skills, conectores, cota, tipo de aparelho) vêm do host — o `ChatEnvProvider`
// (components/ChatEnvProvider.tsx) em volta da tela do
// chat e das configurações dele entrega isso a quem estiver dentro (seletores de modelo, linha de
// informações do modelo, medidor de contexto, anéis da cota…). Chat deste computador (ou fora de um
// provider, como o editor de persona) → `remote: null` e tudo como antes. Cache só em memória (store:
// `hostEnvs` / `hostModels`); pede ao abrir as configurações (`refresh`), um seletor de modelo ou a
// pílula, e quando o host muda (ou volta). As regras puras ficam em lib/hostEnv.ts.
import { createContext, useContext, useEffect, useMemo } from 'react'
import type { HostEnv } from '@shared/hostEnv'
import type { Chat, ModelInfo } from '@shared/types'
import { useStore, type ModelsEntry } from '../store'
import {
  hostEnvKey,
  hostHome,
  hostIsPhone,
  hostModelsKey,
  hostPickerProviders,
  remoteChatOf,
  type HostEnvEntry,
  type RemoteChat
} from './hostEnv'
import type { PickerModels, PickerProvider } from './modelPicker'

export interface ChatEnv {
  /** null = este computador executa o chat (ou não há chat): a tela fica como sempre foi. */
  remote: RemoteChat | null
  entry: HostEnvEntry | null
  /** A resposta do host (ou a deduzida pela plataforma) — a última desta execução. */
  env: HostEnv | null
  /** O host é um celular. */
  phone: boolean
}

const LOCAL: ChatEnv = { remote: null, entry: null, env: null, phone: false }
/** O ambiente em volta (o provider fica em components/ChatEnvProvider.tsx). */
export const ChatEnvCtx = createContext<ChatEnv>(LOCAL)

/** O chat roda em outro dispositivo? (sem pedir nada ao host) */
export function useRemoteChat(chatId: string | null | undefined): RemoteChat | null {
  const chat = useStore((s) => (chatId ? s.chats.find((c) => c.id === chatId) : undefined))
  const info = useStore((s) => (chatId ? s.chatHosts[chatId] : undefined))
  const live = chat?.liveViewer
  const r = remoteChatOf(chat ? { id: chat.id, liveViewer: live } : null, info)
  const sig = r ? JSON.stringify(r) : ''
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => r, [sig])
}

/**
 * Ambiente do host de um chat remoto: pede se ainda não houver resposta desta execução, quando o
 * host muda ou volta, e — com `refresh` — de novo ao montar (abrir as configurações do chat).
 */
export function useHostEnv(chatId: string | null | undefined, refresh = false): ChatEnv {
  const remote = useRemoteChat(chatId)
  const key = remote ? hostEnvKey(remote) : ''
  const entry = useStore((s) => (key ? s.hostEnvs[key] : undefined)) ?? null
  const load = useStore((s) => s.loadHostEnv)
  const offline = remote?.offline ?? true
  useEffect(() => {
    // host offline: o main responde na hora (sem rede) e a última resposta desta execução fica
    if (key && chatId) void load(chatId, refresh && !offline)
  }, [key, chatId, offline, refresh, load])
  return useMemo(
    () =>
      remote
        ? {
            remote,
            entry,
            env: entry?.env ?? null,
            phone: hostIsPhone(remote, entry?.env ?? null)
          }
        : LOCAL,
    [remote, entry]
  )
}

/** O ambiente do chat em volta (fora de um `ChatEnvProvider` = local). */
export const useChatEnv = (): ChatEnv => useContext(ChatEnvCtx)

/**
 * A lista de modelos de um provedor como o chat a vê: num chat remoto, a do HOST (cache por host e
 * provedor); senão, a deste computador. Pede a lista ao montar (sem forçar), como antes.
 */
export function useModelsEntry(
  providerId: string | null | undefined,
  opts: { load?: boolean } = {}
): ModelsEntry | undefined {
  const { remote } = useChatEnv()
  const key = remote && providerId ? hostModelsKey(remote, providerId) : ''
  const local = useStore((s) => (!remote && providerId ? s.models[providerId] : undefined))
  const host = useStore((s) => (key ? s.hostModels[key] : undefined))
  const loadLocal = useStore((s) => s.loadModels)
  const loadHost = useStore((s) => s.loadHostModels)
  const chatId = remote?.chatId ?? null
  const load = opts.load !== false
  useEffect(() => {
    if (!load || !providerId) return
    if (chatId) void loadHost(chatId, providerId)
    else void loadLocal(providerId)
  }, [load, providerId, key, chatId, loadHost, loadLocal])
  return remote ? host : local
}

/** ModelInfo de um par provedor + modelo (do host num chat remoto). */
export function useModelInfo(
  providerId: string | null | undefined,
  model: string | null | undefined,
  opts: { load?: boolean } = {}
): ModelInfo | undefined {
  const entry = useModelsEntry(providerId, opts)
  return model ? entry?.list.find((m) => m.id === model) : undefined
}

/**
 * A raiz do chat para EXIBIR e a home para abreviar ("~/…"): num chat remoto, as do HOST (a resposta
 * do `host.env`, senão o `hostCwd` do registro / anúncio); host celular = sem raiz. Chat local → a
 * config e a home deste computador, como sempre.
 */
export function useChatRoot(chat: Pick<Chat, 'id' | 'config' | 'liveViewer'>): {
  cwd: string | null
  home: string | null
  remote: boolean
  phone: boolean
} {
  const { remote, env, phone } = useChatEnv()
  const info = useStore((s) => s.chatHosts[chat.id])
  const homeDir = useStore((s) => s.homeDir)
  if (!remote || remote.chatId !== chat.id)
    return { cwd: chat.config.cwd, home: homeDir, remote: false, phone: false }
  if (phone) return { cwd: null, home: null, remote: true, phone: true }
  const fromState =
    remote.kind === 'live'
      ? chat.config.cwd || null
      : info?.hostCwd && info.hostCwd.deviceId === remote.hostId
        ? info.hostCwd.path
        : null
  const fromEnv = env?.source === 'host' ? (env.root?.cwd ?? null) : null
  return { cwd: fromEnv ?? fromState, home: hostHome(env), remote: true, phone: false }
}

/** Nome legível do modelo num chat remoto: a lista do host; num chat ao vivo, o do anúncio. */
export function useRemoteModelName(
  providerId: string | null | undefined,
  model: string | null | undefined
): string | undefined {
  const { remote } = useChatEnv()
  const info = useModelInfo(remote ? providerId : null, model, { load: false })
  const live = useStore((s) =>
    remote?.kind === 'live' ? s.liveChats.find((c) => c.chatId === remote.chatId) : undefined
  )
  if (!remote || !model) return undefined
  if (info?.name && info.name !== model) return info.name
  const ln = live?.model.model === model ? live.model.modelName : null
  return ln && ln !== model ? ln : undefined
}

/**
 * Fonte do seletor de modelo num chat remoto: os provedores do host (os indisponíveis com o motivo)
 * e as listas como o host as vê. Abrir o seletor pede de novo o ambiente e as listas; "Recarregar"
 * pede ao host que busque de novo. Chat local → null (a fonte de sempre).
 */
export function useHostPickerSource(enabled: boolean): {
  providers: PickerProvider[]
  models: Record<string, PickerModels | undefined>
  load: (providerId: string, force?: boolean) => void
  onOpen: () => void
} | null {
  const { remote, env } = useChatEnv()
  const providers = useStore((s) => s.providers)
  const hostModels = useStore((s) => s.hostModels)
  const loadHost = useStore((s) => s.loadHostModels)
  const loadEnv = useStore((s) => s.loadHostEnv)
  return useMemo(() => {
    if (!enabled || !remote) return null
    const list = hostPickerProviders(providers, env, remote.hostName)
    const usable = (id: string): boolean => !list.find((p) => p.id === id)?.unavailable
    const models: Record<string, PickerModels | undefined> = {}
    for (const p of list) models[p.id] = hostModels[hostModelsKey(remote, p.id)]
    return {
      providers: list,
      models,
      load: (id, force) => {
        if (usable(id)) void loadHost(remote.chatId, id, !!force, !!force)
      },
      onOpen: () => {
        if (remote.offline) return
        void loadEnv(remote.chatId, true)
        for (const p of list) if (!p.unavailable) void loadHost(remote.chatId, p.id, true)
      }
    }
  }, [enabled, remote, env, providers, hostModels, loadHost, loadEnv])
}
