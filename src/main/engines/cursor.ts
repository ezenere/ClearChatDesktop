// Cursor da sessão nativa de um motor (tabela local `engine_sessions`): qual sessão do motor
// espelha a sessão do ClearChat e até que mensagem. Retomar a sessão nativa preserva o cache do
// provedor; reimportar recomeça o cache.
import type { EngineKind } from '@shared/providerKinds'

export interface EngineCursor {
  engine: EngineKind
  nativeSessionId: string
  /** Última mensagem do histórico do ClearChat que a sessão nativa já tem. */
  lastMessageId: string
  /**
   * Marca do agente com que a sessão nativa foi criada (system prompt + tools). O Antigravity
   * guarda o agente DENTRO da conversa: retomar com outro prompt manteria o antigo.
   */
  promptHash?: string
}

/**
 * Dá para RETOMAR a sessão nativa? Só se a última mensagem que ela tem ainda está no que vai para o
 * modelo (mesmo ramo, depois da última compactação) e, depois dela, só chegaram mensagens do
 * usuário (as novas vão como entrada). Qualquer outra coisa — resposta de outro provedor, edição,
 * troca de ramo, compactação, turno interrompido — reimporta.
 */
export function canResume(
  sent: readonly { id: string; message: { role: string }; meta?: { kind?: string } }[],
  cursor: EngineCursor | null | undefined,
  engine: EngineKind,
  /** Marca do agente atual; diferente da do cursor = reimporta (agente novo). */
  promptHash?: string
): boolean {
  if (!cursor || cursor.engine !== engine) return false
  if (promptHash !== undefined && cursor.promptHash !== promptHash) return false
  const i = sent.findIndex((m) => m.id === cursor.lastMessageId)
  if (i < 0) return false
  const after = sent.slice(i + 1)
  return (
    after.length > 0 &&
    after.every((m) => m.message.role === 'user' && m.meta?.kind !== 'compaction')
  )
}
