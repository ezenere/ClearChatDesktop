// Log de depuração da assinatura ChatGPT (2026-12-07: um limite do plano virou "erro desconhecido"
// e o corpo cru não ficou em lugar nenhum). Arquivo local `<userData>/logs/chatgpt-debug.log`,
// sempre ligado e pequeno: corpos de erro crus (HTTP e eventos `error`/`response.failed`, sem o
// pedido ecoado), os cabeçalhos de cota/ids da 1ª resposta de cada provedor por execução e sinais
// do stream (retenção por segurança). Nunca o token: o texto já chega sem credenciais
// (`redactSecrets` em agent/llm.ts) e o Authorization é do pedido, que não é registrado.
// Passou de 512 KB → fica a metade mais nova. Nunca sincroniza.
import { app } from 'electron'
import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_BYTES = 512 * 1024

let queue: Promise<void> = Promise.resolve()

export const chatgptDebugLogPath = (): string =>
  join(app.getPath('userData'), 'logs', 'chatgpt-debug.log')

async function write(line: string): Promise<void> {
  const file = chatgptDebugLogPath()
  await mkdir(join(file, '..'), { recursive: true })
  await appendFile(file, `[${new Date().toISOString()}] ${line.replace(/\n/g, '\\n')}\n`, 'utf8')
  const st = await stat(file)
  if (st.size > MAX_BYTES) {
    const text = await readFile(file, 'utf8')
    const keep = text.slice(text.length - MAX_BYTES / 2)
    await writeFile(file, keep.slice(keep.indexOf('\n') + 1), 'utf8')
  }
}

/** Acrescenta uma linha (em ordem; falha de disco só vai para o console). */
export function chatgptDebugLog(line: string): void {
  queue = queue
    .then(() => write(line))
    .catch((e) => console.error('[clearchat] chatgpt-debug.log', e))
}

/** Testes: espera as escritas pendentes. */
export function flushChatgptDebugLog(): Promise<void> {
  return queue
}
