// Onde e como rodar cada motor neste computador: binário (pelo PATH do shell de login — o app
// aberto pelo menu pode não ter `~/.local/bin`), ambiente por lista e a pasta de trabalho do motor
// (dentro dos dados do ClearChat: as sessões nativas ficam separadas das do usuário).
import { app } from 'electron'
import { execFile } from 'child_process'
import { join } from 'path'
import { userEnv } from '../tools/shellEnv'
import {
  claudeAccountProblem,
  claudeEnv,
  claudeInfo,
  findClaudeBinary,
  type ClaudeInfo
} from './claudeCode'

export interface ClaudeRuntime {
  bin: string
  env: Record<string, string>
  cwd: string
  version: string
}

const versions = new Map<string, string>()

function binVersion(bin: string, env: Record<string, string>): Promise<string> {
  const cached = versions.get(bin)
  if (cached) return Promise.resolve(cached)
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      ['--version'],
      { env, timeout: 5_000, windowsHide: true },
      (_err, stdout) => {
        // guardado mesmo sem versão: a consulta não se repete a cada turno
        const v = /(\d+\.\d+\.\d+)/.exec(String(stdout ?? ''))?.[1] ?? '0.0.0'
        versions.set(bin, v)
        resolve(v)
      }
    )
    child.stdin?.end()
  })
}

export const CLAUDE_NOT_FOUND =
  'O Claude Code não está instalado neste computador (não achei o `claude`). Instale pelo site oficial da Anthropic e faça o login no terminal (`claude`).'

export async function claudeRuntime(
  opts: { maxOutputTokens?: number } = {}
): Promise<ClaudeRuntime | { error: string }> {
  const user = (await userEnv()).env ?? process.env
  const bin = findClaudeBinary(user)
  if (!bin) return { error: CLAUDE_NOT_FOUND }
  const env = claudeEnv(user, opts)
  return {
    bin,
    env,
    cwd: join(app.getPath('userData'), 'engines', 'claude-code'),
    version: await binVersion(bin, env)
  }
}

/** Conta e modelos do `claude` (initialize — não chama modelo). */
export async function claudeAccount(): Promise<ClaudeInfo & { bin: string }> {
  const rt = await claudeRuntime()
  if ('error' in rt) throw new Error(rt.error)
  const info = await claudeInfo({ bin: rt.bin, env: rt.env, cwd: rt.env.HOME || process.cwd() })
  return { ...info, version: info.version ?? rt.version, bin: rt.bin }
}

const ACCOUNT_TTL_MS = 10 * 60_000
let accountCheck: { at: number; problem: string | null } | null = null

/**
 * A conta do `claude` é de assinatura? (cacheado por 10 min — o initialize abre um processo). Sem
 * assinatura o turno NÃO roda: a cobrança iria por token.
 */
export async function claudeAccountCheck(): Promise<string | null> {
  if (accountCheck && Date.now() - accountCheck.at < ACCOUNT_TTL_MS) return accountCheck.problem
  try {
    const problem = claudeAccountProblem(await claudeAccount())
    accountCheck = { at: Date.now(), problem }
    return problem
  } catch (e) {
    return (e as Error).message
  }
}
