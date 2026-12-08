// Faxina do app (pedido do usuário 2026-12-08), tudo melhor esforço e fora do caminho crítico:
//  - liga quem apaga as sessões nativas dos motores quando uma sessão/chat do ClearChat é apagado
//    (`nativeSessions.ts`: os ids são lidos antes do cascade) — o JSONL (e a pasta `<id>/`) do Claude
//    Code e a conversa do Antigravity (lista de descarte do `agy`);
//  - guarda a última falha/sucesso de cada provedor num setting LOCAL (`providerStatus.ts`) — o
//    `list_models` mostra a situação;
//  - alguns segundos depois do início e depois uma vez por dia: varre as sessões do Claude Code que
//    nenhuma linha de `engine_sessions` usa (e sobras de `.prompts`; só a pasta DO APP — nunca as
//    outras de `~/.claude/projects`) e apaga os subagentes parados há mais de 30 dias
//    (`staleSubagents.ts`, `runner.purgeStaleSubagents`). O log traz só contagem e bytes.
import { app } from 'electron'
import { isAbsolute, join } from 'path'
import { claudeEnv, claudeProjectsDir } from './engines/claudeCode'
import { removeClaudeSession, sweepClaudeSessions } from './engines/claudeSessions'
import { forgetAgyConversation } from './engines/antigravity'
import { activeClaudeSessions } from './engines/claudeTurn'
import { setNativeSessionRemover, usedNativeIds, type NativeRef } from './engines/nativeSessions'
import { getDb } from './db'
import { providersRepo, settingsRepo } from './repo'
import { PROVIDER_STATUS_SETTING, providerStatus } from './providerStatus'
import { purgeStaleSubagents } from './agent/runner'
import { userEnv } from './tools/shellEnv'
import { syncEngine } from './sync'

/** Início da varredura depois da abertura do app (fora do caminho crítico). */
export const JANITOR_DELAY_MS = 20_000
export const JANITOR_INTERVAL_MS = 24 * 3_600_000

export interface ClaudePaths {
  cwd: string
  projectsDir: string
  promptsDir: string
}

/**
 * As pastas do motor Claude Code deste app: a pasta de trabalho (`<userData>/engines/claude-code`),
 * onde o CLI grava as sessões dela e os system prompts por turno. Sem precisar do binário. null =
 * caminho que não dá para confiar (HOME vazio → caminho relativo): nada é apagado.
 */
export async function claudePaths(): Promise<ClaudePaths | null> {
  const user = (await userEnv()).env ?? process.env
  const cwd = join(app.getPath('userData'), 'engines', 'claude-code')
  const projectsDir = claudeProjectsDir(cwd, claudeEnv(user))
  if (!isAbsolute(cwd) || !isAbsolute(projectsDir)) return null
  return { cwd, projectsDir, promptsDir: join(cwd, '.prompts') }
}

/** Quem apaga o que os motores guardaram de uma sessão/chat apagado. */
async function removeNative(refs: NativeRef[]): Promise<void> {
  // um id que outra sessão ainda usa fica (o banco já perdeu as linhas apagadas)
  const used = usedNativeIds(getDb())
  const gone = refs.filter((r) => !used.has(r.id))
  const claude = gone.filter((r) => r.engine === 'claude-code')
  if (claude.length) {
    const paths = await claudePaths()
    if (paths) for (const r of claude) removeClaudeSession(paths.projectsDir, r.id)
  }
  // Antigravity: a conversa vai para a lista de descarte (o `agy conversations clean` apaga quando o
  // próximo processo do motor sobe — ele pula conversas abertas)
  for (const r of gone) if (r.engine === 'antigravity') forgetAgyConversation(r.id)
}

/** O chat é deste computador? (sem sync: sim; com sync: hospedado/local aqui — nunca de outro.) */
export function isLocalChat(chatId: string): boolean {
  const e = syncEngine()
  if (!e || !e.active) return true
  if (e.host.isViewerChat(chatId)) return false
  return e.host.mode(chatId) === 'local'
}

const mb = (n: number): string => `${(n / 1_048_576).toFixed(1)} MB`

/** Uma rodada da faxina (nunca lança). */
export async function runJanitor(): Promise<void> {
  try {
    const paths = await claudePaths()
    if (paths) {
      const freed = sweepClaudeSessions({
        projectsDir: paths.projectsDir,
        promptsDir: paths.promptsDir,
        keep: usedNativeIds(getDb()),
        active: activeClaudeSessions()
      })
      if (freed.files)
        console.log(
          `[clearchat] sessões órfãs do Claude Code apagadas: ${freed.files} (${mb(freed.bytes)} liberados)`
        )
    }
  } catch (e) {
    console.error('[clearchat] varredura das sessões do Claude Code', e)
  }
  try {
    const n = await purgeStaleSubagents(isLocalChat)
    if (n) console.log(`[clearchat] subagentes parados há mais de 30 dias apagados: ${n}`)
  } catch (e) {
    console.error('[clearchat] limpeza de subagentes parados', e)
  }
}

let timers: NodeJS.Timeout[] = []

/** Liga tudo (depois de `getDb()` e `initRunner()`): o apagador, o setting das falhas e a faxina. */
export function startJanitor(): void {
  setNativeSessionRemover(removeNative)
  providerStatus.setStorage({
    load: () => settingsRepo.get(PROVIDER_STATUS_SETTING),
    save: (all) => settingsRepo.set(PROVIDER_STATUS_SETTING, all)
  })
  try {
    providerStatus.prune(new Set(providersRepo.list().map((p) => p.id)))
  } catch (e) {
    console.error('[clearchat] situação dos provedores', e)
  }
  const first = setTimeout(() => void runJanitor(), JANITOR_DELAY_MS)
  const daily = setInterval(() => void runJanitor(), JANITOR_INTERVAL_MS)
  first.unref()
  daily.unref()
  timers = [first, daily]
}

export function stopJanitor(): void {
  for (const t of timers) {
    clearTimeout(t)
    clearInterval(t)
  }
  timers = []
  setNativeSessionRemover(null)
}
