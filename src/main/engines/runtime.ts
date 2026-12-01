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
import {
  AGY_PERSONAL_RISK,
  agyAccountKind,
  agyEnv,
  findAgyBinary,
  parseAgyModels,
  parseAgyUsage,
  setAgyTrashStore,
  type AgyModel,
  type AgyQuota,
  type AgySpawn
} from './antigravity'
import { settingsRepo } from '../repo'
import { AGY_PERSONAL_SETTING } from '@shared/providerKinds'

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

// ---------------- Antigravity ----------------

export { AGY_PERSONAL_SETTING }

export const AGY_NOT_FOUND =
  'O Antigravity CLI não está instalado neste computador (não achei o `agy`). Instale pelo site oficial do Google e faça o login no terminal (`agy`).'

// conversas descartadas do agy: lista local (sobrevive ao fechar o app)
const AGY_TRASH_SETTING = 'engineAntigravityTrash'
setAgyTrashStore({
  load: () => {
    const v = settingsRepo.get<string[]>(AGY_TRASH_SETTING)
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
  },
  save: (ids) => settingsRepo.set(AGY_TRASH_SETTING, ids.length ? ids : null)
})

export async function agyRuntime(
  sessionKey: string
): Promise<{ spawn: AgySpawn; home: string } | { error: string }> {
  const user = (await userEnv()).env ?? process.env
  const bin = findAgyBinary(user)
  if (!bin) return { error: AGY_NOT_FOUND }
  const env = agyEnv(user)
  const safe = sessionKey.replace(/[^A-Za-z0-9_-]/g, '_')
  return {
    spawn: { bin, env, cwd: join(app.getPath('userData'), 'engines', 'antigravity', safe) },
    home: env.HOME || env.USERPROFILE || ''
  }
}

/** Conta pessoal sem o aceite do risco → o turno não roda (null = pode rodar). */
export function agyAccountProblem(home: string): string | null {
  const kind = agyAccountKind(home)
  if (kind === 'business') return null
  if (settingsRepo.get<boolean>(AGY_PERSONAL_SETTING) === true) return null
  return `${AGY_PERSONAL_RISK} Para usar mesmo assim: Configurações → Provedores → Antigravity → "Conta pessoal: por minha conta e risco".`
}

function execOut(
  bin: string,
  args: string[],
  env: Record<string, string>,
  cwd: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = execFile(
      bin,
      args,
      { env, cwd, timeout: 60_000, windowsHide: true, maxBuffer: 4 << 20 },
      (err, stdout) => (err && !stdout ? reject(err) : resolve(String(stdout ?? '')))
    )
    c.stdin?.end()
  })
}

export interface AgyInfo {
  version?: string
  models: AgyModel[]
  quota: AgyQuota[]
  account: 'business' | 'personal' | 'unknown'
}

/** Versão, modelos, cota e tipo da conta — nada disso gasta cota. */
export async function agyInfo(): Promise<AgyInfo> {
  const rt = await agyRuntime('info')
  if ('error' in rt) throw new Error(rt.error)
  const { bin, env } = rt.spawn
  const cwd = rt.home || process.cwd()
  const [version, models, usage] = await Promise.all([
    execOut(bin, ['--version'], env, cwd).catch(() => ''),
    execOut(bin, ['models'], env, cwd),
    execOut(bin, ['-p', '/usage', '--output-format', 'json'], env, cwd).catch(() => '')
  ])
  return {
    version: /(\d+\.\d+\.\d+)/.exec(version)?.[1],
    models: parseAgyModels(models),
    quota: parseAgyUsage(usage),
    account: agyAccountKind(rt.home)
  }
}

/** Só a cota do agy (`/usage` em JSON — não gasta cota). null = indisponível. */
export async function agyUsage(): Promise<AgyQuota[] | null> {
  const rt = await agyRuntime('info')
  if ('error' in rt) return null
  const out = await execOut(
    rt.spawn.bin,
    ['-p', '/usage', '--output-format', 'json'],
    rt.spawn.env,
    rt.home || process.cwd()
  ).catch(() => '')
  const q = parseAgyUsage(out)
  return q.length ? q : null
}
