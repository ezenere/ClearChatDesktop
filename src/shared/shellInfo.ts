// Shell do usuário (detectado no main no start do app) — usado na descrição da tool `shell` para o
// modelo usar a sintaxe certa. Puro/compartilhado: o main injeta (setToolShellInfo) ao detectar; o
// renderer recebe via app.capabilities().shell e injeta igual (mesma descrição no (i) / preview).
// A descrição é determinística por máquina (só nome, variante, versão e SO) — estável para cache de
// prompt. No Windows o shell é o Git Bash ou o PowerShell (ver main/tools/shellWindows.ts): o rótulo
// e as dicas dizem qual, porque a sintaxe muda tudo (bash × PowerShell, /c/… × C:\…).

/** zsh/bash: Linux e macOS (e o Git Bash no Windows); pwsh: PowerShell (só no Windows). */
export type ShellKind = 'zsh' | 'bash' | 'pwsh'

/**
 * Variante no Windows: 'git-bash' = o bash do Git for Windows (MSYS2); 'windows-powershell' = o
 * powershell.exe 5.1 do sistema. pwsh sem variante = PowerShell 7 (pwsh.exe).
 */
export type ShellFlavor = 'git-bash' | 'windows-powershell'

export interface ShellInfoLite {
  name: ShellKind
  /** Ex.: "5.9", "3.2.57", "7.4.6", "5.1". Ausente = ainda não detectada / falhou. */
  version?: string
  /** Ex.: "macOS", "Linux", "Windows". */
  os?: string
  /** Só no Windows (ver ShellFlavor). */
  flavor?: ShellFlavor
}

const major = (v: string | undefined): number => {
  const n = v ? parseInt(v, 10) : NaN
  return Number.isFinite(n) ? n : NaN
}

/** Nome para exibir: "zsh", "bash", "PowerShell" (7) ou "Windows PowerShell" (5.1). */
function displayName(info: ShellInfoLite): string {
  if (info.name !== 'pwsh') return info.name
  return info.flavor === 'windows-powershell' ? 'Windows PowerShell' : 'PowerShell'
}

/** "zsh 5.9 (macOS)", "bash 5.2.37 (Windows, Git Bash)", "PowerShell 7.4.6 (Windows)" */
export function shellInfoLabel(info: ShellInfoLite): string {
  const where = [info.os, info.flavor === 'git-bash' ? 'Git Bash' : ''].filter(Boolean).join(', ')
  return `${displayName(info)}${info.version ? ` ${info.version}` : ''}${where ? ` (${where})` : ''}`
}

const GIT_BASH_TIPS =
  'é o Git Bash (MSYS2) do Git for Windows, não o WSL: caminhos como /c/Users/... ou "C:/Users/..." entre aspas; os programas do Windows (git, node, npm, python) estão no PATH; comandos do cmd com `cmd //c ...` (o MSYS converte `/c` num caminho).'
const BASH3_TIPS =
  'bash 3.2 antigo: sem arrays associativos (declare -A), mapfile/readarray, ${var,,}/${var^^} nem `|&`.'
const PWSH_TIPS =
  'use sintaxe PowerShell, não bash: $env:VAR para variáveis de ambiente, Get-ChildItem, Select-String no lugar de grep, & "C:\\caminho com espaço\\app.exe" para rodar um programa pelo caminho; `&&`/`||` funcionam (PowerShell 7); o exit code é o do último programa nativo executado, mesmo se os comandos do PowerShell depois dele deram certo (falha esperada: termine com `exit 0`).'
const WINPS_TIPS =
  'use sintaxe PowerShell, não bash: $env:VAR para variáveis de ambiente, Get-ChildItem, Select-String no lugar de grep, & "C:\\caminho com espaço\\app.exe" para rodar um programa pelo caminho; sem `&&`/`||` (use `;` e `if ($?) { ... }`); aqui `>`, Out-File, Set-Content, Add-Content e Export-Csv gravam em UTF-8 com BOM e Get-Content lê UTF-8 (arquivo ANSI antigo: `-Encoding Default`); sem BOM: [IO.File]::WriteAllText com caminho absoluto; o exit code é o do último programa nativo executado, mesmo se os comandos do PowerShell depois dele deram certo (falha esperada: termine com `exit 0`).'

/** Uma linha de dicas de sintaxe (vazia quando não há nada especial). */
export function shellSyntaxTips(info: ShellInfoLite): string {
  if (info.name === 'zsh')
    return 'use sintaxe zsh: arrays começam em 1; glob sem correspondência é erro (nomatch — use aspas ou `setopt nullglob`); $var não sofre word splitting (use ${=var} para dividir).'
  if (info.name === 'bash')
    return [
      info.flavor === 'git-bash' ? GIT_BASH_TIPS : '',
      major(info.version) < 4 ? BASH3_TIPS : ''
    ]
      .filter(Boolean)
      .join(' ')
  if (info.name === 'pwsh') return info.flavor === 'windows-powershell' ? WINPS_TIPS : PWSH_TIPS
  return ''
}

/** Prefixo da descrição da tool `shell` com o shell detectado. */
export function shellDescriptionPrefix(info: ShellInfoLite | null): string {
  if (!info) return 'Executa um comando no shell do usuário (zsh ou bash)'
  const tips = shellSyntaxTips(info)
  return `Executa um comando no shell do usuário: ${shellInfoLabel(info)}${tips ? ` — ${tips}` : ''}`
}

let current: ShellInfoLite | null = null

/** Injeta o shell detectado (main no start; renderer a partir de app.capabilities). */
export function setToolShellInfo(info: ShellInfoLite | null): void {
  current = info ? { ...info } : null
}

export function toolShellInfo(): ShellInfoLite | null {
  return current
}
