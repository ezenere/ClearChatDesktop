// Tool de leitura de arquivos na CÓPIA enviada ao modelo (2026-12-07). No motor Claude Code a
// `read_file` do app dá lugar à `Read` NATIVA do CLI (`fileReaderFor`), e o histórico canônico guarda
// cada chamada com o nome da tool que o modelo usou. A cópia enviada fala a língua da tool que existe
// na request — senão o modelo copia do histórico o nome da outra e a chamada falha (no Claude Code:
// "No such tool available: mcp__tools__read_file"):
//   read_file {path (relativo à raiz do chat ou absoluto), offset?, limit?}
//     ↔ Read {file_path (absoluto), offset?, limit?, pages?, allow_large?}
// `offset` e `limit` têm a mesma semântica nos dois (linha inicial 1-based — a Read trata 0 como 1,
// verificado no claude 2.1.337 —; número de linhas). `pages` (faixa de páginas de PDF) e
// `allow_large` só existem na Read e saem na volta. Os resultados (role 'tool') não mudam: texto,
// imagens e PDFs vão como vieram (a Read também devolve imagem/documento como bloco). O histórico
// salvo nunca muda.
import { isAbsolute, resolve } from 'path'
import type { FileReader } from '@shared/tools'
import type { ApiMessage } from '@shared/types'

/** Argumentos JSON como objeto (null = não é um objeto JSON). */
function argsOf(raw: string | null | undefined): Record<string, unknown> | null {
  try {
    const v = JSON.parse(raw?.trim() ? raw : '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** offset/limit válidos (número ou número em texto, ≥ 0) — o resto sai. */
function lines(a: Record<string, unknown>): { offset?: number; limit?: number } {
  const num = (v: unknown): number | undefined => {
    const n = typeof v === 'string' && v.trim() ? Number(v) : v
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
  }
  const offset = num(a.offset)
  const limit = num(a.limit)
  return {
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined && limit > 0 ? { limit } : {})
  }
}

/**
 * Uma chamada de leitura convertida para a tool de leitura da request (`reader`); null = a chamada
 * não muda. `root` = raiz do chat (os caminhos relativos da `read_file` resolvem a partir dela).
 * Argumentos que não são um objeto JSON vão como estão (só o nome muda).
 */
export function readerCall(
  name: string,
  args: string,
  reader: FileReader,
  root: string
): { name: string; arguments: string } | null {
  if (reader === 'Read' && name === 'read_file') {
    const a = argsOf(args)
    const p = typeof a?.path === 'string' ? a.path.trim() : ''
    if (!a || !p) return { name: 'Read', arguments: args }
    const file = isAbsolute(p) || !root ? p : resolve(root, p)
    return { name: 'Read', arguments: JSON.stringify({ file_path: file, ...lines(a) }) }
  }
  if (reader === 'read_file' && name === 'Read') {
    const a = argsOf(args)
    const p = typeof a?.file_path === 'string' ? a.file_path.trim() : ''
    if (!a || !p) return { name: 'read_file', arguments: args }
    return { name: 'read_file', arguments: JSON.stringify({ path: p, ...lines(a) }) }
  }
  return null
}

/**
 * Histórico enviado com as chamadas de leitura na tool da request. Sem nada a converter devolve o
 * MESMO array (determinístico: o prefixo de cache não muda). Uma resposta convertida perde o
 * `native` (os blocos do provedor teriam o nome antigo — vai pela conversão normal).
 */
export function withReaderCalls(
  messages: ApiMessage[],
  reader: FileReader,
  root: string
): ApiMessage[] {
  let changed = false
  const out = messages.map((m) => {
    if (m.role !== 'assistant' || !m.tool_calls?.length) return m
    let hit = false
    const calls = m.tool_calls.map((t) => {
      const c = readerCall(t.function.name, t.function.arguments, reader, root)
      if (!c) return t
      hit = true
      return { ...t, function: { ...t.function, ...c } }
    })
    if (!hit) return m
    changed = true
    const { native: _n, ...rest } = m
    void _n
    return { ...rest, tool_calls: calls }
  })
  return changed ? out : messages
}
