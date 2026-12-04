// delegate_task `attachments` (1.20.0): imagens/PDFs que o subagente recebe junto com a tarefa — na
// mensagem dele, como anexos (vê o conteúdo; com `attachmentPaths`, também o caminho da cópia). Os
// caminhos seguem a regra de leitura da read_file (raiz do chat, ou as cópias dos anexos / saídas
// salvas mesmo confinado) e a mesma decisão por capacidade, contra o MODELO DO SUBAGENTE.
import { promises as fs } from 'fs'
import { basename } from 'path'
import { modalitySupport } from '@shared/attachments'
import { ATTACHMENT_LIMITS } from '@shared/limits'
import type { ContentPart } from '@shared/types'
import { isAttachmentCopy } from '../attachmentCopies'
import { MEDIA_LIMITS, readMediaFile, sniffMedia, type MediaContext } from '../tools/media'
import { displayPath, resolveReadPath, ToolError } from '../tools/util'

export interface DelegateAttachmentCtx {
  cwd: string
  confine: boolean
  chatId?: string
}

/**
 * `attachments` do delegate_task → parts da mensagem do subagente (descrição + anexo, por arquivo)
 * ou o erro legível para o agente (nada é criado). Ausente/vazio → nenhum part.
 */
export async function delegateAttachmentParts(
  raw: unknown,
  ctx: DelegateAttachmentCtx,
  media: MediaContext | undefined
): Promise<{ parts: ContentPart[] } | { error: string }> {
  if (raw == null) return { parts: [] }
  const list = typeof raw === 'string' ? [raw] : raw
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string' || !p.trim()))
    return { error: 'Erro: "attachments" deve ser uma lista de caminhos (texto).' }
  if (list.length > ATTACHMENT_LIMITS.maxFiles)
    return {
      error: `Erro: no máximo ${ATTACHMENT_LIMITS.maxFiles} anexos por subagente (recebi ${list.length}).`
    }
  if (!list.length) return { parts: [] }
  if (!media)
    return {
      error:
        'Erro: não deu para identificar o provedor/modelo do subagente — sem ele, os anexos não podem ir. Confira "provider"/"model" ou ponha os caminhos na tarefa.'
    }
  const parts: ContentPart[] = []
  for (const p of list as string[]) {
    let abs: string
    try {
      abs = await resolveReadPath(ctx, p)
    } catch (e) {
      return { error: e instanceof ToolError ? e.message : `Erro: "${p}" — ${String(e)}` }
    }
    let size: number
    try {
      const st = await fs.stat(abs)
      if (!st.isFile()) return { error: `Erro: "${p}" não é um arquivo.` }
      size = st.size
    } catch {
      return { error: `Erro: "${p}" não existe.` }
    }
    if (size > MEDIA_LIMITS.imageMaxInputBytes)
      return { error: `Erro: "${p}" é grande demais para anexar ao subagente.` }
    const data = await fs.readFile(abs)
    const kind = sniffMedia(data.subarray(0, 64))
    if (!kind)
      return {
        error: `Erro: "${p}" não é imagem (png/jpg/webp/gif) nem PDF — attachments só leva esses. Para outros arquivos, ponha o caminho na tarefa: o subagente lê com read_file.`
      }
    // o modelo do subagente lê o tipo? (mesma regra da read_file: imagem 'unknown' vai; PDF não)
    const model = await media.model().catch(() => null)
    const support = modalitySupport(kind.kind, model, media.providerKind)
    if (support === 'unsupported' || (support === 'unknown' && kind.kind === 'pdf'))
      return {
        error: `Erro: o modelo do subagente ${support === 'unsupported' ? 'não lê' : 'pode não ler'} ${kind.kind === 'image' ? 'imagens' : 'PDFs'} — "${p}" não pode ir como anexo. Escolha um modelo que leia (model/provider) ou descreva o conteúdo na tarefa.`
      }
    // a cópia de um anexo chega com o nome original (sem o prefixo do sha)
    const shown = isAttachmentCopy(abs)
      ? basename(abs).replace(/^[0-9a-f]{16}-/, '')
      : displayPath(ctx.cwd, abs)
    const r = await readMediaFile({ data, kind: kind.kind, mime: kind.mime, shown, media })
    if (r.status === 'error' || !r.parts) return { error: r.text }
    // a descrição termina em quebra de linha: nas visões em texto (contentText junta os text parts
    // sem separador) ela não cola no texto da tarefa
    parts.push(
      ...r.parts.map((part) =>
        part.type === 'text' && !part._attachment ? { ...part, text: `${part.text}\n` } : part
      )
    )
  }
  return { parts }
}
