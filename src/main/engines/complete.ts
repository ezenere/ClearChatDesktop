// Chamadas avulsas por um motor de assinatura (compactação, título, juiz do Smart-Approve, captura
// de contexto, extração de memória): uma resposta só, sem tools, numa sessão descartável — o
// `streamChat` despacha para cá quando a request é de um motor.
import type { BuiltRequest } from '../agent/request'
import type { StreamAccumulator } from '../agent/llm'
import { runClaudeTurn } from './claudeTurn'
import { agyAccountProblem, agyRuntime, claudeRuntime } from './runtime'
import { agyThoughtLevel, runAgyTurn } from './antigravity'
import { randomUUID } from 'crypto'

function copyInto(from: StreamAccumulator, to: StreamAccumulator): void {
  to.content = from.content
  to.reasoning = from.reasoning
  if (from.usage) to.usage = from.usage
  if (from.model) to.model = from.model
  if (from.finishReason) to.finishReason = from.finishReason
  if (from.reasoningStartedAt != null) to.reasoningStartedAt = from.reasoningStartedAt
  if (from.reasoningEndedAt != null) to.reasoningEndedAt = from.reasoningEndedAt
}

export async function engineComplete(
  req: BuiltRequest,
  signal: AbortSignal,
  acc: StreamAccumulator,
  onUpdate: () => void
): Promise<StreamAccumulator> {
  if (req.kind === 'antigravity') return agyComplete(req, signal, acc, onUpdate)
  if (req.kind !== 'claude-code') throw new Error('Este motor não faz chamadas avulsas.')
  const maxTokens = req.body.max_tokens
  const rt = await claudeRuntime({
    maxOutputTokens: typeof maxTokens === 'number' ? maxTokens : undefined
  })
  if ('error' in rt) throw new Error(rt.error)
  const body = { ...req.body }
  delete body.tools
  delete body.tool_choice
  const r = await runClaudeTurn(
    {
      bin: rt.bin,
      env: rt.env,
      cwd: rt.cwd,
      version: rt.version,
      body,
      model: String(body.model ?? ''),
      effort: (body.output_config as { effort?: string } | undefined)?.effort ?? null,
      resume: null,
      ephemeral: true
    },
    {
      signal,
      onDraft: (a) => {
        copyInto(a, acc)
        onUpdate()
      },
      onCommit: (a) => {
        copyInto(a, acc)
        onUpdate()
      },
      runTool: async () => ({
        content: [{ type: 'text', text: 'Erro: sem tools nesta chamada.' }],
        isError: true
      })
    }
  )
  if (r.kind === 'error') throw new Error(r.error)
  // 'yielded' não acontece aqui (sem `cutAtBoundary`)
  if (r.kind !== 'final') throw new Error('Cancelado.')
  if (!acc.content && r.text) acc.content = r.text
  acc.completed = true
  return acc
}

/** Chamada avulsa pelo Antigravity: processo próprio, sem tools, conversa apagada no fim. */
async function agyComplete(
  req: BuiltRequest,
  signal: AbortSignal,
  acc: StreamAccumulator,
  onUpdate: () => void
): Promise<StreamAccumulator> {
  const key = `avulsa-${randomUUID()}`
  const rt = await agyRuntime(key)
  if ('error' in rt) throw new Error(rt.error)
  const problem = agyAccountProblem(rt.home)
  if (problem) throw new Error(problem)
  const body = { ...req.body }
  delete body.tools
  const effort = body.reasoning_effort
  const r = await runAgyTurn(
    {
      spawn: rt.spawn,
      hostKey: key,
      body,
      model: String(body.model ?? ''),
      effort: typeof effort === 'string' ? agyThoughtLevel(effort) : null,
      resume: null,
      ephemeral: true
    },
    {
      signal,
      onDraft: (a) => {
        copyInto(a, acc)
        onUpdate()
      },
      onCommit: (a) => {
        copyInto(a, acc)
        onUpdate()
      },
      runTool: async () => ({
        content: [{ type: 'text', text: 'Erro: sem tools nesta chamada.' }],
        isError: true
      })
    }
  )
  if (r.kind === 'error') throw new Error(r.error)
  if (r.kind === 'aborted') throw new Error('Cancelado.')
  if (!acc.content && r.text) acc.content = r.text
  acc.completed = true
  return acc
}
