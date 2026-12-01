// Resultado de uma tool do ClearChat → resultado MCP devolvido ao motor pela ponte. O conteúdo já
// vem com os anexos expandidos (data URLs — `expandAttachments`).
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { ContentPart } from '@shared/types'

const DATA_URL = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s

type McpContent = CallToolResult['content'][number]

function partToMcp(p: ContentPart): McpContent | null {
  if (p.type === 'text') return p.text ? { type: 'text', text: p.text } : null
  if (p.type === 'image_url') {
    const m = DATA_URL.exec(p.image_url.url)
    return m
      ? { type: 'image', data: m[2], mimeType: m[1] }
      : { type: 'text', text: `[imagem: ${p.image_url.url}]` }
  }
  if (p.type === 'file') {
    // Antigravity: vai como recurso. Claude Code: salva o recurso em disco e passa só o caminho
    // ao modelo, que o abre pela Read nativa (liberada só na pasta desses resultados — claudeArgs).
    const m = DATA_URL.exec(p.file.file_data)
    return m
      ? {
          type: 'resource',
          resource: {
            uri: `file:///${encodeURIComponent(p.file.filename)}`,
            mimeType: m[1],
            blob: m[2]
          }
        }
      : { type: 'text', text: `[arquivo: ${p.file.filename}]` }
  }
  if (p.type === 'input_audio') return { type: 'text', text: '[áudio não suportado pelo motor]' }
  return null
}

/** `isError` = a tool falhou, foi negada ou cancelada (o texto explica ao modelo). */
export function outcomeToMcp(
  content: string | ContentPart[] | null | undefined,
  isError: boolean
): CallToolResult {
  const blocks: McpContent[] =
    typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : (content ?? []).map(partToMcp).filter((b): b is McpContent => !!b)
  if (!blocks.length) blocks.push({ type: 'text', text: '(sem saída)' })
  return { content: blocks, ...(isError ? { isError: true } : {}) }
}
