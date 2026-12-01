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
    // O Claude Code não entrega ao modelo um PDF que chega como recurso MCP: ele salva o arquivo
    // numa pasta dele e passa só o caminho (verificado em 2026-12-01, claude 2.1.333). O modelo
    // fica sabendo que o PDF não veio — anexado na conversa, ele vai inteiro.
    return {
      type: 'text',
      text: `[${p.file.filename}: este motor não recebe PDF como resultado de ferramenta — para ver o conteúdo, peça ao usuário para anexar o arquivo na conversa (anexos vão inteiros)]`
    }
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
