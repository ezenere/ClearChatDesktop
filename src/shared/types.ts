import type { MemoryConfig, MemoryExtractionResult } from './memory'
import type { SkillPartMeta, SkillsConfig } from './skills'
import type { VoiceCallConfig } from './voice'
import type { AutoTitleRecord } from './autoTitle'
import type { VoiceCallMark, VoiceMessageMeta } from './voiceCallMarks'
// Contrato compartilhado entre main, preload e renderer. Ver SPEC.md → "Tipos compartilhados".

export interface Provider {
  id: string
  name: string
  /** Adaptador (ver providerKinds.ts). Ausente = inferido pela baseUrl (`providerKind()`). */
  kind?: import('./providerKinds').ProviderKind
  baseUrl: string
  apiKey: string
  headers: Record<string, string>
  createdAt: number
}

export interface ModelInfo {
  id: string
  name?: string
  contextLength?: number
  /** Máximo de tokens de saída (Anthropic: `max_tokens` do /models). Ausente = desconhecido. */
  maxOutputTokens?: number
  promptPrice?: number
  completionPrice?: number
  supportsTools?: boolean
  /** Modalidades de entrada (OpenRouter `architecture.input_modalities`: text, image, file, audio, video). Ausente = desconhecido. */
  inputModalities?: string[]
  /**
   * Chaves de ChatParams que o modelo aceita (OpenRouter `supported_parameters`, mapeado em
   * @shared/modelParams). Ausente = desconhecido → todas (Anthropic usa uma tabela por modelo).
   */
  supportedParams?: string[]
  /**
   * Raciocínio informado pela API (OpenRouter: objeto `reasoning` do /models; Anthropic nativa:
   * `capabilities.effort`). Ausente = a API não informa (ver @shared/modelParams → effortSpec).
   */
  reasoning?: ModelReasoningInfo
  /**
   * OpenRouter: caminhos de API que servem o modelo (`endpoints` do /models — ex.:
   * `/api/v1/messages`). Ausente = desconhecido. Cache local, não sincroniza (@shared/toolSearch).
   */
  endpoints?: string[]
}

/** Níveis de esforço conhecidos (ordem crescente). */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export interface ModelReasoningInfo {
  /**
   * Níveis aceitos (ordem crescente). `null` = a API diz que todos os níveis do gateway valem
   * (OpenRouter `supported_efforts: null`); ausente = a API não lista níveis.
   */
  efforts?: ReasoningEffort[] | null
  /** Nível padrão do modelo (OpenRouter `default_effort`). */
  defaultEffort?: ReasoningEffort
  /** Raciocínio obrigatório (OpenRouter `mandatory`: não aceita `effort: "none"`). */
  mandatory?: boolean
  /** Anthropic nativa: `capabilities.effort.supported` (false = não aceita effort). */
  effortSupported?: boolean
  /**
   * Raciocínio ligado por padrão (OpenRouter `default_enabled`; false = só pensa se pedido). Usado
   * pelas chamadas laterais (@shared/sideReasoning) quando os níveis não são informados.
   */
  defaultEnabled?: boolean
}

/** Só campos definidos (≠ undefined/null) vão para a request. */
export interface ChatParams {
  temperature?: number
  top_p?: number
  top_k?: number
  max_tokens?: number
  frequency_penalty?: number
  presence_penalty?: number
  repetition_penalty?: number
  seed?: number
  /**
   * OpenRouter: vira `{ reasoning: { effort } }`; openai genérico: `reasoning_effort`; Anthropic
   * nativa: `output_config: { effort }`. Níveis válidos por modelo: @shared/modelParams → effortSpec.
   */
  reasoning_effort?: ReasoningEffort
  /** JSON livre, merge raso no body (último a ser aplicado). */
  extraBody?: string
}

export type ToolName =
  | 'list_dir'
  | 'read_file'
  | 'search_files'
  | 'find_files'
  | 'present_file'
  | 'write_file'
  | 'edit_file'
  | 'shell'
  | 'web_search'
  | 'browse_url'
  | 'list_models'
  | 'delegate_task'
  | 'get_chat_info'
  | 'list_chats'
  | 'send_to_chat'
  | 'read_history'
  | 'check_subagents'
  | 'wait_subagents'
  | 'cancel_subagent'
  | 'message_subagent'
  // mudanças de um subagente isolado num worktree (protocolo 1.25.0, só no computador): vem junto
  // com o `delegate_task` (como check_subagents) e NÃO é escolhível em `enabledTools`
  | 'subagent_changes'
  // comandos do `shell` em segundo plano (protocolo 1.24.0; antes process_logs/process_list/
  // process_stop — aliases em TOOL_ALIASES; `process_start` virou o `shell` com `background`)
  | 'shell_logs'
  | 'shell_list'
  | 'shell_stop'
  | 'ask_user'
  // data e hora do aparelho que roda o turno (protocolo 1.11.0; portátil, sem aprovação)
  | 'datetime'
  // previsão do tempo (protocolo 1.16.0, @shared/weather): Open-Meteo; portátil, sem aprovação
  | 'weather'
  // agendamentos (protocolo 1.15.0, @shared/schedule): só a sessão principal; criar pede aprovação
  | 'schedule'
  | 'schedule_list'
  | 'schedule_stop'
  // memória modular (SPEC → Memória): disponibilidade pela config de memória, não por enabledTools
  | 'memory_search'
  | 'memory_read'
  | 'memory_write'
  | 'memory_rewrite'
  | 'memory_delete'
  // skills (SPEC → Skills): disponibilidade pela config de skills, não por enabledTools
  | 'list_skills'
  | 'skill_load'
  | 'skill_read'
  // chamada de voz: só nos turnos da chamada (SPEC → Chamada de voz → end_call), nunca por enabledTools
  | 'end_call'
  // tools compactadas (protocolo 1.11.0, @shared/compactTools): automática da versão local, nunca
  // escolhível. Desde 1.12.0 `tool_search` (antes `search_tool` — alias de leitura em TOOL_ALIASES)
  | 'tool_search'

/**
 * Tools cujo padrão global é PERGUNTAR (modo `lists`; ver approvalPolicy.ts) — os itens Comandos e
 * Processos (`shell`; com `background`/`wait_for` vale o item Processos), Páginas e Busca web.
 * `shell_stop` NÃO está aqui: o agente só enxerga/para comandos do próprio chat (registro por chat
 * em tools/processes.ts), então nunca pede confirmação.
 */
export const CONFIRM_TOOLS: ToolName[] = ['shell', 'web_search', 'browse_url']
/**
 * Item de aprovação (um por tool; o `shell` tem dois): shell · shell com background/wait_for ·
 * browse_url · web_search · write_file · edit_file · send_to_chat · delegate_task.
 */
export type ApprovalItem =
  | 'commands'
  | 'processes'
  | 'pages'
  | 'search'
  | 'writeFile'
  | 'editFile'
  | 'sendToChat'
  | 'delegate'
  // memória: ids iguais aos nomes das tools (padrão global "Sempre permitir")
  | 'memory_write'
  | 'memory_rewrite'
  | 'memory_delete'
  // agendamentos (tool `schedule`, protocolo 1.15.0): padrão global "Perguntar"
  | 'schedule'
/**
 * always = sempre permitir · smart = Smart-Approve decide · lists = whitelist/blacklist
 * (commands/processes/pages; nos demais itens = "Perguntar").
 */
export type ApprovalMode = 'always' | 'smart' | 'lists'
/** Listas globais (settings `approvalLists`): padrões de comando/processo ou domínios/prefixos de URL. */
export interface ApprovalList {
  allow: string[]
  deny: string[]
}
export type ApprovalListItem = 'commands' | 'processes' | 'pages'
export interface ApprovalSettings {
  /** Modo global por item (settings `approvalModes`). */
  modes: Record<ApprovalItem, ApprovalMode>
  /** Listas globais (settings `approvalLists`) — nunca por chat. */
  lists: Record<ApprovalListItem, ApprovalList>
  /**
   * Padrões globais do Smart-Approve (setting `smartApproveDefaults`, sincronizado): descrição do
   * ambiente, "Aceitar edições dentro da raiz", coleta automática de contexto e prompts do resumidor.
   */
  smart: SmartApproveDefaults
}

/**
 * Renomes que a migração única do banco aplica (`src/main/migrateTools.ts` → @shared/toolRename):
 * só `bash` → `shell`. O renome `search_tool` → `tool_search` (1.12.0) NÃO entra aqui: o histórico
 * nunca é regravado (é só alias de leitura + troca na cópia enviada).
 */
export const STORED_TOOL_RENAMES: Record<string, ToolName> = { bash: 'shell' }

/**
 * Tools de processos → tools do shell (protocolo 1.24.0, §4.3.6 "Shell em segundo plano"): as
 * listas gravadas e as unidades `enabledTools.<t>` de `overrides` passam aos nomes novos
 * (`process_start` sai; ligada, liga o `shell`); o histórico NÃO é regravado — as chamadas antigas
 * são convertidas só na cópia enviada ao modelo (@shared/shellJobs → `legacyShellCall`).
 */
export const SHELL_JOB_TOOL_RENAMES: Record<string, ToolName> = {
  process_start: 'shell',
  process_logs: 'shell_logs',
  process_list: 'shell_list',
  process_stop: 'shell_stop'
}

/** Nomes antigos de tools → atuais (alias de leitura: configs/históricos antigos, modelos). */
export const TOOL_ALIASES: Record<string, ToolName> = {
  ...STORED_TOOL_RENAMES,
  ...SHELL_JOB_TOOL_RENAMES,
  search_tool: 'tool_search'
}

/** Lista de ToolName com aliases antigos mapeados (sem duplicatas, ordem preservada). */
export function normalizeToolList(list: unknown): ToolName[] | undefined {
  if (!Array.isArray(list)) return undefined
  const out: ToolName[] = []
  for (const t of list) {
    if (typeof t !== 'string') continue
    const n = (TOOL_ALIASES[t] ?? t) as ToolName
    if (!out.includes(n)) out.push(n)
  }
  return out
}

export interface ChatConfig {
  providerId: string
  model: string
  systemPrompt: string
  params: ChatParams
  enabledTools: ToolName[]
  /** Envia definições no campo `tools` da API (padrão true). */
  nativeTools: boolean
  /** Anexa toolsPromptText ao system prompt (padrão false). */
  toolsInPrompt: boolean
  /** null = texto padrão gerado (defaults.ts); editável. */
  toolsPromptText: string | null
  /**
   * "Enviar tools compactadas" (protocolo 1.11.0, @shared/compactTools): cada tool fora de
   * `toolsFull` vai só com o nome + a descrição curta do app (esquema vazio) e a `tool_search`
   * devolve a definição completa — ou, desde 1.12.0, onde há busca nativa do provedor, vai completa
   * e adiada (`defer_loading`, @shared/toolSearch). Ausente = true (padrão do app).
   */
  toolsCompact?: boolean
  /** Com a compactação, estas vão completas (as de `enabledTools`, memória e skills). Ausente = []. */
  toolsFull?: ToolName[]
  /**
   * Conectores MCP (SPEC → "Conectores (MCP)", @shared/mcp): a escolha por servidor — id do registro
   * `mcp_server` → ligado, tools desligadas, instruções do servidor. Cada servidor é uma unidade da
   * herança (`mcpServers.<id>`); ausente = desligado.
   */
  mcpServers?: Record<string, import('./mcp').McpServerChoice>
  /** Subagentes recebem as tools dos conectores ligados (padrão false). */
  mcpSubagents?: boolean
  /** Anexa bloco <environment> (cwd, SO, shell) ao system prompt (padrão true). */
  envInPrompt: boolean
  /** Adiciona breakpoints cache_control (padrão: true se baseUrl contém openrouter.ai). */
  cacheEnabled: boolean
  /** System prompt dos subagentes. */
  subagentSystemPrompt: string
  /** Diretório raiz (workspace) da sessão — absoluto. Compartilhado por todas as subsessões. */
  cwd: string
  /** Tools de arquivo rejeitam caminhos fora do diretório raiz (após realpath). Padrão true. */
  confineToRoot: boolean
  /** Roda o shell (tool `shell`, em primeiro ou segundo plano) via bubblewrap (raiz gravável, resto do FS somente leitura). Padrão false. */
  sandboxBash: boolean
  /**
   * Protocolo 1.20.0: junto de cada anexo vai o caminho de uma cópia para as tools (pasta temporária
   * do sistema — main/attachmentCopies.ts). Ausente = ligado; só `false` desliga.
   */
  attachmentPaths?: boolean
  /** Janela de contexto (tokens) — sobrescreve a informada pelo provider (/models). */
  contextWindow?: number | null
  /** Fração da janela a partir da qual o app sugere compactar (padrão 0.9). */
  compactThreshold: number
  /** Compacta automaticamente a sessão principal ao atingir o limite (subsessões: sempre). */
  autoCompact: boolean
  /**
   * Protocolo 1.21.0: fração da janela da compactação AUTOMÁTICA (principal com autoCompact e os
   * subagentes); ausente/null = `compactThreshold` (@shared/context → `autoCompactThreshold`).
   */
  autoCompactThreshold?: number | null
  /** Prompt de compactação; null = DEFAULT_COMPACT_PROMPT. */
  compactPrompt: string | null
  /** Limite de caracteres do resultado de cada tool enviado ao modelo (padrão 30000). */
  maxToolOutputChars: number
  /**
   * Ajuste por chat do modo de aprovação de cada item (ausente = padrão global, settings
   * `approvalModes`). Ver approvalPolicy.ts.
   */
  approvalModes?: Partial<Record<ApprovalItem, ApprovalMode>>
  /**
   * @deprecated (≤ 0.3.0) tools "permitir sempre neste chat". Só alias de leitura: convertido em
   * `approvalModes` (always) por migrateApprovalConfig e removido.
   */
  autoApprove?: ToolName[]
  /** Assinatura de app (headers HTTP-Referer/X-Title) — id de APP_SIGNATURES (padrão 'clearchat'; 'none' = nada). */
  appSignature: string
  /** Usada quando appSignature === 'custom'. */
  appSignatureCustom?: { referer: string; title: string }
  /** Memória modular (SPEC → Memória). Ausente = desligada. */
  memory?: MemoryConfig
  /** Skills (SPEC → Skills). Ausente = desligadas. */
  skills?: SkillsConfig
  /**
   * Chamada de voz (SPEC → Áudio → Chamada de voz). Ausente = segue os padrões (campos null herdam
   * `voiceCallDefaults` global / o próprio chat). Persona via `PRESET_FIELDS`.
   */
  voice?: VoiceCallConfig
  /**
   * Smart-Approve: o modelo "juiz" que decide as chamadas dos itens em modo `smart` (aprovar /
   * rejeitar / perguntar ao usuário). Ausente/sem modelo = esses itens perguntam. Ver smartApprove.ts.
   */
  smartApprove?: SmartApproveConfig
  /**
   * "Aceitar edições dentro da raiz do chat" (aba Tools → Aprovações; também nas personas):
   * write_file/edit_file com caminho resolvido dentro da raiz (e fora dos caminhos protegidos) rodam
   * sem perguntar nem chamar o juiz. Ausente/null = padrão global (Configurações → Aprovações,
   * desligado por padrão). Ver approvalSafety.ts.
   */
  acceptEditsInRoot?: boolean | null
  /**
   * Smart-Approve → "Contexto capturado da conversa": descrição mantida pelo resumidor (e editável
   * por você) — do chat (`main`) e de cada subagente (`sessions`). Estado do chat (não vai para as
   * personas); sincroniza com a config do chat. Ver contextCapture.ts.
   */
  capturedContext?: CapturedContextState
  /**
   * Persona (preset) de origem: o chat a HERDA AO VIVO (protocolo 1.10.0 — @shared/chatInherit):
   * cada unidade fora de `overrides` segue o valor efetivo dela (e, onde ela não define, os padrões
   * de "Novos chats"). Ausente = sem persona (valores próprios).
   */
  presetId?: string
  /**
   * Unidades próprias do chat (`model`, `params.<nome>`, `enabledTools.<tool>`,
   * `approvalModes.<item>`, `appSignature`, `smartApprove`/`memory`/`skills` e as demais chaves de
   * PresetConfig uma a uma); as outras herdam a persona. Ausente = chat anterior à 1.10.0 (ainda não
   * migrado) ou sem persona. `voice`, `cwd`, `presetId` e `capturedContext` ficam fora (sempre do
   * chat). Ver SYNC_PROTOCOL.md §4.3.6.
   */
  overrides?: Record<string, true>
  /**
   * Este registro é um AMBIENTE MCP (protocolo 1.30.0, §25; @shared/mcpEnvironment), não uma conversa:
   * um assistente externo usa a pasta dele, com as aprovações dele. Nenhum modelo roda aqui (fora o
   * juiz do Smart-Approve). Definido ao criar; fica só neste computador (`storage` = live).
   */
  mcpEnvironment?: McpEnvironment
}

export interface McpEnvironment {
  /** Para o juiz do Smart-Approve decidir (escrito pelo usuário, sem limite): o assistente NÃO lê. */
  purpose: string
  /** Uma linha sobre o ambiente: é o que o assistente vê ao listar (1.32.0). */
  description?: string
  /** Pausado: o assistente não o alcança. */
  paused?: boolean
}

/** Rótulos que o juiz do Smart-Approve deve responder na 1ª linha. */
export interface SmartApproveLabels {
  approve: string
  reject: string
  ask: string
}

export interface SmartApproveConfig {
  /**
   * Par provedor + modelo do juiz (qualquer provedor). O juiz decide os itens em modo `smart`
   * (approvalModes); sem modelo esses itens perguntam a você (fail-closed).
   */
  providerId: string | null
  model: string | null
  /** System prompt do juiz; null = DEFAULT_SMART_APPROVE_PROMPT. */
  prompt: string | null
  /** Template da mensagem `user` do juiz (placeholders {{tool}} etc.); null = o padrão. */
  template: string | null
  labels: SmartApproveLabels
  /** Quantas mensagens recentes da sessão entram em {{recent_context}} (padrão 6). */
  contextMessages: number
  /** Tempo máximo da chamada ao juiz, em segundos (padrão 30). Estourou → pergunta ao usuário. */
  timeoutS: number
  /**
   * "O juiz pode negar" (0.8.4; padrão false — também para quem já usava o juiz): desligado, o juiz
   * só escolhe entre aprovar e perguntar; um rótulo de rejeitar vira "perguntar" (o motivo aparece
   * no card como dica). Ligado, a rejeição é honrada (não roda; o agente recebe o motivo).
   */
  canDeny: boolean
  /**
   * "Consultar o Smart-Approve também para o que a whitelist já libera" (0.8.4; padrão false): nos
   * itens com listas (Comandos/Processos/Páginas), o juiz normalmente só decide o que as listas não
   * decidem — chamada 100% liberada pela whitelist roda sem juiz. Ligado, ela também vai ao juiz.
   */
  judgeWhitelisted: boolean
  /**
   * "Descrição do ambiente" deste chat/persona (texto livre: hosts, o que pode ser feito onde…),
   * injetada no juiz em {{environment}}. Ausente/null = a descrição global (Configurações →
   * Aprovações); '' = nenhuma neste chat.
   */
  environment?: string | null
  /**
   * "Coleta automática de contexto" (resumidor) deste chat/persona: CADA campo presente sobrescreve
   * o global e o ausente/null herda (protocolo 1.18.0 — antes o bloco inteiro substituía o global).
   * Ausente/null = tudo do global. Ver contextCapture.ts → effectiveCapture.
   */
  capture?: Partial<ContextCaptureConfig> | null
  /**
   * Prompts do resumidor (coleta de contexto) deste chat/persona: ausente/null = os globais
   * (Configurações → Aprovações → Padrões globais). Ver contextCapture.ts.
   */
  capturePrompts?: CapturePrompts | null
  /**
   * "Tokens de pensamento" do juiz (0.8.8): só valem em modelo de raciocínio obrigatório
   * (@shared/sideReasoning → modo `minimal`), somados ao `max_tokens` da chamada. Ausente/null = o
   * padrão (SIDE_THINKING.judge).
   */
  thinkingTokens?: number | null
  /**
   * `max_tokens` da resposta do juiz neste chat/persona (protocolo 1.18.0). Ausente/null = o global
   * (`SmartApproveDefaults.judgeMaxTokens`, senão SMART_APPROVE_DEFAULTS.maxTokens = 300).
   */
  maxTokens?: number | null
  /**
   * "Cache do prompt" do juiz (0.8.8): `cache_control` no fim do system e no {{cache_break}} do
   * template (@shared/sideCache). Ausente = ligado; só `false` é gravado.
   */
  cache?: boolean
  /**
   * @deprecated (≤ 0.4.0) liga/desliga. Só alias de leitura: migrateSmartApproveConfig converte
   * (ver approvalPolicy.ts) e remove. Hoje o juiz age nos itens em modo `smart` quando há modelo.
   */
  enabled?: boolean
  /**
   * @deprecated (≤ 0.4.0) tools "extras" avaliadas pelo juiz (write_file, edit_file, send_to_chat,
   * delegate_task). Viraram itens de aprovação: migrateSmartApproveConfig converte em modo `smart`.
   */
  tools?: ToolName[]
}

export type SmartApproveDecision = 'approve' | 'reject' | 'ask'

/** Categoria que o juiz dá ao perguntar/negar (rótulo fixo; ver SMART_CATEGORIES). */
export type SmartApproveCategory =
  | 'destructive'
  | 'secrets'
  | 'deploy'
  | 'system'
  | 'shared-history'
  | 'spending'
  | 'out-of-scope'
  | 'uncertain'

/** Coleta automática de contexto (resumidor do Smart-Approve). */
export interface ContextCaptureConfig {
  /** Ligada (só age com modelo escolhido e algum item em Smart-Approve). */
  enabled: boolean
  /** Modelo do resumo (qualquer provedor; independente do juiz). */
  providerId: string | null
  model: string | null
  /** max_tokens da chamada (null = padrão pequeno). */
  maxTokens: number | null
  /** Quantas mensagens do agente (só o texto dele) antes da sua entram como contexto (1–10). */
  lookback: number
  /**
   * "Tokens de pensamento" do resumidor (0.8.8): só em modelo de raciocínio obrigatório, somados ao
   * `max_tokens`. Ausente/null = o padrão (SIDE_THINKING.capture).
   */
  thinkingTokens?: number | null
  /** "Cache do prompt" do resumidor (0.8.8; system + descrição atual). Ausente = ligado. */
  cache?: boolean
}

/**
 * Prompts editáveis do resumidor (cada um null = o padrão de defaults.ts). O template precisa de
 * {{current}} e {{user}} — sem eles o app usa o template padrão (validateCapturePrompts).
 */
export interface CapturePrompts {
  /** System da chamada de resumo; null = DEFAULT_CONTEXT_CAPTURE_PROMPT. */
  prompt: string | null
  /** Mensagem user da chamada de resumo; null = DEFAULT_CONTEXT_CAPTURE_TEMPLATE. */
  template: string | null
  /** System da derivação da descrição de um subagente; null = DEFAULT_CONTEXT_DERIVE_PROMPT. */
  derivePrompt: string | null
}

/** Uma descrição capturada (do chat ou de um subagente). */
export interface CapturedEntry {
  text: string
  updatedAt: number
  /** Quem escreveu a versão atual. */
  by: 'model' | 'user' | 'derived'
  /** Versão anterior (desfazer a última mudança). */
  prev?: { text: string; updatedAt: number; by: CapturedEntry['by'] }
  /** Última mensagem já resumida (o resumidor nunca reenvia o que já processou). */
  cursor?: { id: string; seq: number; at: number }
  /** Última chamada ao resumidor. */
  lastRun?: {
    at: number
    providerId: string
    model: string
    decision?: 'keep' | 'append' | 'rewrite'
    error?: string
    usage?: Usage
    durationMs: number
    /** Linhas descartadas pela trava "só o que o usuário disse" (cópia do texto do agente). */
    dropped?: number
  }
  /** Soma das chamadas (custo fora do histórico). */
  calls?: number
  cost?: number
}

export interface CapturedContextState {
  main?: CapturedEntry
  /** Subagentes (sessionId → descrição derivada do pai + tarefa). */
  sessions?: Record<string, CapturedEntry>
}

/**
 * Padrões GLOBAIS do Smart-Approve/aprovações (setting `smartApproveDefaults`, Configurações →
 * Aprovações; sincroniza desde o protocolo 1.4.0 — ver SPEC → Sync).
 */
export interface SmartApproveDefaults {
  environment: string
  acceptEditsInRoot: boolean
  /**
   * `max_tokens` da resposta do juiz (global; protocolo 1.18.0). Ausente/null = 300
   * (SMART_APPROVE_DEFAULTS.maxTokens). O chat/persona sobrescreve em `SmartApproveConfig.maxTokens`.
   */
  judgeMaxTokens?: number | null
  capture: ContextCaptureConfig
  /** Prompts do resumidor (cada um null = o padrão). */
  capturePrompts: CapturePrompts
}

/** Uma avaliação do juiz (meta da mensagem tool e da ApprovalRequest). Nunca entra no histórico enviado. */
export interface SmartApproveRecord {
  decision: SmartApproveDecision
  reason: string
  /** Por que caiu em 'ask' sem o juiz pedir: erro HTTP/rede, tempo esgotado ou resposta ambígua. */
  fallback?: 'error' | 'timeout' | 'ambiguous'
  error?: string
  providerId: string
  model: string
  usage?: Usage
  durationMs: number
  /** Request exata enviada ao juiz (key mascarada) — para o (i). */
  request?: { url: string; headers: Record<string, string>; body: unknown; notes?: string[] }
  /** Texto bruto da resposta do juiz (cortado). */
  response?: string
  /** O usuário clicou "Executar mesmo assim" depois de uma rejeição. */
  overridden?: boolean
  /**
   * O juiz respondeu o rótulo de rejeitar, mas "O juiz pode negar" está desligado: a decisão virou
   * 'ask' (o card mostra "o Smart-Approve sugeriu perguntar" com o motivo).
   */
  wouldReject?: boolean
  /** Itens (sub-comandos/URL) que o juiz avaliou — os demais já estavam liberados pela whitelist. */
  judged?: string[]
  /** Categoria dada pelo juiz ao perguntar/negar (linha `CATEGORY:`; ausente em templates antigos). */
  category?: SmartApproveCategory
}

/**
 * Persona: preset reutilizável de configuração de chat. `config` é um snapshot parcial de
 * ChatConfig (ver PRESET_FIELDS em presets.ts); campos ausentes seguem os padrões do app.
 */
export interface Preset {
  id: string
  name: string
  description: string
  /** Emoji ou nome de ícone lucide (ver PRESET_ICONS no renderer). */
  icon: string
  config: Partial<ChatConfig>
  createdAt: number
  updatedAt: number
}

export interface Chat {
  id: string
  title: string
  config: ChatConfig
  mainSessionId: string
  createdAt: number
  updatedAt: number
  /**
   * Chat só ao vivo de OUTRO dispositivo aberto como visualizador (sync §23.5): vem da memória do
   * main (nada no banco); o host é `hostName`.
   */
  liveViewer?: { hostDeviceId: string; hostName: string }
}

export type SessionStatus =
  | 'idle'
  | 'running'
  | 'awaiting_approval'
  | 'done'
  | 'error'
  | 'interrupted'
  /** Subagente que encerrou o turno com subagentes em segundo plano pendentes: dorme até os callbacks. */
  | 'waiting'
  /** Sessão principal esperando o usuário responder um questionário (tool ask_user). */
  | 'awaiting_input'
  /** Chamada ao modelo falhou por erro de REDE: card "Tentar de novo / Cancelar" aberto (isBusy). */
  | 'awaiting_retry'

export interface Session {
  id: string
  chatId: string
  parentSessionId: string | null
  parentToolCallId: string | null
  depth: 0 | 1 | 2
  model: string
  /**
   * Provedor da subsessão (fixado ao criar). `null`/ausente na principal — ela segue
   * `chat.config.providerId` — e em subsessões antigas (→ o do chat). Ver `sessionProviderId`.
   */
  providerId?: string | null
  title: string
  task: string | null
  status: SessionStatus
  createdAt: number
  /**
   * Ramo ativo da árvore de mensagens: { [parentId | "root"]: childId | null }. Chave ausente ou
   * filho inexistente → o filho mais novo; `null` → o caminho termina ali (transitório). Vazio =
   * chat linear. Ver `src/shared/branches.ts`.
   */
  branchSel?: Record<string, string | null>
}

// Formato OpenAI exato — é o que é persistido e reenviado byte-a-byte (essencial para token caching)
// Anexos (ver SPEC.md → "Anexos"): persistidos com `_attachment` (campo privado, nunca enviado) e,
// nos binários, uma referência `clearchat-attachment://<sha256>.<ext>` no lugar do base64 — o
// buildRequest expande para data URL/base64 na cópia enviada (mesmos bytes sempre → cacheável).
export type CacheControl = { type: 'ephemeral' }

/** Tipo de anexo: define como ele é codificado na request. */
export type AttachmentKind = 'image' | 'pdf' | 'audio' | 'text'

/** Metadados de um anexo (persistidos no part como `_attachment`; nunca vão para a API). */
export interface AttachmentMeta {
  name: string
  mime: string
  /** Bytes do arquivo original. */
  size: number
  kind: AttachmentKind
  /** Arquivo no store de anexos: `<sha256>.<ext>` (content-addressed). */
  file: string
  /** text: o conteúdo foi cortado no limite de caracteres. */
  truncated?: boolean
}

export type ContentPart =
  | {
      type: 'text'
      text: string
      cache_control?: CacheControl
      _attachment?: AttachmentMeta
      /** Invocação manual de skill (bloco <skill>): privado, removido na request (ver SPEC → Skills). */
      _skill?: SkillPartMeta
    }
  | {
      type: 'image_url'
      image_url: { url: string; detail?: 'auto' | 'low' | 'high' }
      cache_control?: CacheControl
      _attachment?: AttachmentMeta
    }
  | {
      type: 'file'
      file: { filename: string; file_data: string }
      cache_control?: CacheControl
      _attachment?: AttachmentMeta
    }
  | {
      type: 'input_audio'
      input_audio: { data: string; format: string }
      cache_control?: CacheControl
      _attachment?: AttachmentMeta
    }

/** Anexo já salvo no store (resultado de attachments.pick/add) — o que agent.send recebe. */
export interface AttachmentInfo extends AttachmentMeta {
  sha256: string
}

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type ApiMessage =
  | { role: 'system'; content: string | ContentPart[] }
  | { role: 'user'; content: string | ContentPart[] }
  | {
      role: 'assistant'
      content: string | null
      tool_calls?: ToolCall[]
      reasoning?: string
      /** desde 1.12.0 — blocos nativos do provedor (busca nativa de tools); SYNC §4.3.8. */
      native?: NativeTurn
    }
  /**
   * content em parts só no read_file de imagem/PDF: `[{type:'text', text:'[imagem: …]'}, <part por
   * referência>]` (ver SPEC.md → "Tools" / read_file). Os demais resultados continuam string.
   */
  | { role: 'tool'; tool_call_id: string; content: string | ContentPart[] }

/**
 * Blocos nativos de uma resposta (protocolo 1.12.0, SYNC_PROTOCOL.md §4.3.8): o `content` da
 * resposta do provedor, na ordem e sem alteração, SEM os blocos `thinking`/`redacted_thinking`.
 * Gravado só quando a resposta (num modo de busca nativa) trouxe blocos de ferramenta do servidor;
 * reenviado só ao mesmo provedor/API/modelo e se ainda bate com `content`/`tool_calls`
 * (@shared/toolSearch). Blocos de tipo desconhecido ficam como vieram (opacos).
 */
export interface NativeTurn {
  v: 1
  /** Formato dos blocos (só a Messages API por ora — Anthropic nativa e OpenRouter /messages). */
  api: 'anthropic-messages'
  /** Provedor (registro `provider` sincronizado) que gerou a resposta. */
  providerId: string
  /** Tipo do provedor na hora (informativo). */
  kind: 'anthropic' | 'openrouter'
  /** Modelo exatamente como enviado. */
  model: string
  content: Record<string, unknown>[]
}

/**
 * Modo de envio das tools de uma request (protocolo 1.12.0, @shared/toolSearch): busca nativa da
 * Anthropic, busca nativa do OpenRouter (Messages API), versão local do app (1.11.0) ou sem
 * compactação. Derivado a cada request — nunca gravado na config.
 */
export type ToolSearchMode = 'native-anthropic' | 'native-openrouter' | 'local' | 'off'

export interface Usage {
  promptTokens: number
  completionTokens: number
  cachedTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  cost?: number
}

/**
 * Falha do provedor classificada (protocolo 1.23.0, §4.3.8): `credit` = a conta do provedor está sem
 * crédito/saldo (HTTP 402, "credit balance is too low", `insufficient_quota`…); `limit` = o limite
 * de uso de uma assinatura acabou (motores de assinatura, assinatura ChatGPT). Rate limit comum
 * (429 por minuto) não é nenhum dos dois. Classificação: @shared/providerFailure.
 */
export interface ProviderFailure {
  kind: 'credit' | 'limit'
  /** ms desde a época: quando o limite volta (se o provedor informa). */
  resetsAt?: number
  /** Rótulo curto da janela do limite ('5 h', 'semana'…), se conhecido. */
  window?: string
}

export interface MessageMeta {
  /** Criado pelo app (não pelo usuário nem pelo modelo) — UI mostra (i) com o texto exato. */
  synthetic?: boolean
  /**
   * Na mensagem de TAREFA de um subagente (a 1ª da subsessão — protocolo 1.18.0): como o
   * `delegate_task` o criou. `reasoningEffort` = o esforço de raciocínio SÓ desse subagente (no
   * lugar do `params.reasoning_effort` do chat; ajustado ao modelo como qualquer parâmetro).
   */
  delegate?: { reasoningEffort?: ReasoningEffort | null }
  /** 'error' = erro HTTP/modelo persistido só para exibição (synthetic; NUNCA enviado à API). */
  /** 'compaction' = fronteira de compactação (role user com o resumo; buildRequest envia daqui em diante). */
  /** 'inter-chat' = mensagem entregue por outro chat (send_to_chat), role user com cabeçalho. */
  kind?:
    | 'queued'
    | 'forced'
    /**
     * Protocolo 1.21.0 (§4.3.8): marcador da parada manual antes de qualquer texto — role assistant,
     * `content` = o aviso (@shared/interrupted → INTERRUPT_NOTICE), `interrupted`. Nunca vai à API;
     * a tela mostra só a marca e o raciocínio.
     */
    | 'interrupt-notice'
    | 'tool-cancelled'
    | 'error'
    | 'compaction'
    | 'inter-chat'
    | 'subagent-callback'
    | 'parent-message'
    /** Mensagem direta de um subagente irmão (message_subagent), no irmão que recebe. */
    | 'sibling-message'
    /** Broadcast de um subagente irmão (message_subagent broadcast=true), em cada irmão que recebe. */
    | 'sibling-broadcast'
    /** Card da extração de memórias (synthetic, só exibição — NUNCA enviado à API, como 'error'). */
    | 'memory-extraction'
    /** Marcador de início/fim da chamada de voz (synthetic, só exibição — `meta.voiceCall`). */
    | 'voice-call'
    /**
     * Agendamento (protocolo 1.15.0, @shared/schedule): disparo (lembrete e/ou saída da tool, acorda
     * o agente) ou aviso de cancelamento (não acorda) — role user, synthetic, `meta.schedule`.
     */
    | 'schedule'
    /**
     * Comando do `shell` em segundo plano terminou (protocolo 1.24.0, §4.3.8; @shared/shellJobs):
     * role user, synthetic, `meta.shellJob` — vai ao modelo e acorda a sessão que o iniciou.
     */
    | 'shell-done'
  /** Resposta do assistente cortada pelo usuário. */
  interrupted?: boolean
  /**
   * Resposta do assistente (desde 1.12.0, só exibição): o modo de envio das tools em que ela foi
   * gerada e, numa queda para a versão local, de qual modo nativo veio (§4.3.8).
   */
  toolSearch?: {
    mode: 'native-anthropic' | 'native-openrouter' | 'local'
    fallbackFrom?: 'native-anthropic' | 'native-openrouter'
    reason?: string
  }
  usage?: Usage
  model?: string
  /**
   * Nome legível de `model` (protocolo 1.21.0): o `name` da lista de modelos do provedor ou do motor,
   * como o host a conhecia ao gravar (≤ MODEL_NAME_MAX_CHARS). Só exibição; nunca vai ao modelo.
   */
  modelName?: string
  /**
   * Nome do provedor que atendeu a chamada (protocolo 1.21.0): o `name` do provedor no momento
   * (≤ MODEL_NAME_MAX_CHARS). Só exibição — com `model`/`modelName`, o separador "Agora: …" onde o
   * modelo ou o provedor mudou na sessão (@shared/models → `modelSwitchIds`).
   */
  providerName?: string
  durationMs?: number
  /**
   * Resposta do assistente: tempo de raciocínio (ms) — do 1º delta de raciocínio ao 1º delta de
   * conteúdo/tool call (ou ao fim do stream). Ausente = sem raciocínio ou mensagem antiga.
   */
  reasoningMs?: number
  error?: string
  /**
   * Protocolo 1.23.0 (§4.3.8 "Falha do provedor"): na mensagem de erro do turno (`kind: 'error'`),
   * a falha classificada — sem crédito na conta do provedor ou limite de uso da assinatura —, junto
   * com `model`/`modelName`/`providerName` da chamada que falhou. A request seguinte leva o aviso
   * derivado (@shared/modelNotices); a tela mostra a frase curta no lugar do texto cru.
   */
  failure?: ProviderFailure
  /** Em mensagens tool de delegate_task. */
  subSessionId?: string
  toolStatus?: 'ok' | 'error' | 'denied' | 'cancelled'
  /** shell: diretório do shell ao final do comando (persistido entre chamadas da sessão). */
  shellCwd?: string
  // ---- compactação (kind 'compaction') ----
  /** Faixa de seq resumida (inclusive). */
  summaryOf?: { fromSeq: number; toSeq: number }
  /** Mensagens resumidas. */
  compactedCount?: number
  /** Tokens de contexto usados antes da compactação. */
  usageBefore?: number
  /** Estimativa do contexto logo após a compactação (system + resumo) — até a próxima usage real. */
  contextEstimate?: number
  /** Usage da chamada de resumo (não faz parte do histórico enviado). */
  compactUsage?: Usage
  // ---- mensagens entre chats (kind 'inter-chat', no chat de destino) ----
  /** Chat que enviou a mensagem. */
  fromChatId?: string
  /**
   * Sessão (principal ou subagente) do chat de origem que chamou send_to_chat; em 'parent-message',
   * a sessão pai; em 'sibling-message' / 'sibling-broadcast', o irmão que enviou.
   */
  fromSessionId?: string
  /** Título do chat de origem no momento do envio (exibição se ele for apagado/renomeado). */
  fromChatTitle?: string
  /** Saltos da cadeia de mensagens entre chats (1 = enviada a partir de um turno humano). */
  interChatHops?: number
  /** send_to_chat (mensagem tool no remetente): chat de destino resolvido. */
  targetChatId?: string
  // ---- subagentes ----
  /** delegate_task com background=true (mensagem tool no pai). */
  background?: boolean
  /** kind 'subagent-callback': resultado de uma retomada (atualização após nova mensagem). */
  callbackUpdate?: boolean
  /** kind 'sibling-broadcast': id comum às cópias do mesmo broadcast (uma por irmão). */
  broadcastId?: string
  // ---- Smart-Approve (mensagem tool) ----
  /** Avaliação do juiz para esta chamada (custo aparece no rodapé da resposta). */
  smartApprove?: SmartApproveRecord
  /** Executada por liberação explícita do usuário ("Executar mesmo assim") após uma rejeição. */
  smartOverride?: boolean
  /** Gate de aprovação (modo lists/always): o que liberou ou bloqueou a chamada. */
  approval?: ApprovalRecord
  // ---- questionário (mensagem tool de ask_user) ----
  /** Perguntas (com imagens já resolvidas no store) + respostas estruturadas, para o card. */
  askUser?: AskUserRecord
  // ---- memória (SPEC → Memória) ----
  /** kind 'memory-extraction': resultado da extração (mudanças, custo, request exata). */
  memoryExtraction?: MemoryExtractionResult & {
    model?: string
    providerId?: string
    usage?: Usage
    request?: unknown
    trigger: 'manual' | 'compaction'
  }
  /** Mensagem tool de memory_write/memory_rewrite/memory_delete: o que mudou. */
  memoryChanges?: MemoryExtractionResult['changes']
  // ---- visualizador de arquivos (mensagem tool de present_file) ----
  /** Arquivos apresentados ao usuário (cards no chat + painel de arquivo). Ver SPEC → present_file. */
  presentFiles?: PresentFilesRecord
  // ---- título automático (1ª mensagem digitada da principal) ----
  /** Título do chat gerado por modelo a partir desta mensagem (custo/modelo — fora do histórico). */
  autoTitle?: AutoTitleRecord
  // ---- chamada de voz (SPEC → Chamada de voz → Histórico e custos) ----
  /** Mensagem de voz: fala da chamada (usuário/assistente) ou texto ditado. Só exibição/custos. */
  voice?: VoiceMessageMeta
  /** kind 'voice-call': marcador de início/fim da chamada (duração, quem encerrou, custos). */
  voiceCall?: VoiceCallMark
  /** kind 'schedule': disparo ou aviso de cancelamento de agendamentos (@shared/schedule). */
  schedule?: import('./schedule').ScheduleMessageMeta
  /** kind 'shell-done' (protocolo 1.24.0): o comando em segundo plano que terminou. */
  shellJob?: import('./shellJobs').ShellJobMeta
  /**
   * Mensagem do usuário (desde 1.13.0, SYNC §4.3.8): o arquivo selecionado ao enviar (aberto na
   * pré-visualização ou "Mencionar no chat"). `path` relativo à raiz do chat no host (dentro dela)
   * ou absoluto, ≤ 1024. O `content` fica só com o texto do usuário; o texto fixo de
   * `@shared/openFile` → `openFileText` é acrescentado na CÓPIA enviada ao modelo.
   */
  openFile?: { path: string }
}

/** Tipo de visualização de um arquivo no painel (SPEC → "Visualizador de arquivos"). */
export type ViewerKind =
  'markdown' | 'html' | 'image' | 'pdf' | 'video' | 'code' | 'text' | 'binary'

/** Um arquivo de uma chamada de present_file (na ordem pedida pelo modelo). */
export interface PresentedFile {
  /** Caminho absoluto NO DISPOSITIVO que rodou a tool (resolvido contra a raiz do chat). */
  path: string
  /** Nome real do arquivo (basename). */
  name: string
  title?: string
  description?: string
  size?: number
  kind?: ViewerKind
  /** Erro curto (pt-BR) — o arquivo não foi apresentado ("não encontrado", "é um diretório"…). */
  error?: string
}

/** meta.presentFiles: onde os arquivos estão + a lista (cards renderizam só com isto). */
export interface PresentFilesRecord {
  /** Dispositivo do sync que rodou a tool (ausente = sync desligado → o dispositivo local). */
  deviceId?: string
  deviceName?: string
  files: PresentedFile[]
}

export interface StoredMessage {
  id: string
  sessionId: string
  seq: number
  /**
   * Mensagem anterior no mesmo ramo (árvore de mensagens); `null` = raiz da sessão; ausente =
   * linha/registro legado → a anterior por seq (`resolveParent` em `src/shared/branches.ts`).
   */
  parentId?: string | null
  message: ApiMessage
  meta: MessageMeta
  createdAt: number
}

export interface QueuedMessage {
  id: string
  sessionId: string
  text: string
  createdAt: number
  /** Anexos da mensagem enfileirada (já salvos no store). */
  attachments?: AttachmentInfo[]
  /** Skills carregadas manualmente (parts `<skill>` já lidos no envio, com `_skill`). */
  skillParts?: ContentPart[]
  /** Meta extra aplicada ao persistir (ex.: kind 'inter-chat' + origem). */
  meta?: MessageMeta
}

/** Um sub-comando (ou a URL) avaliado contra as listas, como o card mostra. */
export interface ApprovalCheckItem {
  /** Sub-comando normalizado (tokens) ou URL normalizada. */
  text: string
  /** allow = liberado pela whitelist; ask = precisa da sua decisão. */
  verdict: 'allow' | 'ask'
  /** Entrada da whitelist que casou (verdict allow). */
  entry?: string
  /** Por que nunca é liberado automaticamente (eval, redirecionamento para arquivo…). */
  reason?: string
  /** Contexto (ex.: "dentro de $(…)", "via bash -c", "prefixo env"). */
  note?: string
  /** Pré-preenchimento do "+ whitelist/blacklist" (prefixo `programa sub *` ou o domínio). */
  suggestion: string
  /** Nível na árvore da decomposição (internos de ssh/sudo/docker exec… = 1, 2…). */
  depth?: number
  /** Onde/como o sub-comando roda: "no servidor deploy@host (via ssh)", "via sudo"… */
  group?: string
  /**
   * O sub-comando executa um script (`python3 x.py`, `./run.sh`, `node -e '…'`): o começo do
   * arquivo (lido no main, ≤ 64 KiB) ou o código inline — card e juiz mostram. Ver scriptPreview.ts.
   */
  script?: ApprovalScript
  /** Só leitura: liberado sempre (approvalSafety.ts) — "leitura (sempre liberada)". */
  readOnly?: boolean
  /** Toca um caminho protegido (sempre pergunta): "~/.ssh/config (chaves e config do SSH)". */
  protectedPath?: string
}

/** Prévia de script de um item do card (ver src/shared/scriptPreview.ts). */
export interface ApprovalScript {
  interpreter: string
  /** Caminho como escrito no comando (arquivo). */
  path?: string
  /** Caminho resolvido pelo main (cwd do shell da chamada). */
  resolved?: string
  /**
   * pending = arquivo ainda não lido (o main preenche); ok = lido; inline = código no comando;
   * missing = não existe; binary; notfile = diretório/especial; remote = dentro de ssh/container
   * (não dá para ler daqui); error = falha de leitura.
   */
  status: 'pending' | 'ok' | 'inline' | 'missing' | 'binary' | 'notfile' | 'remote' | 'error'
  /** Começo do conteúdo (até 15 linhas / 1.200 chars). */
  content?: string
  /** Linhas do arquivo (com `partial`, das primeiras 64 KiB lidas). */
  lines?: number
  /** Arquivo maior que o limite de leitura (64 KiB). */
  partial?: boolean
  /** `content` é só o começo (há mais linhas/chars). */
  truncated?: boolean
  /** Ambiente MCP: `content` vai inteiro ao juiz e `sha` (do arquivo) é reconferido antes de rodar. */
  full?: boolean
  sha?: string
  /** O próprio comando grava o arquivo antes de executá-lo: `content` é o que ele grava. */
  created?: boolean
  /**
   * Ambiente MCP: outras versões que podem rodar no lugar desta (hash) — o mesmo nome noutra pasta por
   * onde o comando passa, ou o que já existe onde o comando grava.
   */
  others?: string[]
  /** Ambiente MCP: é um programa compilado (não há texto a mostrar) — tamanho e quando foi gerado. */
  exe?: { bytes: number; at: number }
}

export interface ApprovalCheck {
  item: ApprovalItem
  /** Ambiente MCP: gravados pelo assistente e ainda não vistos (o comando pode executá-los). */
  files?: string[]
  items: ApprovalCheckItem[]
}

/** meta.approval da mensagem tool (modo lists/smart; `always` só com o modo). */
export interface ApprovalRecord {
  /** `mcp` = tool de conector (o modo vem do cadastro do servidor — @shared/mcp). */
  item: ApprovalItem | 'mcp'
  mode: ApprovalMode
  /** Sub-comandos/URL liberados pela whitelist. */
  allowed?: { text: string; entry: string }[]
  /** Bloqueado pela blacklist (nada rodou). */
  blocked?: { text: string; entry: string }
  /** Sub-comandos que o Smart-Approve liberou (modo smart: só os que a whitelist não liberou). */
  judgeAllowed?: string[]
  /** Sub-comandos que você aprovou no card (ou o resumo da chamada, na pergunta simples). */
  userAllowed?: string[]
  /** Sub-comando que você negou. */
  denied?: string
  /** Sub-comandos liberados por serem só de leitura (sempre liberados). */
  readOnly?: string[]
  /** Liberado por "Aceitar edições dentro da raiz do chat" (write_file/edit_file). */
  acceptEdits?: boolean
  /** Perguntou por tocar um caminho protegido. */
  protectedPath?: string
}

export interface ApprovalRequest {
  id: string
  chatId: string
  sessionId: string
  toolCallId: string
  toolName: ToolName
  args: unknown
  createdAt: number
  /** O Smart-Approve avaliou e pediu sua decisão (ou falhou) — o card mostra o motivo. */
  smartApprove?: SmartApproveRecord
  /** Modo lists: sub-comandos (ou a URL) com o veredito de cada um — card com 4 botões por item. */
  check?: ApprovalCheck
  /** Modo smart sem modelo do Smart-Approve → perguntou (o card avisa). */
  smartMissing?: boolean
  /** Pergunta porque toca um caminho protegido (o card mostra "caminho protegido"). */
  protectedPath?: string
  /** Ambiente MCP: pergunta porque o caminho (resolvido) fica fora da pasta. */
  outsidePath?: string
}

// ---- Questionário (tool ask_user) — ver SPEC.md → "Questionário (ask_user)" ----

/** Ícone de uma opção já resolvido: nome lucide, texto/emoji ou imagem do store. */
export type AskUserIcon =
  { kind: 'lucide'; name: string } | { kind: 'text'; text: string } | { kind: 'image'; url: string }

/** Ajuda de uma opção: texto (monospace) ou imagem do store. */
export type AskUserHelp = { kind: 'text'; text: string } | { kind: 'image'; url: string }

/** Opção como a UI mostra (campos ausentes não aparecem). `url` = `clearchat-attachment://…`. */
export interface AskUserOption {
  title: string
  description?: string
  icon?: AskUserIcon
  /** Imagem grande mostrada ao passar o mouse sobre a opção. */
  image?: string
  help?: AskUserHelp
}

export interface AskUserQuestion {
  title: string
  description?: string
  multiple: boolean
  options: AskUserOption[]
}

/** Resposta a uma pergunta: índices das opções marcadas (0-based) + texto de "Outro". */
export interface QuestionAnswer {
  selected: number[]
  other?: string
}

/** Questionário pendente (memória do main; some ao responder/cancelar). */
export interface QuestionRequest {
  id: string
  chatId: string
  sessionId: string
  toolCallId: string
  questions: AskUserQuestion[]
  /** Imagens/ícones que não puderam ser carregados (também vão no resultado ao modelo). */
  notes?: string[]
  createdAt: number
}

/**
 * Chamada ao modelo que falhou por erro de rede (memória do main; some ao decidir). Ver SPEC.md →
 * "Falha de conexão (nova tentativa)".
 */
export interface RetryRequest {
  id: string
  chatId: string
  sessionId: string
  /** Erro curto (mensagem + causa). */
  error: string
  /** Modelo/provedor da chamada (para o card). */
  model: string
  providerName?: string
  createdAt: number
}

/** meta.askUser da mensagem tool: o que foi mostrado e o que o usuário respondeu. */
export interface AskUserRecord {
  questions: AskUserQuestion[]
  outcome: 'answered' | 'cancelled' | 'app-closed'
  answers?: QuestionAnswer[]
  notes?: string[]
}

export interface StreamDraft {
  content: string
  reasoning: string
  toolCalls: { id: string; name: string; arguments: string }[]
  /**
   * Relógio do raciocínio (epoch ms do processo que roda o stream): 1º delta de raciocínio e 1º
   * delta de conteúdo/tool call depois dele. Só local — o sync (draft.delta) não leva; o renderer
   * cai para a hora em que viu o raciocínio pela primeira vez.
   */
  reasoningStartedAt?: number
  reasoningEndedAt?: number
  /**
   * Estado do bloco de raciocínio vindo do stream ao vivo (docs/SYNC_PROTOCOL.md §11, desde 1.28.0):
   * `'open'` = pensando, `'closed'` = o bloco fechou (ou a resposta começou). É o que faz o
   * "Pensando…" aparecer no controle remoto quando o raciocínio não tem texto — o relógio é o de
   * quem recebe (a hora em que viu o estado). O host deriva das marcas acima (sync/stream.ts).
   */
  thinking?: 'open' | 'closed'
}

export interface DirEntry {
  name: string
  path: string
  isDir: boolean
  size: number
  mtime: number
}

/** Comando do `shell` em segundo plano (background, wait_for ou passou do timeout_ms; escopo: chat). */
export interface ProcessInfo {
  /** Id curto no chat ("p1", "p2"…). */
  id: string
  chatId: string
  /** Sessão que iniciou (principal ou subagente). */
  sessionId: string
  name: string
  command: string
  cwd: string
  pid: number | null
  status: 'running' | 'exited'
  exitCode: number | null
  signal: string | null
  startedAt: number
  endedAt: number | null
  /** Total de linhas já produzidas (numeração global do log). */
  lines: number
  lastLine: string
  /** Arquivo com o log completo. */
  logFile: string
}

/** Uma janela de cota da assinatura de um motor (ex.: "5 h", "semana"). */
export interface EngineQuotaWindow {
  id: string
  label: string
  /** 0–100 */
  usedPercent: number
  /** epoch ms */
  resetsAt?: number
}

/**
 * Cota da assinatura de um motor (Claude Code / Antigravity) ou da assinatura ChatGPT deste
 * computador — só local, nunca sincroniza. Motores: do CLI sem gastar cota (get_usage / `agy -p
 * /usage`) e dos avisos dos turnos; ChatGPT: só dos turnos (cabeçalhos de rate limit, limite
 * atingido), por provedor (cada um é um login).
 */
export interface EngineQuota {
  kind: 'claude-code' | 'antigravity' | 'chatgpt'
  /** ChatGPT: o provedor (login) desta cota. */
  providerId?: string
  windows: EngineQuotaWindow[]
  /** epoch ms da leitura */
  at: number
}

export type AgentEvent =
  | { type: 'session-created'; session: Session }
  /** Cota de um motor de assinatura mudou (leitura nova ou aviso de um turno). */
  | { type: 'engine-quota'; quota: EngineQuota }
  | { type: 'session-updated'; session: Session }
  /** Subsessão apagada (ex.: regenerate/apagar a mensagem do delegate_task). Inclui descendentes. */
  | { type: 'session-deleted'; sessionId: string; chatId: string }
  | { type: 'message-added'; message: StoredMessage }
  | { type: 'message-updated'; message: StoredMessage }
  | { type: 'message-deleted'; sessionId: string; messageId: string }
  /**
   * Throttled ~30–60ms; null = fim do stream. `persisted` (com `draft: null`, só no controle
   * remoto): o rascunho sai porque a mensagem gravada dele JÁ está na tela — a tela o tira na hora,
   * sem segurá-lo à espera da mensagem (ver DRAFT_HOLD_MS no store do renderer).
   */
  | { type: 'draft'; sessionId: string; draft: StreamDraft | null; persisted?: boolean }
  /** Output parcial (shell) opcional. */
  | {
      type: 'tool-running'
      sessionId: string
      toolCallId: string
      running: boolean
      output?: string
      /** Smart-Approve avaliando a chamada (antes de executar ou pedir aprovação). */
      judging?: boolean
      /**
       * Com `running: false`: a tool rodou ANTES do fim da resposta (@shared/earlyTools) e o
       * resultado entra no histórico quando o modelo terminar — o card mostra "pronta". Só local
       * (o stream ao vivo não leva).
       */
      early?: boolean
    }
  | { type: 'queue-updated'; sessionId: string; queue: QueuedMessage[] }
  | { type: 'approval-requested'; request: ApprovalRequest }
  | { type: 'approval-resolved'; id: string }
  /** Questionário (ask_user) aguardando o usuário / respondido ou cancelado. */
  | { type: 'question-requested'; request: QuestionRequest }
  | { type: 'question-resolved'; id: string }
  /** Falha de conexão com o provedor aguardando "Tentar de novo" / "Cancelar". */
  | { type: 'retry-requested'; request: RetryRequest }
  | { type: 'retry-resolved'; id: string }
  | { type: 'chat-updated'; chat: Chat }
  /** Compactação: agendada (próximo passo), rodando (com o texto parcial do resumo) ou null (fim). */
  | {
      type: 'compaction'
      sessionId: string
      state: 'scheduled' | 'running' | null
      text?: string
    }
  | { type: 'error'; sessionId: string; error: string }
  /** Comandos do `shell` em segundo plano do chat mudaram (início, saída, parada). */
  | { type: 'processes-updated'; chatId: string; processes: ProcessInfo[] }
  /** Agendamentos do chat mudaram (criado, disparou, parado, cancelado) — ativos + encerrados recentes. */
  | {
      type: 'schedules-updated'
      chatId: string
      schedules: import('./schedule').ScheduleInfo[]
    }
  /** Modos globais / listas de aprovação mudaram (Configurações → Aprovações ou "+ lista" no card). */
  | { type: 'approval-settings-updated'; settings: ApprovalSettings }
  /** Coleção/memória criada, alterada ou apagada (UI, tools do modelo ou extração). */
  | { type: 'memory-changed'; collectionId: string | null; memoryId: string | null }
  /** Locais de skills mudaram ou "Reescanear" (Configurações → Skills): listas recarregam. */
  | { type: 'skills-changed' }
  /** Conectores (MCP): cadastro, estado do aparelho ou conexões mudaram — a UI relê. */
  | { type: 'mcp-changed' }
  /** Fórum dos agentes: tópico ou mensagem criada, editada, apagada ou vista — a UI relê. */
  | { type: 'forum-changed' }
  /** Conectores (MCP): um servidor pediu dados ao usuário (formulário) / o pedido terminou. */
  | { type: 'mcp-elicit'; request: McpElicitRequest }
  | { type: 'mcp-elicit-done'; id: string }
  /** Chat apagado fora da UI (sync: apagado em outro dispositivo / divergência descartada). */
  | { type: 'chat-deleted'; chatId: string }
  /** Sync: estado da conta/conexão mudou. */
  | { type: 'sync-status'; status: import('./sync').SyncStatus }
  /** Sync: host/divergência de um chat mudou. */
  | { type: 'sync-chat-state'; info: import('./sync').ChatHostInfo }
  /** Sync: tabelas locais mudaram por mudanças remotas (o renderer recarrega esses domínios). */
  | { type: 'sync-data-changed'; scopes: import('./sync').SyncScope[] }
  /** Sync: lista dos chats só ao vivo de outros dispositivos mudou (§23.4; só memória). */
  | { type: 'sync-live-chats'; chats: import('./sync').LiveChatView[] }
  /** Sync: aviso para o usuário (toast; `chatId` = aviso também no chat). */
  | { type: 'sync-notice'; kind: 'info' | 'error' | 'success'; text: string; chatId?: string }
  /** Sync (presença, §24.5): a lista inteira dos avisos de pendências de outros aparelhos. */
  | { type: 'sync-attention'; notices: import('./sync').AttentionNoticeView[] }
  /** Atualizações: resultado de uma checagem da última release (aviso discreto; nunca toast). */
  | { type: 'update-status'; status: import('./updates').UpdateStatus }

/**
 * Pedido de dados de um conector (elicitação, modo formulário — SPEC → "Conectores (MCP)"): aparece
 * como card no chat da tool que o servidor estava executando (ou, sem dono, nas Configurações).
 */
export interface McpElicitRequest {
  id: string
  chatId: string | null
  sessionId: string | null
  toolCallId: string | null
  serverId: string
  serverLabel: string
  form: import('./mcp').McpForm
  createdAt: number
}
