import {
  app,
  shell,
  BrowserWindow,
  nativeImage,
  nativeTheme,
  protocol,
  safeStorage,
  session
} from 'electron'
import { join, resolve } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { closeDb, getDb, getDbPath } from './db'
import { registerIpc, resetVoiceForWebContents, shutdownGpuVoice, shutdownVoiceCall } from './ipc'
import { initMcp, shutdownMcp } from './mcp'
import { chatgptAccessToken, configureChatgptAuth } from './chatgpt/auth'
import { chatgptDebugLog } from './chatgpt/debugLog'
import { setChatgptObserver, setChatgptTokenSource } from './agent/llm'
import { setSideInfoWarmer } from './agent/request'
import { ensureModelList } from './providers'
import { noteChatgptQuota } from './engines/quota'
import { startJanitor } from './janitor'
import { shutdownSttWorker } from './voice/sttWorkerHost'
import { shutdownTtsWorker } from './voice/ttsWorkerHost'
import { registerEventWindow } from './events'
import { installContextMenu, setupSpellcheck } from './contextMenu'
import { initSync, setSyncWindow, shutdownSync, syncEngine } from './sync'
import { initRunner, shutdownRunner } from './agent/runner'
import { initScheduler, shutdownScheduler } from './schedule/service'
import { emit } from './events'
import { initShell, withMacToolPaths } from './tools/shellEnv'
import {
  gcProcessLogs,
  killAllProcesses,
  recoverShellJobs,
  setProcessListener,
  setProcessLogDir
} from './tools/processes'
import { gcToolOutputs, setToolOutputDir } from './tools/toolOutputs'
import { gcWorktrees, setWorktreeDir } from './agent/worktree'
import { pruneAttachmentCopies, setAttachmentCopyBase } from './attachmentCopies'
import { chatsRepo } from './repo'
import { migrateLegacyData } from './migrate'
import { initialWindowColors, TITLEBAR_HEIGHT } from './windowTheme'
import { initUpdates, shutdownUpdates } from './updates'
import { setImageProcessor } from './tools/media'
import { nativeImageProcessor } from './imageResize'
import { ATTACHMENT_SCHEME, parseAttachmentUrl } from '@shared/attachments'
import { VIEWER_SCHEME } from '@shared/fileViewer'
import { serveViewerRequest, setViewerDeviceSource } from './fileViewer'
import { cleanViewerTemp, setViewerTempDir } from './viewerTemp'
import {
  attachmentsDir,
  gcAttachments,
  mimeForFile,
  readAttachment,
  referencedFilesInDb,
  setAttachmentsDir
} from './attachments'

const APP_NAME = 'ClearChat'
const APP_ID = 'com.clearchat.app'
/** Espera máxima pela lista de modelos antes de uma chamada lateral (a busca segue depois). */
const SIDE_LIST_WAIT_MS = 5000

// Nome explícito: define userData (~/.config/ClearChat) e o WM_CLASS da janela no Linux
// (o app_id no Wayland vem de "desktopName" no package.json → clearchat.desktop).
app.setName(APP_NAME)

// macOS: o PATH do Finder/Dock não tem o Homebrew (espeak-ng etc.); antes de criar processos filhos.
process.env.PATH = withMacToolPaths(process.env.PATH ?? '')

// Testes isolados: CLEARCHAT_USER_DATA sobrescreve o diretório userData (banco etc.). Antes do ready.
const isolatedUserData = process.env['CLEARCHAT_USER_DATA']
if (isolatedUserData) {
  app.setPath('userData', resolve(isolatedUserData))
  // cópias dos anexos para as tools também isoladas (não a pasta temporária do app de verdade)
  if (!process.env['CLEARCHAT_ATTACHMENT_COPY_BASE'])
    setAttachmentCopyBase(join(resolve(isolatedUserData), 'tmp-copies'))
}

// Uma instância por userData: um segundo processo abriria outro cliente de sync com a mesma sessão do
// dispositivo (os WebSockets se derrubam) e outro dono do banco. A segunda tentativa só traz a janela
// existente para a frente. O lock vale por userData, então testes com CLEARCHAT_USER_DATA isolados
// continuam podendo rodar lado a lado.
if (!app.requestSingleInstanceLock()) app.exit(0)

let mainWindow: BrowserWindow | null = null

app.on('second-instance', () => {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null
  if (!win) {
    if (app.isReady()) mainWindow = createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
})

// clearchat-attachment://<sha256>.<ext> → arquivo do store de anexos (miniaturas no renderer).
// clearchat-file://<token>/<nome> → arquivo da allowlist do visualizador (present_file / aba
// Arquivos). Sem supportFetchAPI/corsEnabled: o renderer só usa em <img>/<iframe>/<video> (stream:
// pedidos com Range para o vídeo tocar e avançar); texto vem por IPC.
protocol.registerSchemesAsPrivileged([
  {
    scheme: ATTACHMENT_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true }
  },
  { scheme: VIEWER_SCHEME, privileges: { standard: true, secure: true, stream: true } }
])

function createWindow(): BrowserWindow {
  // cores da moldura na aparência gravada (o renderer atualiza a cada troca de tema)
  const theme = initialWindowColors()
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: APP_NAME,
    backgroundColor: theme.background,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: theme.background,
      symbolColor: theme.symbol,
      height: TITLEBAR_HEIGHT
    },
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  })

  registerEventWindow(win)
  // presença (sync §24): o chat aberto só conta como "à vista" com a janela visível e não minimizada
  setSyncWindow(win)
  // botão direito: menu nativo (edição/seleção/links/imagens + ações da mensagem) — SPEC → "Menu de contexto"
  installContextMenu(win, { appActions: true })
  win.once('ready-to-show', () => win.show())

  // Voz: o estado do main (sessão de transcrição, chamada) é do renderer desta janela — se ele
  // recarregar, navegar, cair ou a janela fechar, nada fica órfão no main (SPEC → "Áudio").
  const wcId = win.webContents.id
  win.webContents.on('render-process-gone', (_e, details) =>
    resetVoiceForWebContents(wcId, `caiu (${details.reason})`)
  )
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument)
      resetVoiceForWebContents(wcId, 'recarregou/navegou')
  })
  win.on('closed', () => resetVoiceForWebContents(wcId, 'janela fechada'))

  // Links externos abrem no navegador do sistema, nunca dentro do app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return win
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId(APP_ID)
  nativeTheme.themeSource = 'dark'
  // corretor ortográfico pt-BR + en-US nos campos de texto (macOS: corretor do sistema)
  setupSpellcheck(session.defaultSession)

  // F12 abre DevTools em dev; ignora Ctrl+R em produção.
  app.on('browser-window-created', (_, window) => optimizer.watchWindowShortcuts(window))

  // Dados do nome antigo (~/.config/CleartChat/cleartchat.db) → ~/.config/ClearChat/clearchat.db.
  // Só no userData padrão; o diretório antigo fica intacto.
  if (!isolatedUserData) {
    try {
      const r = migrateLegacyData(app.getPath('userData'))
      if (r.migrated) console.log(`[clearchat] banco migrado (${r.reason}): ${r.from} → ${r.to}`)
      else if (r.reason.startsWith('error')) console.warn(`[clearchat] migração: ${r.reason}`)
    } catch (e) {
      console.error('[clearchat] migração', e)
    }
  }

  getDb()
  console.log(`[clearchat] db: ${getDbPath()}`)

  // Anexos: store content-addressed + GC de arquivos que nenhuma mensagem referencia.
  setAttachmentsDir(join(app.getPath('userData'), 'attachments'))
  // read_file: imagens grandes são reduzidas antes de ir ao modelo
  setImageProcessor(nativeImageProcessor(nativeImage))
  try {
    // carência de 24 h: anexos recebidos por attach.put (chat ao vivo, sync §23.7) e ainda não
    // usados num envio ficam (ATTACH_UNUSED_GRACE_H)
    const gc = gcAttachments(attachmentsDir(), referencedFilesInDb(getDb()), {
      graceMs: 24 * 3600_000
    })
    if (gc.deleted.length) console.log(`[clearchat] anexos órfãos apagados: ${gc.deleted.length}`)
  } catch (e) {
    console.error('[clearchat] gc de anexos', e)
  }
  // cópias dos anexos para as tools (pasta temporária): as velhas saem; são refeitas quando precisa
  pruneAttachmentCopies()
  protocol.handle(ATTACHMENT_SCHEME, async (req) => {
    const file = parseAttachmentUrl(req.url.replace(/\/+$/, ''))
    if (!file) return new Response('bad request', { status: 400 })
    const serve = (): Response =>
      new Response(new Uint8Array(readAttachment(file)), {
        headers: { 'content-type': mimeForFile(file), 'cache-control': 'max-age=31536000' }
      })
    try {
      return serve()
    } catch {
      // chat só ao vivo de outro dispositivo: bytes vindos do host (attach.get), só em memória —
      // nada vai ao disco nem ao cache HTTP (sync §23.7)
      const viewer = syncEngine()?.liveViewer
      if (viewer?.ownsFile(file)) {
        const buf = viewer.cachedAttachment(file) ?? (await viewer.attachment(file))
        if (buf)
          return new Response(new Uint8Array(buf), {
            headers: { 'content-type': mimeForFile(file), 'cache-control': 'no-store' }
          })
        return new Response('not found', { status: 404 })
      }
      // ausente localmente: baixa do sync (anexo enviado por outro dispositivo)
      try {
        if (await syncEngine()?.ensureAttachment(file)) return serve()
      } catch {
        /* */
      }
      return new Response('not found', { status: 404 })
    }
  })

  // Visualizador de arquivos: só tokens emitidos pelo main (ver fileViewer.ts). Temporários de
  // arquivos remotos abertos no app: userData/tmp-viewer (limpa o que sobrou da última execução)
  setViewerTempDir(join(app.getPath('userData'), 'tmp-viewer'))
  protocol.handle(VIEWER_SCHEME, (req) =>
    serveViewerRequest(req.url, undefined, req.headers.get('range'))
  )
  setViewerDeviceSource(() => {
    const e = syncEngine()
    return e?.active && e.deviceId ? { id: e.deviceId, name: e.deviceName } : null
  })

  // Shell do usuário (descrição da tool `shell`) + ambiente do -ilc em segundo plano.
  initShell()
  // Processos em segundo plano: logs em userData/processes (antigos apagados) + evento por chat.
  setProcessLogDir(join(app.getPath('userData'), 'processes'))
  try {
    const old = gcProcessLogs()
    if (old.length) console.log(`[clearchat] logs de processos antigos apagados: ${old.length}`)
  } catch (e) {
    console.error('[clearchat] gc de logs de processos', e)
  }
  setProcessListener((chatId, processes) => emit({ type: 'processes-updated', chatId, processes }))
  // Saídas grandes de tools salvas em arquivo: userData/tool-outputs/<chat>/ — poda (idade,
  // orçamento total e pastas de chats que não existem mais).
  setToolOutputDir(join(app.getPath('userData'), 'tool-outputs'))
  try {
    const gone = gcToolOutputs({ liveChatIds: chatsRepo.list().map((c) => c.id) })
    if (gone.length) console.log(`[clearchat] saídas de tools antigas apagadas: ${gone.length}`)
  } catch (e) {
    console.error('[clearchat] gc de saídas de tools', e)
  }
  // Subagentes isolados em worktree (1.25.0): userData/worktrees/<id do subagente>/. Os de
  // subagentes que não existem mais (ou de chats apagados) saem (`git worktree remove --force` +
  // `prune`); os pendentes há mais de 7 dias só vão ao log. Em segundo plano (não trava a abertura).
  setWorktreeDir(join(app.getPath('userData'), 'worktrees'))
  try {
    const live = new Set(
      (getDb().prepare('SELECT id FROM sessions').all() as { id: string }[]).map((r) => r.id)
    )
    void gcWorktrees({ liveSessionIds: live, log: (line) => console.warn(`[clearchat] ${line}`) })
      .then((r) => {
        if (r.removed.length)
          console.log(`[clearchat] worktrees de subagentes apagados: ${r.removed.length}`)
      })
      .catch((e) => console.error('[clearchat] gc de worktrees', e))
  } catch (e) {
    console.error('[clearchat] gc de worktrees', e)
  }

  // Conectores (MCP): fonte das tools na request, ambiente do usuário, formulários pendentes
  initMcp(app.getVersion(), {
    encrypt: (plain) =>
      safeStorage.isEncryptionAvailable()
        ? safeStorage.encryptString(plain).toString('base64')
        : null,
    decrypt: (stored) => {
      try {
        return safeStorage.decryptString(Buffer.from(stored, 'base64'))
      } catch {
        return null
      }
    },
    openUrl: (url) => shell.openExternal(url)
  })
  // ChatGPT (assinatura): login deste computador (tokens cifrados) e o token na hora do envio
  configureChatgptAuth({
    crypto: {
      encrypt: (plain) =>
        safeStorage.isEncryptionAvailable()
          ? safeStorage.encryptString(plain).toString('base64')
          : null,
      decrypt: (stored) => {
        try {
          return safeStorage.decryptString(Buffer.from(stored, 'base64'))
        } catch {
          return null
        }
      }
    },
    openUrl: (url) => shell.openExternal(url)
  })
  setChatgptTokenSource(chatgptAccessToken)
  // cota da assinatura ChatGPT (cabeçalhos/limite dos turnos → chip) e o log de depuração
  setChatgptObserver({ quota: noteChatgptQuota, log: chatgptDebugLog })
  // juiz/resumidor/título: a lista de modelos do provedor antes da 1ª chamada (plano de raciocínio)
  setSideInfoWarmer((p, signal) => ensureModelList(p, SIDE_LIST_WAIT_MS, signal))
  initRunner()
  // agendamentos: os que sobraram de um fechamento abrupto viram cancelados (aviso no chat)
  initScheduler()
  // comandos do shell em segundo plano que rodavam quando o app fechou: aviso `app-closed` (1.24.0)
  try {
    recoverShellJobs()
  } catch (e) {
    console.error('[clearchat] comandos em segundo plano (início)', e)
  }
  // faxina (sessões do Claude Code que sobram no disco, subagentes parados há 30 dias) e a situação
  // dos provedores para o list_models — a varredura só roda alguns segundos depois do início
  try {
    startJanitor()
  } catch (e) {
    console.error('[clearchat] faxina', e)
  }
  registerIpc()
  mainWindow = createWindow()
  void initSync().catch((e) => console.error('[clearchat] sync', e))
  // Aviso de versão nova: consulta a última release no GitHub (poucos segundos após o start + a
  // cada 6 h). Só avisa — nada é baixado nem instalado. Testes isolados não consultam a rede.
  initUpdates(
    {
      currentVersion: app.getVersion(),
      onStatus: (status) => emit({ type: 'update-status', status })
    },
    { auto: !isolatedUserData }
  )

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  cleanViewerTemp()
  shutdownUpdates()
  shutdownSync()
  shutdownVoiceCall() // marcador de fim da chamada ativa antes de o runner parar de gravar
  shutdownRunner()
  // depois do runner (fim do histórico já reparado): cancela os agendamentos e grava os avisos
  shutdownScheduler()
  void shutdownMcp() // fecha as conexões (stdio: fecha stdin → SIGTERM → SIGKILL)
  shutdownSttWorker()
  shutdownTtsWorker()
  shutdownGpuVoice()
  killAllProcesses()
})
// garantia: nenhum process group do shell em segundo plano fica órfão
process.on('exit', () => {
  killAllProcesses(0)
  shutdownGpuVoice()
})
app.on('will-quit', () => closeDb())
