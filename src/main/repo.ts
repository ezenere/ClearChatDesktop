// Repositórios sobre o SQLite (db.ts). Tudo síncrono (better-sqlite3).
import { environmentConfig } from '@shared/mcpEnvironment'
import { randomUUID } from 'crypto'
import { homedir } from 'os'
import { getDb } from './db'
import { indexMessage } from './searchIndex'
import { ROOT_PARENT } from './migrateBranches'
import {
  nativeRefsOfChat,
  nativeRefsOfSessions,
  releaseNativeSessions
} from './engines/nativeSessions'
import { DEFAULT_CHAT_CONFIG } from '@shared/defaults'
import { isChatProvider, providerKind } from '@shared/providerKinds'
import { migrateConfigTools } from '@shared/toolRename'
import {
  applyChatConfigPatch,
  hasOverrides,
  newInheritingChatConfig,
  type ChatPatchContext,
  type InheritConfig,
  type InheritEnv
} from '@shared/chatInherit'
import {
  chatRanOnHere,
  chatRecordFrom,
  effectiveOf,
  freezeChatsOfPreset,
  inheritEnvOf,
  migrateChatInheritance,
  presetConfigOf
} from './chatInherit'
import {
  activeLeaf,
  activePath,
  buildTree,
  pruneSel,
  selEquals,
  selKey,
  selectionToReach,
  toBranchSel,
  type BranchSel,
  type TreeMessage
} from '@shared/branches'
import {
  APPROVAL_MODES_SETTING,
  migrateApprovalConfig,
  migrateLegacyApprovals,
  migrateSmartApproveConfig
} from '@shared/approvalPolicy'
import type {
  ApiMessage,
  ApprovalItem,
  ApprovalMode,
  Chat,
  ChatParams,
  MessageMeta,
  Preset,
  Provider,
  Session,
  SessionStatus,
  StoredMessage
} from '@shared/types'
import type {
  ChatCreateInput,
  ChatUpdateInput,
  PresetInput,
  PresetPatch,
  ProviderInput,
  ProviderPatch
} from '@shared/ipc'
import {
  DEFAULT_PRESET_ICON,
  DEFAULT_PRESET_NAME,
  DEFAULT_PRESET_SETTING,
  PRESETS_SEEDED_SETTING,
  copyName,
  sanitizePresetConfig
} from '@shared/presets'
import { modelNameFor, providerNameFor, sessionProviderId } from '@shared/models'
import { modelNameNow } from './providers'
import { seedPersonas } from './seedPersonas'
import { SEED_DATA } from './seedPersonas.data'

const parse = <T>(s: string | null | undefined, fallback: T): T => {
  if (s == null) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

// ---------------- providers ----------------

interface ProviderRow {
  id: string
  name: string
  base_url: string
  kind?: string
  api_key: string
  headers_json: string
  created_at: number
}

const toProvider = (r: ProviderRow): Provider => ({
  id: r.id,
  name: r.name,
  kind: providerKind({ baseUrl: r.base_url, kind: r.kind }),
  baseUrl: r.base_url,
  apiKey: r.api_key,
  headers: parse<Record<string, string>>(r.headers_json, {}),
  createdAt: r.created_at
})

const normBaseUrl = (u: string): string => u.trim().replace(/\/+$/, '')

export const providersRepo = {
  list(): Provider[] {
    const rows = getDb()
      .prepare('SELECT * FROM providers ORDER BY created_at')
      .all() as ProviderRow[]
    return rows.map(toProvider)
  },
  get(id: string): Provider | null {
    const r = getDb().prepare('SELECT * FROM providers WHERE id = ?').get(id) as
      ProviderRow | undefined
    return r ? toProvider(r) : null
  },
  /** `id`: já conferido por quem chama (o IPC aceita o do formulário — ver providers.create). */
  create(p: ProviderInput & { id?: string }): Provider {
    const prov: Provider = {
      id: p.id ?? randomUUID(),
      name: p.name?.trim() || 'Provider',
      baseUrl: normBaseUrl(p.baseUrl ?? ''),
      kind: providerKind({ baseUrl: p.baseUrl ?? '', kind: p.kind }),
      apiKey: (p.apiKey ?? '').trim(),
      headers: p.headers ?? {},
      createdAt: Date.now()
    }
    getDb()
      .prepare(
        'INSERT INTO providers (id, name, base_url, kind, api_key, headers_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        prov.id,
        prov.name,
        prov.baseUrl,
        prov.kind,
        prov.apiKey,
        JSON.stringify(prov.headers),
        prov.createdAt
      )
    return prov
  },
  update(id: string, patch: ProviderPatch): Provider {
    const cur = providersRepo.get(id)
    if (!cur) throw new Error(`Provider não encontrado: ${id}`)
    const next: Provider = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.baseUrl !== undefined ? { baseUrl: normBaseUrl(patch.baseUrl) } : {}),
      ...(patch.kind !== undefined
        ? { kind: providerKind({ baseUrl: '', kind: patch.kind }) }
        : {}),
      ...(patch.apiKey !== undefined ? { apiKey: patch.apiKey.trim() } : {}),
      ...(patch.headers !== undefined ? { headers: patch.headers ?? {} } : {})
    }
    getDb()
      .prepare(
        'UPDATE providers SET name = ?, base_url = ?, kind = ?, api_key = ?, headers_json = ? WHERE id = ?'
      )
      .run(
        next.name,
        next.baseUrl,
        next.kind ?? providerKind(next),
        next.apiKey,
        JSON.stringify(next.headers),
        id
      )
    return next
  },
  delete(id: string): void {
    getDb().prepare('DELETE FROM providers WHERE id = ?').run(id)
  }
}

// ---------------- settings ----------------

export const settingsRepo = {
  get<T = unknown>(key: string): T | null {
    const r = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string | null } | undefined
    if (!r || r.value == null) return null
    return parse<T | null>(r.value, null)
  },
  set(key: string, value: unknown): void {
    if (value === undefined || value === null) {
      getDb().prepare('DELETE FROM settings WHERE key = ?').run(key)
      return
    }
    getDb()
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, JSON.stringify(value))
  }
}

// ---------------- sessions ----------------

interface SessionRow {
  id: string
  chat_id: string
  parent_session_id: string | null
  parent_tool_call_id: string | null
  depth: number
  model: string
  provider_id: string | null
  title: string
  task: string | null
  status: string
  created_at: number
  branch_sel_json?: string | null
}

const toSession = (r: SessionRow): Session => ({
  id: r.id,
  chatId: r.chat_id,
  parentSessionId: r.parent_session_id,
  parentToolCallId: r.parent_tool_call_id,
  depth: Math.min(2, Math.max(0, r.depth)) as 0 | 1 | 2,
  model: r.model,
  providerId: r.provider_id ?? null,
  title: r.title,
  task: r.task,
  status: r.status as SessionStatus,
  createdAt: r.created_at,
  branchSel: toBranchSel(parse<unknown>(r.branch_sel_json, {}))
})

/** Seleção do ramo ativo da sessão ({} se não existe). */
function readSel(sessionId: string): BranchSel {
  const r = getDb().prepare('SELECT branch_sel_json FROM sessions WHERE id = ?').get(sessionId) as
    { branch_sel_json: string | null } | undefined
  return toBranchSel(parse<unknown>(r?.branch_sel_json, {}))
}

function writeSel(sessionId: string, sel: BranchSel): void {
  getDb()
    .prepare('UPDATE sessions SET branch_sel_json = ? WHERE id = ?')
    .run(JSON.stringify(sel), sessionId)
}

/** Sessão principal de um chat que herda a persona: o modelo é o efetivo do chat (ao vivo). */
const withMainModel = (s: Session, model: string | null): Session =>
  model && s.depth === 0 && s.model !== model ? { ...s, model } : s

export const sessionsRepo = {
  list(chatId: string): Session[] {
    const rows = getDb()
      .prepare('SELECT * FROM sessions WHERE chat_id = ? ORDER BY created_at, rowid')
      .all(chatId) as SessionRow[]
    const main = rows.some((r) => r.depth === 0) ? inheritedMainModel(chatId) : null
    return rows.map((r) => withMainModel(toSession(r), main))
  },
  /** Subsessões criadas diretamente por `parentSessionId` (filhos), na ordem de criação. */
  children(parentSessionId: string): Session[] {
    const rows = getDb()
      .prepare('SELECT * FROM sessions WHERE parent_session_id = ? ORDER BY created_at, rowid')
      .all(parentSessionId) as SessionRow[]
    return rows.map(toSession)
  },
  /**
   * Última atividade de cada sessão do chat (ms): a mensagem mais recente dela (maior `seq` — o
   * índice da sessão), senão a criação. Só local: o seletor de sessões ordena e agrupa por ela
   * (pedido do usuário 2026-12-08); nunca vai ao sync nem ao stream.
   */
  lastActivity(chatId: string): Record<string, number> {
    const rows = getDb()
      .prepare(
        `SELECT s.id, s.created_at AS created,
           (SELECT m.created_at FROM messages m WHERE m.session_id = s.id ORDER BY m.seq DESC LIMIT 1) AS last
         FROM sessions s WHERE s.chat_id = ?`
      )
      .all(chatId) as { id: string; created: number; last: number | null }[]
    const out: Record<string, number> = {}
    for (const r of rows) out[r.id] = Math.max(r.created, r.last ?? 0)
    return out
  },
  get(id: string): Session | null {
    const r = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      SessionRow | undefined
    if (!r) return null
    const s = toSession(r)
    return s.depth === 0 ? withMainModel(s, inheritedMainModel(s.chatId)) : s
  },
  /** `id` opcional: o subagente isolado num worktree (1.25.0) nasce com a pasta já criada. */
  create(s: Omit<Session, 'id' | 'createdAt'> & { id?: string }): Session {
    const sess: Session = {
      ...s,
      providerId: s.providerId ?? null,
      branchSel: s.branchSel ?? {},
      id: s.id ?? randomUUID(),
      createdAt: Date.now()
    }
    getDb()
      .prepare(
        `INSERT INTO sessions (id, chat_id, parent_session_id, parent_tool_call_id, depth, model, provider_id, title, task, status, created_at, branch_sel_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sess.id,
        sess.chatId,
        sess.parentSessionId,
        sess.parentToolCallId,
        sess.depth,
        sess.model,
        sess.providerId,
        sess.title,
        sess.task,
        sess.status,
        sess.createdAt,
        JSON.stringify(sess.branchSel)
      )
    return sess
  },
  setStatus(id: string, status: SessionStatus): Session | null {
    getDb().prepare('UPDATE sessions SET status = ? WHERE id = ?').run(status, id)
    return sessionsRepo.get(id)
  },
  delete(id: string): void {
    // as sessões nativas dos motores (JSONL do Claude Code…) saem junto: os ids vêm ANTES do cascade
    let native: ReturnType<typeof nativeRefsOfSessions> = []
    try {
      native = nativeRefsOfSessions(getDb(), [id])
    } catch (e) {
      console.error('[clearchat] sessões nativas da sessão', e)
    }
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run(id)
    releaseNativeSessions(native)
  },
  /**
   * Grava a seleção do ramo ativo (limpa: entradas inválidas/redundantes saem — o caminho é o
   * mesmo). Só escreve se mudou (o trigger do sync marcaria a sessão). Retorna a sessão.
   */
  setBranchSel(id: string, sel: BranchSel): Session | null {
    const db = getDb()
    db.transaction(() => {
      const next = pruneSel(buildTree(treeNodes(id)), sel)
      if (!selEquals(readSel(id), next)) writeSel(id, next)
    })()
    return sessionsRepo.get(id)
  },
  setModel(id: string, model: string): Session | null {
    getDb().prepare('UPDATE sessions SET model = ? WHERE id = ?').run(model, id)
    return sessionsRepo.get(id)
  },
  /**
   * Provedor + modelo de uma subsessão (o subagente troca de modelo pela pílula do composer). Só
   * escreve se mudou (o trigger do sync marca a sessão a cada UPDATE).
   */
  setModelRef(id: string, providerId: string, model: string): Session | null {
    getDb()
      .prepare(
        'UPDATE sessions SET model = ?, provider_id = ? WHERE id = ? AND (model IS NOT ? OR provider_id IS NOT ?)'
      )
      .run(model, providerId, id, model, providerId)
    return sessionsRepo.get(id)
  },
  /** Na inicialização: sessões que ficaram rodando → 'interrupted'. Retorna os ids afetados. */
  markStaleInterrupted(): string[] {
    const rows = getDb()
      .prepare(
        "SELECT id FROM sessions WHERE status IN ('running', 'awaiting_approval', 'awaiting_input', 'waiting')"
      )
      .all() as { id: string }[]
    getDb()
      .prepare(
        "UPDATE sessions SET status = 'interrupted' WHERE status IN ('running', 'awaiting_approval', 'awaiting_input', 'waiting')"
      )
      .run()
    return rows.map((r) => r.id)
  },
  /** Na inicialização: card de falha de conexão que ficou aberto ('awaiting_retry') → 'error'. */
  markStaleRetry(): string[] {
    const rows = getDb()
      .prepare("SELECT id FROM sessions WHERE status = 'awaiting_retry'")
      .all() as { id: string }[]
    getDb().prepare("UPDATE sessions SET status = 'error' WHERE status = 'awaiting_retry'").run()
    return rows.map((r) => r.id)
  }
}

// ---------------- messages ----------------
// Árvore de mensagens (ramos — ver src/shared/branches.ts): parent_id '' = raiz, NULL = legado
// (→ anterior por seq), senão o id do pai. `path` = caminho ativo (o que o agente vê); `listAll` =
// todas as versões (UI, sync, buscas por id).

interface MessageRow {
  id: string
  session_id: string
  seq: number
  message_json: string
  meta_json: string
  created_at: number
  parent_id?: string | null
}

/** Coluna → StoredMessage.parentId (undefined = legado, derivar). */
const toParentId = (v: string | null | undefined): string | null | undefined =>
  v == null ? undefined : v === ROOT_PARENT ? null : v

/** StoredMessage.parentId → coluna. */
const fromParentId = (p: string | null): string => p ?? ROOT_PARENT

const toMessage = (r: MessageRow): StoredMessage => {
  const m: StoredMessage = {
    id: r.id,
    sessionId: r.session_id,
    seq: r.seq,
    message: parse<ApiMessage>(r.message_json, { role: 'user', content: '' }),
    meta: parse<MessageMeta>(r.meta_json, {}),
    createdAt: r.created_at
  }
  const p = toParentId(r.parent_id)
  if (p !== undefined) m.parentId = p
  return m
}

/** Só a estrutura (id, seq, pai) das mensagens da sessão — para calcular a árvore. */
function treeNodes(sessionId: string): TreeMessage[] {
  const rows = getDb()
    .prepare('SELECT id, seq, parent_id FROM messages WHERE session_id = ?')
    .all(sessionId) as { id: string; seq: number; parent_id: string | null }[]
  return rows.map((r) => {
    const p = toParentId(r.parent_id)
    return p === undefined ? { id: r.id, seq: r.seq } : { id: r.id, seq: r.seq, parentId: p }
  })
}

function insertRow(msg: StoredMessage, parentId: string | null): void {
  const db = getDb()
  db.prepare(
    'INSERT INTO messages (id, session_id, seq, message_json, meta_json, created_at, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    msg.id,
    msg.sessionId,
    msg.seq,
    JSON.stringify(msg.message),
    JSON.stringify(msg.meta),
    msg.createdAt,
    fromParentId(parentId)
  )
  indexMessage(db, msg.id, msg.message, msg.meta)
}

function nextSeq(sessionId: string): number {
  const r = getDb()
    .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE session_id = ?')
    .get(sessionId) as { m: number }
  return r.m + 1
}

/**
 * `meta.modelName` (protocolo 1.21.0, §4.3.8) de uma mensagem gravada por ESTE dispositivo — todas as
 * escritas locais com `meta.model` passam aqui (as do sync não: chegam como estão). Nome já informado
 * (o runner, que sabe o provedor e o modelo pedidos no turno) → fica (limpo e cortado); regravação com
 * o mesmo `model` → preserva o nome de antes; `model` mudou → recalcula. Sem nome: o da lista em cache
 * do provedor da sessão, sem rede (lista fria → sem o nome; a busca vai em segundo plano).
 * `meta.providerName` (o provedor que atendeu) segue a mesma regra: o informado (o runner sabe qual
 * atendeu — o da chamada de voz, se ela trocou), senão o preservado, senão o nome do provedor da
 * sessão agora; limpo e cortado (`providerNameFor`).
 */
function withModelName(sessionId: string, meta: MessageMeta, prev?: MessageMeta): MessageMeta {
  const model = meta.model
  if (!model) return meta
  const { modelName: given, providerName: givenProvider, ...rest } = meta
  const same = !!prev && prev.model === model
  let sessionProvider: Provider | null | undefined
  const provider = (): Provider | null => {
    if (sessionProvider === undefined) {
      const s = sessionsRepo.get(sessionId)
      const chat = s ? chatsRepo.get(s.chatId) : null
      const pid = s && chat ? sessionProviderId(chat.config, s) : ''
      sessionProvider = pid ? providersRepo.get(pid) : null
    }
    return sessionProvider
  }
  let name: string | undefined
  if (same) name = given !== undefined ? given : prev!.modelName
  // novo, ou `model` mudou: o nome que veio junto só vale se não for o que já estava gravado
  else if (given !== undefined && (!prev || given !== prev.modelName)) name = given
  else name = modelNameNow(provider(), model)
  let pname: string | undefined
  if (same) pname = givenProvider !== undefined ? givenProvider : prev!.providerName
  else if (givenProvider !== undefined && (!prev || givenProvider !== prev.providerName))
    pname = givenProvider
  else pname = provider()?.name
  name = modelNameFor(model, name)
  pname = providerNameFor(pname)
  return {
    ...rest,
    ...(name ? { modelName: name } : {}),
    ...(pname ? { providerName: pname } : {})
  }
}

export interface MessageRemoval {
  message: StoredMessage
  /** Filhos que passaram a apontar para o pai da apagada (já com o parentId novo). */
  reparented: StoredMessage[]
  /** A seleção do ramo ativo da sessão mudou (emitir session-updated). */
  selChanged: boolean
}

export const messagesRepo = {
  /** TODAS as mensagens da sessão (todos os ramos), por seq. UI, sync e buscas por id. */
  listAll(sessionId: string): StoredMessage[] {
    const rows = getDb()
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq')
      .all(sessionId) as MessageRow[]
    return rows.map(toMessage)
  },
  /** Caminho ativo da sessão (raiz → folha, crescente em seq): o histórico que o agente vê. */
  path(sessionId: string): StoredMessage[] {
    return activePath(messagesRepo.listAll(sessionId), readSel(sessionId))
  },
  get(id: string): StoredMessage | null {
    const r = getDb().prepare('SELECT * FROM messages WHERE id = ?').get(id) as
      MessageRow | undefined
    return r ? toMessage(r) : null
  },
  /**
   * Acrescenta no fim. Pai = `parentId` explícito (null = raiz) ou, por padrão, a folha do caminho
   * ativo (calculada dentro da transação). Um `null` na seleção sob esse pai (ramo novo vazio do
   * regenerate) é limpo — a mensagem passa a ser o caminho.
   */
  append(
    sessionId: string,
    message: ApiMessage,
    meta: MessageMeta = {},
    parentId?: string | null
  ): StoredMessage {
    const db = getDb()
    meta = withModelName(sessionId, meta)
    const tx = db.transaction((): StoredMessage => {
      const tree = buildTree(treeNodes(sessionId))
      const sel = readSel(sessionId)
      let parent: string | null
      if (parentId === undefined) parent = activeLeaf(tree, sel)?.id ?? null
      else {
        if (parentId !== null && !tree.byId.has(parentId))
          throw new Error(`Mensagem pai não encontrada na sessão: ${parentId}`)
        parent = parentId
      }
      const msg: StoredMessage = {
        id: randomUUID(),
        sessionId,
        seq: nextSeq(sessionId),
        parentId: parent,
        message,
        meta,
        createdAt: Date.now()
      }
      insertRow(msg, parent)
      const k = selKey(parent)
      if (Object.prototype.hasOwnProperty.call(sel, k) && sel[k] === null) {
        delete sel[k]
        writeSel(sessionId, sel)
      }
      return msg
    })
    return tx()
  },
  /**
   * Novo ramo: insere `message` como filho de `parentId` (null = nova raiz) — irmã das versões
   * que já existem ali — e seleciona o caminho até ela (o resto do caminho é ela mesma).
   */
  branch(
    sessionId: string,
    parentId: string | null,
    message: ApiMessage,
    meta: MessageMeta = {}
  ): StoredMessage {
    const db = getDb()
    meta = withModelName(sessionId, meta)
    const tx = db.transaction((): StoredMessage => {
      const nodes = treeNodes(sessionId)
      if (parentId !== null && !nodes.some((n) => n.id === parentId))
        throw new Error(`Mensagem pai não encontrada na sessão: ${parentId}`)
      const msg: StoredMessage = {
        id: randomUUID(),
        sessionId,
        seq: nextSeq(sessionId),
        parentId,
        message,
        meta,
        createdAt: Date.now()
      }
      insertRow(msg, parentId)
      const tree = buildTree([...nodes, { id: msg.id, seq: msg.seq, parentId }])
      const sel = readSel(sessionId)
      const next = pruneSel(tree, selectionToReach(tree, sel, msg.id))
      if (!selEquals(sel, next)) writeSel(sessionId, next)
      return msg
    })
    return tx()
  },
  /** Nova versão de `messageId`: irmã dela (mesmo pai efetivo), já selecionada. Ver `branch`. */
  addSibling(messageId: string, message: ApiMessage, meta: MessageMeta = {}): StoredMessage {
    const cur = messagesRepo.get(messageId)
    if (!cur) throw new Error(`Mensagem não encontrada: ${messageId}`)
    const parent = buildTree(treeNodes(cur.sessionId)).parentOf.get(messageId) ?? null
    return messagesRepo.branch(cur.sessionId, parent, message, meta)
  },
  /** Troca de versão: grava a seleção mínima para o caminho ativo passar por `messageId`. */
  select(messageId: string): Session {
    const cur = messagesRepo.get(messageId)
    if (!cur) throw new Error(`Mensagem não encontrada: ${messageId}`)
    const tree = buildTree(treeNodes(cur.sessionId))
    const sel = readSel(cur.sessionId)
    const next = pruneSel(tree, selectionToReach(tree, sel, messageId))
    if (!selEquals(sel, next)) writeSel(cur.sessionId, next)
    return sessionsRepo.get(cur.sessionId)!
  },
  /**
   * Insere uma mensagem na posição `seq`, deslocando (+1) as de seq ≥ `seq` da sessão. Só o número
   * de ordem muda — o conteúdo das mensagens deslocadas fica intacto. Usado pela compactação para
   * pôr a fronteira antes de mensagens do usuário ainda não respondidas.
   * Árvore: a nova entra entre a mensagem que estava em `seq` (pending0) e o pai dela (a fronteira
   * herda o pai; pending0 passa a ser filha da fronteira; uma seleção que apontava para pending0
   * aponta para a fronteira). Sem mensagem em `seq` → filha da folha do caminho ativo.
   */
  insertAt(
    sessionId: string,
    seq: number,
    message: ApiMessage,
    meta: MessageMeta = {}
  ): { message: StoredMessage; shifted: StoredMessage[]; selChanged: boolean } {
    const db = getDb()
    meta = withModelName(sessionId, meta)
    const tx = db.transaction(() => {
      const tree = buildTree(treeNodes(sessionId))
      const sel = readSel(sessionId)
      const pending0 = tree.ordered.find((n) => n.seq === seq) ?? null
      const parent = pending0
        ? (tree.parentOf.get(pending0.id) ?? null)
        : (activeLeaf(tree, sel)?.id ?? null)
      // dois passos (negativo → positivo) para não violar o índice único (session_id, seq)
      db.prepare('UPDATE messages SET seq = -(seq + 1) WHERE session_id = ? AND seq >= ?').run(
        sessionId,
        seq
      )
      db.prepare('UPDATE messages SET seq = -seq WHERE session_id = ? AND seq < 0').run(sessionId)
      const msg: StoredMessage = {
        id: randomUUID(),
        sessionId,
        seq,
        parentId: parent,
        message,
        meta,
        createdAt: Date.now()
      }
      insertRow(msg, parent)
      let selChanged = false
      if (pending0) {
        db.prepare('UPDATE messages SET parent_id = ? WHERE id = ?').run(msg.id, pending0.id)
        const k = selKey(parent)
        if (sel[k] === pending0.id) {
          sel[k] = msg.id
          writeSel(sessionId, sel)
          selChanged = true
        }
      }
      const shifted = (
        db
          .prepare('SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq')
          .all(sessionId, seq) as MessageRow[]
      ).map(toMessage)
      return { message: msg, shifted, selChanged }
    })
    return tx()
  },
  update(id: string, message: ApiMessage, meta?: MessageMeta): StoredMessage {
    const cur = messagesRepo.get(id)
    if (!cur) throw new Error(`Mensagem não encontrada: ${id}`)
    const nextMeta = meta ? withModelName(cur.sessionId, meta, cur.meta) : cur.meta
    const db = getDb()
    db.transaction(() => {
      db.prepare('UPDATE messages SET message_json = ?, meta_json = ? WHERE id = ?').run(
        JSON.stringify(message),
        JSON.stringify(nextMeta),
        id
      )
      indexMessage(db, id, message, nextMeta)
    })()
    return { ...cur, message, meta: nextMeta }
  },
  /** Apaga uma mensagem (ver `remove`). */
  delete(id: string): StoredMessage | null {
    return messagesRepo.remove(id)?.message ?? null
  },
  /**
   * Apaga uma mensagem; os filhos dela passam para o pai dela (a conversa continua ligada) e a
   * seleção é ajustada para o caminho ativo continuar o mesmo, sem a apagada (a escolha feita
   * "dentro" dela sobe para o pai). Se a apagada era a folha, o caminho segue pelo pai.
   */
  remove(id: string): MessageRemoval | null {
    const cur = messagesRepo.get(id)
    if (!cur) return null
    const sid = cur.sessionId
    const db = getDb()
    return db.transaction((): MessageRemoval => {
      const nodes = treeNodes(sid)
      const tree = buildTree(nodes)
      const sel = readSel(sid)
      const oldLeaf = activeLeaf(tree, sel)
      const parent = tree.parentOf.get(id) ?? null
      const kids = new Set((tree.children.get(id) ?? []).map((k) => k.id))
      const upd = db.prepare('UPDATE messages SET parent_id = ? WHERE id = ?')
      for (const k of kids) upd.run(fromParentId(parent), k)
      db.prepare('DELETE FROM messages WHERE id = ?').run(id)

      const tree2 = buildTree(
        nodes
          .filter((n) => n.id !== id)
          .map((n) => (kids.has(n.id) ? { ...n, parentId: parent } : n))
      )
      let next: BranchSel = { ...sel }
      const pk = selKey(parent)
      const has = Object.prototype.hasOwnProperty.call(next, id)
      const inner = has ? next[id] : undefined
      delete next[id]
      if (next[pk] === id) {
        if (inner === undefined) delete next[pk]
        else next[pk] = inner
      }
      const target = oldLeaf && oldLeaf.id !== id ? oldLeaf.id : parent
      if (target) next = selectionToReach(tree2, next, target)
      next = pruneSel(tree2, next)
      const selChanged = !selEquals(sel, next)
      if (selChanged) writeSel(sid, next)
      const reparented = [...kids]
        .map((k) => messagesRepo.get(k))
        .filter((m): m is StoredMessage => !!m)
      return { message: cur, reparented, selChanged }
    })()
  }
}

// ---------------- chats ----------------

interface ChatRow {
  id: string
  title: string
  config_json: string
  main_session_id: string | null
  created_at: number
  updated_at: number
}

/** Modos globais (só lidos quando uma config legada do Smart-Approve precisa ser migrada). */
const legacyGlobalModes = (): Partial<Record<ApprovalItem, ApprovalMode>> | null =>
  settingsRepo.get<Partial<Record<ApprovalItem, ApprovalMode>>>(APPROVAL_MODES_SETTING) ?? null

/**
 * Chat com a config EFETIVA (herança ao vivo da persona, protocolo 1.10.0 — @shared/chatInherit):
 * é o que roda (runner, subagentes, compactação, voz, memória, skills) e o que o renderer exibe.
 * `config.overrides` (as unidades próprias) vai junto; o registro gravado é `chatsRepo.record`.
 */
const toChat = (r: ChatRow, env?: InheritEnv): Chat => ({
  id: r.id,
  title: r.title,
  config: effectiveOf(getDb(), chatRecordFrom(getDb(), r.config_json), env),
  mainSessionId: r.main_session_id ?? '',
  createdAt: r.created_at,
  updatedAt: r.updated_at
})

/** Merge de params: chaves com undefined/null no patch são removidas. */
function mergeParams(base: ChatParams, patch: ChatParams | undefined): ChatParams {
  if (!patch) return base
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || v === null || (typeof v === 'number' && Number.isNaN(v))) delete out[k]
    else out[k] = v
  }
  return out as ChatParams
}

const chatRow = (id: string): ChatRow | undefined =>
  getDb().prepare('SELECT * FROM chats WHERE id = ?').get(id) as ChatRow | undefined

/** Contexto da interpretação de patches de config do chat `chatId` (persona e padrões lidos agora). */
const patchContext = (chatId: string): ChatPatchContext => ({
  env: inheritEnvOf(getDb()),
  persona: (id) => presetConfigOf(getDb(), id),
  ranOn: chatRanOnHere(getDb(), chatId)
})

export const chatsRepo = {
  list(): Chat[] {
    const rows = getDb().prepare('SELECT * FROM chats ORDER BY updated_at DESC').all() as ChatRow[]
    const env = rows.length ? inheritEnvOf(getDb()) : undefined
    return rows.map((r) => toChat(r, env))
  },
  get(id: string): Chat | null {
    const r = chatRow(id)
    return r ? toChat(r) : null
  },
  /** Registro gravado (valores próprios + cópia das herdadas + `overrides`) — sync e testes. */
  record(id: string): InheritConfig | null {
    const r = chatRow(id)
    return r ? chatRecordFrom(getDb(), r.config_json) : null
  },
  create(input: ChatCreateInput): { chat: Chat; session: Session } {
    const s = (k: string): string | undefined => {
      const v = settingsRepo.get<unknown>(k)
      return typeof v === 'string' && v.trim() ? v : undefined
    }
    const inCfg = (input?.config ?? {}) as Partial<InheritConfig>
    const definedCfg = migrateLegacyApprovals(
      migrateConfigTools(
        Object.fromEntries(
          Object.entries(inCfg).filter(([, v]) => v !== undefined)
        ) as Partial<InheritConfig>
      ),
      { globalModes: legacyGlobalModes }
    )
    const persona = presetConfigOf(getDb(), inCfg.presetId)
    let config: InheritConfig
    if (inCfg.presetId && persona) {
      // com persona (≥ 1.10.0): herda ao vivo; `overrides` = o que o formulário mudou (ou a
      // diferença para o valor efetivo da persona); a config sai completa (cópia informativa)
      config = newInheritingChatConfig(
        {
          ...definedCfg,
          cwd: definedCfg.cwd || persona.cwd || s('defaultCwd') || homedir(),
          presetId: inCfg.presetId
        },
        persona,
        inheritEnvOf(getDb())
      )
    } else {
      const providerId =
        inCfg.providerId ||
        s('defaultProviderId') ||
        providersRepo.list().find(isChatProvider)?.id ||
        ''
      const provider = providerId ? providersRepo.get(providerId) : null
      const base = DEFAULT_CHAT_CONFIG(s('defaultCwd') ?? homedir(), {
        providerId,
        model: s('defaultModel'),
        systemPrompt: settingsRepo.get<string>('defaultSystemPrompt') ?? undefined,
        baseUrl: provider?.baseUrl,
        kind: provider?.kind
      })
      // persona que não existe aqui: sem `overrides` (a migração decide quando ela chegar)
      const { overrides: _ov, ...rest } = definedCfg
      void _ov
      config = { ...base, ...rest, params: mergeParams(base.params, inCfg.params) }
    }
    if (!config.cwd) config.cwd = homedir()
    if (config.mcpEnvironment) {
      Object.assign(config, environmentConfig(config.mcpEnvironment), {
        confineToRoot: inCfg.confineToRoot !== false
      })
      delete config.presetId
      delete config.overrides
    }

    const now = Date.now()
    const chatId = randomUUID()
    const db = getDb()
    const tx = db.transaction(() => {
      db.prepare(
        'INSERT INTO chats (id, title, config_json, main_session_id, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)'
      ).run(chatId, input?.title ?? '', JSON.stringify(config), now, now)
      const session = sessionsRepo.create({
        chatId,
        parentSessionId: null,
        parentToolCallId: null,
        depth: 0,
        model: config.model,
        title: 'Principal',
        task: null,
        status: 'idle'
      })
      db.prepare('UPDATE chats SET main_session_id = ? WHERE id = ?').run(session.id, chatId)
      return session
    })
    const session = tx()
    return { chat: chatsRepo.get(chatId)!, session }
  },
  /** Ids dos ambientes MCP (@shared/mcpEnvironment), os mais recentes primeiro. */
  environmentIds(): string[] {
    return (
      getDb()
        .prepare(
          `SELECT id FROM chats WHERE json_valid(config_json)
             AND json_type(config_json, '$.mcpEnvironment') = 'object' ORDER BY updated_at DESC`
        )
        .all() as { id: string }[]
    ).map((r) => r.id)
  },
  /**
   * Atualiza título/config. A config é um patch sobre a config EFETIVA com a semântica da herança
   * (@shared/chatInherit → applyChatConfigPatch): sem `overrides` = edição (as unidades tocadas
   * viram próprias); com `overrides` = como enviado (voltar a herdar); `presetId` = trocar de
   * persona (null = congelar). `params` em deep-merge (null remove). Grava o REGISTRO (a cópia das
   * herdadas não é regravada numa edição comum). Retorna o chat (efetivo) e se o modelo mudou.
   */
  update(id: string, patch: ChatUpdateInput): { chat: Chat; modelChanged: boolean } {
    const r = chatRow(id)
    if (!r) throw new Error(`Chat não encontrado: ${id}`)
    const cur = toChat(r)
    let record = chatRecordFrom(getDb(), r.config_json)
    if (patch?.config) {
      const raw = Object.fromEntries(
        Object.entries(patch.config).filter(([k, v]) => v !== undefined && k !== 'params')
      ) as Partial<InheritConfig>
      // patch legado { autoApprove: [...] } (ex.: scripts/testes antigos) → approvalModes por cima
      const definedCfg = migrateApprovalConfig(migrateConfigTools(raw))
      if ('autoApprove' in raw && definedCfg.approvalModes)
        definedCfg.approvalModes = { ...cur.config.approvalModes, ...definedCfg.approvalModes }
      if ('autoApprove' in raw && definedCfg.smartApprove && !raw.smartApprove)
        delete definedCfg.smartApprove
      if (patch.config.params !== undefined) definedCfg.params = patch.config.params
      // um chat não vira ambiente MCP nem o contrário; o que é fixo no ambiente continua fixo
      if (cur.config.mcpEnvironment) {
        Object.assign(
          definedCfg,
          environmentConfig(definedCfg.mcpEnvironment ?? cur.config.mcpEnvironment)
        )
        delete definedCfg.presetId
      } else delete definedCfg.mcpEnvironment
      // smartApprove legado (enabled/tools, ≤ 0.4.0) no patch → modos por item
      record = migrateSmartApproveConfig(
        applyChatConfigPatch(record, definedCfg, patchContext(id)),
        {
          globalModes: legacyGlobalModes
        }
      )
    }
    const title = patch?.title !== undefined ? patch.title : cur.title
    const now = Date.now()
    getDb()
      .prepare('UPDATE chats SET title = ?, config_json = ?, updated_at = ? WHERE id = ?')
      .run(title, JSON.stringify(record), now, id)
    const config = effectiveOf(getDb(), record)
    return {
      chat: { ...cur, title, config, updatedAt: now },
      modelChanged: config.model !== cur.config.model
    }
  },
  touch(id: string): void {
    getDb().prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(Date.now(), id)
  },
  delete(id: string): void {
    // as sessões nativas dos motores (JSONL do Claude Code…) saem junto: os ids vêm ANTES do cascade
    let native: ReturnType<typeof nativeRefsOfChat> = []
    try {
      native = nativeRefsOfChat(getDb(), id)
    } catch (e) {
      console.error('[clearchat] sessões nativas do chat', e)
    }
    getDb().prepare('DELETE FROM chats WHERE id = ?').run(id)
    releaseNativeSessions(native)
  },
  /**
   * Migração única dos chats antigos para a herança ao vivo (§4.3.6) — ver
   * main/chatInherit.ts → migrateChatInheritance. Retorna os ids migrados.
   */
  migrateInheritance(): string[] {
    return migrateChatInheritance(getDb())
  }
}

/**
 * Modelo efetivo da sessão principal de um chat que herda a persona ao vivo (o modelo da persona
 * mudou sem regravar o chat nem a sessão); null = vale o gravado na sessão.
 */
function inheritedMainModel(chatId: string): string | null {
  // só chats na forma da herança (persona + `overrides`): o resto nem é lido
  const r = getDb()
    .prepare(
      `SELECT config_json FROM chats WHERE id = ? AND json_valid(config_json)
         AND json_extract(config_json, '$.presetId') IS NOT NULL
         AND json_type(config_json, '$.overrides') = 'object'`
    )
    .get(chatId) as { config_json: string } | undefined
  if (!r) return null
  const rec = chatRecordFrom(getDb(), r.config_json)
  if (!rec.presetId || !hasOverrides(rec)) return null
  return effectiveOf(getDb(), rec).model || null
}

// ---------------- presets (personas) ----------------

interface PresetRow {
  id: string
  name: string
  description: string
  icon: string
  config_json: string
  created_at: number
  updated_at: number
}

const toPreset = (r: PresetRow): Preset => ({
  id: r.id,
  name: r.name,
  description: r.description,
  icon: r.icon,
  config: sanitizePresetConfig(parse<unknown>(r.config_json, {})),
  createdAt: r.created_at,
  updatedAt: r.updated_at
})

export const presetsRepo = {
  list(): Preset[] {
    const rows = getDb()
      .prepare('SELECT * FROM presets ORDER BY created_at, rowid')
      .all() as PresetRow[]
    return rows.map(toPreset)
  },
  get(id: string): Preset | null {
    const r = getDb().prepare('SELECT * FROM presets WHERE id = ?').get(id) as PresetRow | undefined
    return r ? toPreset(r) : null
  },
  create(input: PresetInput): Preset {
    const now = Date.now()
    const p: Preset = {
      id: randomUUID(),
      name: input?.name?.trim() || 'Persona',
      description: input?.description?.trim() ?? '',
      icon: input?.icon?.trim() ?? '',
      config: sanitizePresetConfig(input?.config),
      createdAt: now,
      updatedAt: now
    }
    getDb()
      .prepare(
        'INSERT INTO presets (id, name, description, icon, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(p.id, p.name, p.description, p.icon, JSON.stringify(p.config), now, now)
    return p
  },
  /** `patch.config` substitui a config inteira. */
  update(id: string, patch: PresetPatch): Preset {
    const cur = presetsRepo.get(id)
    if (!cur) throw new Error(`Persona não encontrada: ${id}`)
    const next: Preset = {
      ...cur,
      ...(patch?.name !== undefined ? { name: patch.name.trim() || cur.name } : {}),
      ...(patch?.description !== undefined ? { description: patch.description.trim() } : {}),
      ...(patch?.icon !== undefined ? { icon: patch.icon.trim() } : {}),
      ...(patch?.config !== undefined ? { config: sanitizePresetConfig(patch.config) } : {}),
      updatedAt: Date.now()
    }
    getDb()
      .prepare(
        'UPDATE presets SET name = ?, description = ?, icon = ?, config_json = ?, updated_at = ? WHERE id = ?'
      )
      .run(next.name, next.description, next.icon, JSON.stringify(next.config), next.updatedAt, id)
    return next
  },
  /**
   * Apaga a persona. Antes, congela os chats dela (protocolo 1.10.0, §4.3.6/§7.7: valores efetivos
   * gravados, `presetId` removido — o push leva os chats antes do tombstone). Retorna os ids dos
   * chats congelados.
   */
  delete(id: string): string[] {
    const db = getDb()
    const frozen = db.transaction(() => {
      const ids = freezeChatsOfPreset(db, id)
      db.prepare('DELETE FROM presets WHERE id = ?').run(id)
      return ids
    })()
    if (settingsRepo.get(DEFAULT_PRESET_SETTING) === id)
      settingsRepo.set(DEFAULT_PRESET_SETTING, null)
    return frozen
  },
  duplicate(id: string): Preset {
    const cur = presetsRepo.get(id)
    if (!cur) throw new Error(`Persona não encontrada: ${id}`)
    return presetsRepo.create({
      name: copyName(cur.name, presetsRepo.list()),
      description: cur.description,
      icon: cur.icon,
      config: cur.config
    })
  },
  /**
   * Primeira execução: cria as personas da instalação nova (Diana, a padrão, e Vinci — com as
   * coleções de memória que usam; `seedPersonas.ts`). Os testes E2E da interface
   * (`CLEARCHAT_E2E_SEED=plain`, posto pelo `e2e/launch.ts`) ficam com a antiga "Padrão" de config
   * vazia (= segue os padrões de "Novos chats"). Roda uma vez só (apagá-las não as recria).
   */
  seed(): void {
    if (settingsRepo.get(PRESETS_SEEDED_SETTING)) return
    const db = getDb()
    db.transaction(() => {
      if ((db.prepare('SELECT COUNT(*) AS n FROM presets').get() as { n: number }).n === 0) {
        if (process.env.CLEARCHAT_E2E_SEED !== 'plain' && SEED_DATA.presets.length) {
          settingsRepo.set(DEFAULT_PRESET_SETTING, seedPersonas(db))
          settingsRepo.set(PRESETS_SEEDED_SETTING, true)
          return
        }
        const p = presetsRepo.create({
          name: DEFAULT_PRESET_NAME,
          description: 'Configuração padrão do app (Configurações → Novos chats).',
          icon: DEFAULT_PRESET_ICON,
          config: {}
        })
        settingsRepo.set(DEFAULT_PRESET_SETTING, p.id)
      }
      settingsRepo.set(PRESETS_SEEDED_SETTING, true)
    })()
  }
}
