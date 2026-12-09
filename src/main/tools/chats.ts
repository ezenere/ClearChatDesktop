// get_chat_info / list_chats: informações do chat chamador e dos outros chats do app.
// Os dados vêm do runner (ToolContext.chats); a formatação é pura — testada em e2e/unit.test.ts.
// send_to_chat é tratado pelo runner (precisa do loop do chat de destino).
import { LIMITS } from '@shared/limits'
import { CHATS_UNLISTED_NOTE, REMOTE_CHATS_NOTE } from '@shared/interChat'
import {
  fail,
  fmtNum,
  maxOutputOf,
  ok,
  optNumber,
  optString,
  type ChatInfoData,
  type ChatListEntry,
  type ToolContext,
  type ToolResult
} from './util'

/** Data/hora local legível e sem ambiguidade: 2026-10-15 14:03 (UTC-3). */
export function fmtDateTime(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const tz = `UTC${off >= 0 ? '+' : '-'}${Math.floor(Math.abs(off) / 60)}${off % 60 ? `:${p(Math.abs(off) % 60)}` : ''}`
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} (${tz})`
}

/** "agora", "há 5 min", "há 3 h", "há 2 d". */
export function fmtAgo(ts: number, now = Date.now()): string {
  const min = Math.floor((now - ts) / 60_000)
  if (min < 1) return 'agora'
  if (min < 60) return `há ${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return `há ${h} h`
  return `há ${Math.floor(h / 24)} d`
}

const STATUS_LABEL: Record<ChatListEntry['status'], string> = {
  idle: 'ocioso',
  running: 'rodando',
  awaiting_approval: 'aguardando aprovação',
  awaiting_input: 'aguardando resposta do usuário',
  awaiting_retry: 'aguardando decisão do usuário (falha de conexão)'
}

export function formatChatInfo(i: ChatInfoData): string {
  const lines = [
    `chat_id: ${i.chatId}`,
    `título: ${i.title || 'Novo chat'}`,
    i.depth === 0
      ? `sessão: ${i.sessionId} (principal)`
      : `sessão: ${i.sessionId} (subagente, nível ${i.depth}: "${i.sessionTitle}")`
  ]
  if (i.depth > 0) {
    lines.push(`sessão-pai: ${i.parentSessionId ?? '?'}`)
    lines.push(`sessão principal do chat: ${i.mainSessionId}`)
  }
  const r = i.reasoning
  const effort = !r
    ? null
    : !r.requested
      ? 'esforço de raciocínio: não definido (o padrão do modelo)'
      : `esforço de raciocínio: ${r.requested} (${r.source === 'subagent' ? 'deste subagente — delegate_task' : 'do chat'})${
          r.sent === r.requested
            ? ''
            : r.sent
              ? ` — vai como ${r.sent} (o mais próximo que este modelo aceita)`
              : ' — este modelo não aceita: não vai na request'
        }`
  lines.push(
    `modelo: ${i.model || '(nenhum)'}`,
    ...(effort ? [effort] : []),
    `provedor: ${i.providerName || '(nenhum)'}`,
    `diretório raiz: ${i.root}`,
    `criado em: ${fmtDateTime(i.createdAt)}`
  )
  return lines.join('\n')
}

/** Normaliza `limit` (padrão 30, 1..100). */
export function clampChatsLimit(v: number | undefined): number {
  if (v === undefined || !Number.isFinite(v) || v <= 0) return LIMITS.chatsDefaultResults
  return Math.min(LIMITS.chatsMaxResults, Math.max(1, Math.floor(v)))
}

/** O chat roda em OUTRO dispositivo conectado (seção "Rodam em outros dispositivos")? */
export const isRemoteChat = (c: ChatListEntry): boolean => c.device !== undefined

/**
 * list_chats. Seção 1: os chats deste dispositivo (que ele executa ou pode executar). Seção 2 (só se
 * houver, protocolo 1.26.0): os que rodam agora em OUTRO dispositivo conectado (`device` preenchido) —
 * com a nota de que não têm `wait_for_reply`. A busca por título vale nas duas; `limit` vale por seção.
 * A última linha é sempre a nota de que chat que sumiu da lista não recebe resposta.
 */
export function formatChatList(
  chats: ChatListEntry[],
  opts: { query?: string; limit?: number },
  info: { maxChars?: number; now?: number } = {}
): string {
  const q = opts.query?.trim().toLowerCase()
  const here = chats.filter((c) => !isRemoteChat(c))
  const there = chats.filter(isRemoteChat)
  const matchedHere = q ? rankChatsByTitle(here, q) : here
  const matchedThere = q ? rankChatsByTitle(there, q) : there
  const limit = clampChatsLimit(opts.limit)
  const max = info.maxChars ?? LIMITS.maxToolOutputChars
  const hint = q
    ? `\n[para procurar "${opts.query}" no conteúdo das conversas: read_history com scope "all" e query]`
    : ''
  const last = `\n[${CHATS_UNLISTED_NOTE}]`
  if (!matchedHere.length && !matchedThere.length)
    return (
      (q
        ? `[nenhum chat de ${chats.length} tem "${opts.query}" no título]${hint}`
        : '[nenhum chat]') + last
    )
  // o teto de caracteres é um só para as duas seções (as notas fixas já entram na conta)
  let used = 200 + CHATS_UNLISTED_NOTE.length + (matchedThere.length ? REMOTE_CHATS_NOTE.length : 0)
  const section = (
    list: ChatListEntry[]
  ): { lines: string[]; total: number; tail: string; count: string } => {
    const lines: string[] = []
    for (const c of list.slice(0, limit)) {
      const line = [
        `${c.id}${c.self ? ' (este chat)' : ''}`,
        `"${(c.title || 'Novo chat').replace(/\s+/g, ' ')}"`,
        c.model || '(sem modelo)',
        STATUS_LABEL[c.status],
        `atualizado ${fmtAgo(c.updatedAt, info.now)}`,
        ...(isRemoteChat(c) ? [`em ${c.device || 'outro dispositivo'}`] : [])
      ].join(' · ')
      if (used + line.length + 1 > max) break
      lines.push(line)
      used += line.length + 1
    }
    return {
      lines,
      total: list.length,
      tail:
        lines.length < list.length
          ? `\n[${fmtNum(list.length - lines.length)} não listados — refine com query ou aumente limit]`
          : '',
      count: `${fmtNum(list.length)} ${list.length === 1 ? 'chat' : 'chats'}`
    }
  }
  const blocks: string[] = []
  if (matchedHere.length) {
    const s = section(matchedHere)
    // com a seção 2 no ar, a 1 diz que é "deste dispositivo" (sem ela, o formato de sempre)
    const head = `[${s.count}${there.length ? ' deste dispositivo' : ''}${q ? ` com "${opts.query}"` : ''}; mostrando ${s.lines.length}]`
    blocks.push(`${head}\n${s.lines.join('\n')}${s.tail}`)
  }
  if (matchedThere.length) {
    const s = section(matchedThere)
    const head = `[Rodam em outros dispositivos — ${s.count}${q ? ` com "${opts.query}"` : ''}; mostrando ${s.lines.length}]`
    blocks.push(`${head}\n${REMOTE_CHATS_NOTE}\n${s.lines.join('\n')}${s.tail}`)
  }
  return `${blocks.join('\n')}${hint}${last}`
}

const norm = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/**
 * Chats cujo título tem todos os termos de `q` (sem acentos/caixa) ou cujo id começa com `q`,
 * mais relevantes primeiro: título igual > começa com > contém a frase > todos os termos;
 * empate = ordem original (mais recentes primeiro).
 */
export function rankChatsByTitle(chats: ChatListEntry[], q: string): ChatListEntry[] {
  const nq = norm(q.trim())
  const terms = nq.split(/\s+/).filter(Boolean)
  const scored: { c: ChatListEntry; score: number; i: number }[] = []
  chats.forEach((c, i) => {
    const t = norm(c.title || 'Novo chat')
    let score = -1
    if (t === nq) score = 0
    else if (t.startsWith(nq)) score = 1
    else if (t.includes(nq)) score = 2
    else if (terms.length && terms.every((x) => t.includes(x))) score = 3
    else if (c.id.startsWith(q.trim().toLowerCase())) score = 4
    if (score >= 0) scored.push({ c, score, i })
  })
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map((x) => x.c)
}

export async function getChatInfoTool(
  _args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResult> {
  if (!ctx.chats) return fail('Erro: informações do chat indisponíveis.')
  return ok(formatChatInfo(ctx.chats.self()))
}

export async function listChatsTool(
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResult> {
  if (!ctx.chats) return fail('Erro: lista de chats indisponível.')
  return ok(
    formatChatList(
      ctx.chats.list(),
      { query: optString(args, 'query'), limit: optNumber(args, 'limit') },
      { maxChars: maxOutputOf(ctx) }
    )
  )
}
