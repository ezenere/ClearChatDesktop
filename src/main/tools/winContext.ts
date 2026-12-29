// Contexto do Windows para o bloco <environment> (request.ts): formato regional, programas que rodam
// de verdade e Office. Motivo (2026-12-29): o modelo tentou o `python` que era só o atalho da
// Microsoft Store e escreveu formatos de data em inglês num Excel em pt-BR.
// Lido uma vez por execução do app (o PATH do processo também não muda): estável para o cache do
// prompt. Falha numa leitura → a linha dela não aparece. Puro/injetável: testes rodam no Linux.
import { spawnSync } from 'child_process'
import { existsSync, readlinkSync } from 'fs'
import { win32 } from 'path'
import { systemRoot, winPathDirs, type WinEnv } from './shellWindows'

export interface WinProbe {
  env: WinEnv
  /** Saída de `reg query <chave>` ('' = falhou). */
  reg: (key: string) => string
  exists: (p: string) => boolean
  /** Destino do link/atalho de execução; null = não é link. */
  link: (p: string) => string | null
}

const INTERNATIONAL = 'HKCU\\Control Panel\\International'
const APP_PATHS = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths'
const PROGRAMS = ['python', 'py', 'node', 'git', 'pwsh'] as const
const OFFICE: readonly [string, string][] = [
  ['excel.exe', 'Excel'],
  ['winword.exe', 'Word'],
  ['powerpnt.exe', 'PowerPoint'],
  ['outlook.exe', 'Outlook']
]

/** Valores de um `reg query` ("    sList    REG_SZ    ;"). */
export function parseRegValues(out: string): Record<string, string> {
  const v: Record<string, string> = {}
  for (const l of out.split(/\r?\n/)) {
    const m = /^ {4}(\S+) {4}REG_\w+ {4}(.*)$/.exec(l)
    if (m) v[m[1]] = m[2]
  }
  return v
}

/** "pt-BR (data dd/MM/yyyy, decimal ",", milhar ".", lista ";")" */
function regionalLine(out: string): string | null {
  const v = parseRegValues(out)
  if (!v.LocaleName) return null
  const sep = (s: string | undefined): string => (s && /^[!-~]+$/.test(s) ? `"${s}"` : 'espaço')
  const parts = [
    v.sShortDate ? `data ${v.sShortDate}` : '',
    v.sDecimal ? `decimal ${sep(v.sDecimal)}` : '',
    v.sThousand !== undefined ? `milhar ${sep(v.sThousand)}` : '',
    v.sList ? `lista ${sep(v.sList)}` : ''
  ].filter(Boolean)
  return `formato regional: ${v.LocaleName}${parts.length ? ` (${parts.join(', ')})` : ''}`
}

/**
 * O que `<nome>` roda, pela ordem do PATH. 'store' = o atalho que só abre a Microsoft Store — pelo
 * DESTINO do link: um Python instalado pela Store também é um atalho em WindowsApps, e o `stat` dos
 * dois falha com EACCES (existsSync diz que não existem).
 */
export function findProgram(name: string, p: WinProbe): 'ok' | 'store' | 'none' {
  for (const dir of winPathDirs(p.env))
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const file = win32.join(dir, name + ext)
      const target = p.link(file)
      if (target) return /\\AppInstallerPythonRedirector\.exe$/i.test(target) ? 'store' : 'ok'
      if (p.exists(file)) return 'ok'
    }
  return 'none'
}

function programsLine(p: WinProbe): string {
  const found: string[] = []
  const missing: string[] = []
  for (const name of PROGRAMS) {
    const r = findProgram(name, p)
    if (r === 'ok') found.push(name)
    else missing.push(r === 'store' ? `${name} (só o atalho da Microsoft Store, não roda)` : name)
  }
  return `programas no PATH: ${found.join(', ') || 'nenhum destes'}${missing.length ? `; ausentes: ${missing.join(', ')}` : ''}`
}

function officeLine(out: string): string | null {
  if (!out.trim()) return null
  const keys = out.toLowerCase().split(/\r?\n/)
  const apps = OFFICE.filter(([exe]) => keys.some((k) => k.trim().endsWith(`\\${exe}`)))
  return `office: ${apps.map(([, label]) => label).join(', ') || 'não instalado'}`
}

/** Linhas do bloco <environment> (puro). */
export function windowsContextLines(p: WinProbe): string[] {
  return [regionalLine(p.reg(INTERNATIONAL)), programsLine(p), officeLine(p.reg(APP_PATHS))].filter(
    (l): l is string => !!l
  )
}

let cache: string[] | null = null

/** Linhas deste computador (uma leitura por execução do app; ~2 `reg query`). */
export function windowsContext(): string[] {
  if (cache) return cache
  const env = process.env
  const exe = win32.join(systemRoot(env), 'System32', 'reg.exe')
  try {
    cache = windowsContextLines({
      env,
      reg: (key) =>
        spawnSync(exe, ['query', key], { encoding: 'utf8', timeout: 3000, windowsHide: true })
          .stdout ?? '',
      exists: existsSync,
      link: (p) => {
        try {
          return readlinkSync(p)
        } catch {
          return null
        }
      }
    })
  } catch {
    cache = []
  }
  return cache
}
