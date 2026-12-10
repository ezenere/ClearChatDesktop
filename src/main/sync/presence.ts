// Presença dos aparelhos (docs/SYNC_PROTOCOL.md §24, desde 1.29.0) — lado do computador: manda o
// estado deste aparelho (`presence.update`: usuário ativo, conversa à vista, pendências dos chats que
// ele executa), guarda a presença dos outros aparelhos (`welcome.presence` / `presence`) para os
// avisos push do host (§24.4, em push.ts) e monta os avisos dentro do app das pendências dos outros
// (§24.5). Só memória. Sem Electron (a tela/janela vêm de fora, em sync/index.ts).
import type { AgentEvent } from '@shared/types'
import type { AttentionNoticeView } from '@shared/sync'
import {
  attentionChanges,
  attentionText,
  normalizePresenceState,
  parseDevicePresence,
  PRESENCE_CAP,
  PRESENCE_DEBOUNCE_MS,
  samePresence,
  type AttentionItem,
  type AttentionKind,
  type DevicePresence,
  type PresenceState,
  type PresenceView,
  type RemoteAttention
} from '@shared/presence'
import { WsRequestError } from './ws'
import type { SyncEngine } from './engine'

/** Reavaliação periódica (ocioso ≥ AWAY_IDLE_S não tem evento). */
const REFRESH_MS = 15_000
/** `rate_limited` no presence.update: reenvia o estado atual depois disto. */
const RATE_RETRY_MS = 5_000

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export interface PresenceTiming {
  debounceMs?: number
  refreshMs?: number
  rateRetryMs?: number
}

interface Notice extends RemoteAttention {
  text: string
  live: boolean
}

export class PresenceSync {
  private readonly engine: SyncEngine
  /** A cap `presence` voltou no welcome da conexão atual (§24.1). */
  private accepted = false
  private online = false
  /** Geração da conexão (respostas de uma conexão velha são ignoradas). */
  private gen = 0
  /** Presença dos outros aparelhos (só os online). */
  private devices = new Map<string, DevicePresence>()
  /** Pendências do runner local (request_id → item), pelos eventos *-requested / *-resolved. */
  private requests = new Map<string, AttentionItem>()
  private lastSent: PresenceState | null = null
  /** Estado recusado pelo servidor (invalid_request): não repete o mesmo. */
  private rejected: PresenceState | null = null
  private inflight: number | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null
  /** Última visão local (presente + conversa à vista) — mudou → o push reconfere as pendências. */
  private lastLocal = ''
  /** Avisos dentro do app (request_id → aviso), na ordem de chegada. */
  private notices = new Map<string, Notice>()
  /** Pendências que não geram aviso (chegaram com o chat à vista; o chat foi aberto aqui). */
  private suppressed = new Set<string>()
  private emittedNotices = '[]'
  private readonly t: Required<PresenceTiming>

  constructor(engine: SyncEngine, timing: PresenceTiming = {}) {
    this.engine = engine
    this.t = {
      debounceMs: timing.debounceMs ?? PRESENCE_DEBOUNCE_MS,
      refreshMs: timing.refreshMs ?? REFRESH_MS,
      rateRetryMs: timing.rateRetryMs ?? RATE_RETRY_MS
    }
  }

  /** Conectado com a cap aceita: o host usa as regras da §24.4 e manda `presence.update`. */
  enabled(): boolean {
    return this.accepted && this.online
  }

  // ---------------- ciclo de vida ----------------

  start(): void {
    // pendências que já existiam no runner (desbloqueio / sync religado)
    this.requests.clear()
    const r = this.engine.deps.runner
    try {
      for (const a of r?.approvals() ?? []) this.addRequest(a.id, a.chatId, 'approval')
      for (const q of r?.questions() ?? []) this.addRequest(q.id, q.chatId, 'question')
      for (const x of r?.retries() ?? []) this.addRequest(x.id, x.chatId, 'retry')
    } catch {
      /* runner sem as listas: só os eventos */
    }
    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => this.refresh(), this.t.refreshMs)
      this.tickTimer.unref?.()
    }
  }

  /** Sync parado (logout, bloqueio): esquece tudo. */
  stop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer)
    this.tickTimer = null
    this.onDisconnect()
    this.requests.clear()
    this.suppressed.clear()
    this.notices.clear()
    this.emitNotices()
  }

  onWelcome(w: Record<string, unknown>): void {
    this.gen++
    this.clearTimers()
    this.inflight = null
    this.lastSent = null
    this.rejected = null
    this.online = true
    this.accepted = Array.isArray(w.caps) && (w.caps as unknown[]).includes(PRESENCE_CAP)
    this.devices.clear()
    if (!this.accepted) {
      this.notices.clear()
      this.emitNotices()
      return
    }
    const added: RemoteAttention[] = []
    for (const raw of Array.isArray(w.presence) ? w.presence : []) {
      const d = parseDevicePresence(raw)
      if (!d || !d.online || d.device_id === this.engine.deviceId) continue
      this.devices.set(d.device_id, d)
      added.push(...attentionChanges([], d).added)
    }
    // avisos de antes da queda: ficam os que continuam pendentes
    const now = new Set<string>()
    for (const d of this.devices.values()) for (const a of d.attention) now.add(a.request_id)
    for (const id of [...this.notices.keys()]) if (!now.has(id)) this.notices.delete(id)
    for (const id of [...this.suppressed]) if (!now.has(id)) this.suppressed.delete(id)
    for (const a of added) this.addNotice(a)
    this.afterOthers()
    // §24.2: o estado inteiro logo depois do welcome
    void this.flush()
  }

  /** Conexão caiu: a presença dos outros não vale mais (os avisos esperam o próximo welcome). */
  onDisconnect(): void {
    this.gen++
    this.online = false
    this.accepted = false
    this.inflight = null
    this.clearTimers()
    this.devices.clear()
  }

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.timer = this.retryTimer = null
  }

  // ---------------- outros aparelhos ----------------

  /** Evento `presence` (§24.3). */
  onEvent(f: Record<string, unknown>): void {
    if (!this.enabled()) return
    const d = parseDevicePresence(f)
    if (!d || d.device_id === this.engine.deviceId) return
    const prev = this.devices.get(d.device_id)?.attention ?? []
    const { added, removed } = attentionChanges(prev, d)
    if (d.online) this.devices.set(d.device_id, d)
    else this.devices.delete(d.device_id)
    for (const id of removed) {
      this.notices.delete(id)
      this.suppressed.delete(id)
    }
    for (const a of added) this.addNotice(a)
    this.afterOthers()
  }

  /** Presença dos outros aparelhos (online). */
  others(): DevicePresence[] {
    return [...this.devices.values()]
  }

  /** O que o host sabe agora (§24.4). */
  view(): PresenceView {
    return { hostPresent: this.present(), hostChats: this.shownChats(), others: this.others() }
  }

  private afterOthers(): void {
    this.dropShownNotices()
    this.emitNotices()
    this.notifyPush()
  }

  private notifyPush(): void {
    try {
      this.engine.push.onPresenceChanged()
    } catch (e) {
      this.engine.log('push', errMsg(e))
    }
  }

  // ---------------- este aparelho ----------------

  /** §22.5: ausente = bloqueado/suspenso/ocioso; sem como saber = presente. */
  private present(): boolean {
    try {
      return this.engine.deps.presence?.() !== 'away'
    } catch {
      return true
    }
  }

  /** Conversa à vista: o chat aberto na tela, com a janela visível e não minimizada. */
  shownChats(): string[] {
    let visible: boolean
    try {
      visible = this.engine.deps.windowVisible?.() ?? true
    } catch {
      visible = true
    }
    const chat = this.engine.host.activeChat()
    return visible && chat ? [chat] : []
  }

  /** Estado a mandar (§24.2): as pendências só dos chats que este aparelho executa. */
  localState(): PresenceState {
    return normalizePresenceState({
      active: this.present(),
      chats: this.shownChats(),
      attention: [...this.requests.values()].filter((a) => this.engine.host.hostsHere(a.chat_id))
    })
  }

  /**
   * Algo local pode ter mudado (tela bloqueada/desbloqueada, suspensão, janela minimizada/restaurada,
   * foco, chat aberto, pendência nova/resolvida, ou o relógio periódico): reconfere e manda se mudou.
   */
  refresh(): void {
    const local = JSON.stringify([this.present(), this.shownChats()])
    if (local !== this.lastLocal) {
      this.lastLocal = local
      if (this.dropShownNotices()) this.emitNotices()
      if (this.enabled()) this.notifyPush()
    }
    this.schedule()
  }

  /** Eventos do runner local (os mesmos que o PushNotifier vê). */
  onAgentEvent(e: AgentEvent): void {
    switch (e.type) {
      case 'approval-requested':
        this.addRequest(e.request.id, e.request.chatId, 'approval')
        break
      case 'question-requested':
        this.addRequest(e.request.id, e.request.chatId, 'question')
        break
      case 'retry-requested':
        this.addRequest(e.request.id, e.request.chatId, 'retry')
        break
      case 'approval-resolved':
      case 'question-resolved':
      case 'retry-resolved':
        if (!this.requests.delete(e.id)) return
        break
      default:
        return
    }
    this.schedule()
  }

  private addRequest(id: string, chatId: string, kind: AttentionKind): void {
    if (id && chatId) this.requests.set(id, { chat_id: chatId, kind, request_id: id })
  }

  // ---------------- envio (§24.2) ----------------

  private schedule(): void {
    if (!this.enabled() || this.timer || this.retryTimer || this.inflight === this.gen) return
    if (this.lastSent && samePresence(this.localState(), this.lastSent)) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, this.t.debounceMs)
    this.timer.unref?.()
  }

  private async flush(): Promise<void> {
    if (!this.enabled() || this.inflight === this.gen) return
    const st = this.localState()
    if (this.lastSent && samePresence(st, this.lastSent)) return
    if (this.rejected && samePresence(st, this.rejected)) return
    const gen = this.gen
    this.inflight = gen
    let retry = false
    try {
      await this.engine.ws.request('presence.update', {
        active: st.active,
        chats: st.chats,
        attention: st.attention
      })
      if (gen === this.gen) this.lastSent = st
    } catch (e) {
      if (gen !== this.gen) return
      const code = e instanceof WsRequestError ? e.code : ''
      if (code === 'rate_limited') retry = true
      else if (code === 'invalid_request') this.rejected = st
      this.engine.log('presence.update', code || errMsg(e))
    } finally {
      if (gen === this.gen) {
        this.inflight = null
        if (retry) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null
            void this.flush()
          }, this.t.rateRetryMs)
          this.retryTimer.unref?.()
        } else this.schedule()
      }
    }
  }

  // ---------------- avisos dentro do app (§24.5) ----------------

  private addNotice(a: RemoteAttention): void {
    if (this.notices.has(a.request_id) || this.suppressed.has(a.request_id)) return
    // pendência de um chat que este aparelho está mostrando: não vira aviso (nem depois)
    if (this.shownChats().includes(a.chat_id)) {
      this.suppressed.add(a.request_id)
      return
    }
    const { title, live } = this.titleOf(a.chat_id)
    this.notices.set(a.request_id, {
      ...a,
      text: attentionText(a.kind, a.device_name, title),
      live
    })
  }

  /** Chat aberto aqui (à vista): os avisos dele saem e não voltam. */
  private dropShownNotices(): boolean {
    const shown = this.shownChats()
    if (!shown.length) return false
    let changed = false
    for (const [id, n] of [...this.notices])
      if (shown.includes(n.chat_id)) {
        this.notices.delete(id)
        this.suppressed.add(id)
        changed = true
      }
    return changed
  }

  /** Título do chat neste aparelho, ou o do anúncio ao vivo (§23); sem título conhecido → null. */
  private titleOf(chatId: string): { title: string | null; live: boolean } {
    try {
      const row = this.engine.conn.prepare('SELECT title FROM chats WHERE id = ?').get(chatId) as
        { title: string | null } | undefined
      if (row) return { title: row.title?.trim() || null, live: false }
    } catch {
      /* sem banco: segue */
    }
    const e = this.engine.liveViewer.entry(chatId)
    if (e) return { title: e.info.title?.trim() || null, live: true }
    return { title: null, live: false }
  }

  /** Avisos para a tela: um por (aparelho, chat, tipo) — a chave é a pendência mais antiga. */
  noticeViews(): AttentionNoticeView[] {
    const out: AttentionNoticeView[] = []
    const groups = new Set<string>()
    for (const n of this.notices.values()) {
      const g = `${n.device_id}|${n.chat_id}|${n.kind}`
      if (groups.has(g)) continue
      groups.add(g)
      out.push({
        key: n.request_id,
        chatId: n.chat_id,
        kind: n.kind,
        deviceId: n.device_id,
        text: n.text,
        live: n.live
      })
    }
    return out
  }

  private emitNotices(): void {
    const list = this.noticeViews()
    const sig = JSON.stringify(list)
    if (sig === this.emittedNotices) return
    this.emittedNotices = sig
    this.engine.emit({ type: 'sync-attention', notices: list })
  }
}
