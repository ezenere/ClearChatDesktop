// Definições das tools no formato OpenAI (`tools: [{ type: 'function', function }]`).
// Compartilhadas: o main as envia na request; o renderer as mostra no (i) de cada tool.
import type { ToolName } from './types'
import { LIMITS, MEMORY_LIMITS as ML } from './limits'
import { ASK_USER_LIMITS as AL } from './askUser'
import { shellDescriptionPrefix, toolShellInfo, type ShellInfoLite } from './shellInfo'
import { PRESENT_FILE_LIMITS as PL } from './fileViewer'
import { DATETIME_CODES } from './datetime'
import { WEATHER_LIMITS } from './weather'
import { SCHEDULE_LIMITS } from './schedule'

const shellDescription = (info: ShellInfoLite | null): string => {
  const p = shellDescriptionPrefix(info)
  return `${p}${/[.!]$/.test(p) ? '' : '.'} ${shellDescRest(info?.name === 'pwsh')}`
}

/**
 * Resto da descrição da tool `shell` (o início diz qual shell — ver shellInfo.ts). bash/zsh (Linux,
 * macOS, Git Bash): o texto de sempre. PowerShell (Windows): sem as dicas só-Unix (`&`/nohup,
 * `stdbuf`) e sem o perfil (roda com -NoProfile).
 */
const shellDescRest = (powershell: boolean): string =>
  `${powershell ? 'O ambiente do Windows do usuário (PATH etc.) já vem carregado, sem o perfil do PowerShell (-NoProfile)' : 'O ambiente do shell de login/interativo do usuário (PATH, nvm etc.) já vem carregado'}; o stdin é fechado (comando interativo falha em vez de esperar). A primeira chamada começa no diretório raiz; o diretório atual (cd) persiste entre chamadas desta sessão — um comando que vai para o segundo plano não muda o diretório. Retorna stdout+stderr e o código de saída. Em primeiro plano (padrão), espera o comando até timeout_ms (padrão 10 min); passando disso ele NÃO é encerrado: continua em segundo plano com um id (ex.: p3) e você decide se espera ou encerra. Para servidor, watcher, emulador ou logcat, use background=true (devolve o id e a saída do 1º segundo) ou wait_for (regex: devolve quando uma linha da saída casar, ex.: "Listening on|ready in", com o comando seguindo em segundo plano) — nunca ${powershell ? '`Start-Process`, `Start-Job` nem `&` no fim do comando' : '`&`/nohup'}. Quando um comando em segundo plano termina, o aviso chega sozinho como mensagem (não fique conferindo); acompanhe com shell_logs, veja os do chat com shell_list e encerre com shell_stop (também se parecer travado). A saída não é um terminal: se um programa segurar o stdout em buffer, ${powershell ? 'use a opção dele para desligar o buffer (ex.: `python -u`)' : 'use `stdbuf -oL cmd`'}. Máx. ${LIMITS.processMaxPerChat} em segundo plano por chat. Saída longa vem resumida (início e fim) e fica INTEIRA num arquivo cujo caminho vem no resultado: leia-o em partes com read_file (offset/limit) ou search_files, sem rodar o comando de novo.`

/** Propriedade de JSON Schema (recursiva: arrays de objetos, ex.: ask_user). */
export interface JsonSchemaProp {
  type: string
  description?: string
  enum?: string[]
  items?: JsonSchemaProp
  properties?: Record<string, JsonSchemaProp>
  required?: string[]
  minItems?: number
  maxItems?: number
  additionalProperties?: boolean
}

export interface JsonSchema {
  type: 'object'
  properties: Record<string, JsonSchemaProp>
  required?: string[]
  additionalProperties?: boolean
}

export interface ToolDefinition {
  type: 'function'
  function: { name: ToolName; description: string; parameters: JsonSchema }
}

export const TOOL_NAMES: ToolName[] = [
  'list_dir',
  'read_file',
  'search_files',
  'find_files',
  'present_file',
  'write_file',
  'edit_file',
  'shell',
  'shell_logs',
  'shell_list',
  'shell_stop',
  'web_search',
  'browse_url',
  'list_models',
  'delegate_task',
  'get_chat_info',
  'list_chats',
  'send_to_chat',
  'read_history',
  'check_subagents',
  'wait_subagents',
  'cancel_subagent',
  'message_subagent',
  'ask_user',
  'datetime',
  'weather',
  'schedule',
  'schedule_list',
  'schedule_stop'
]

/**
 * `subagent_changes` (protocolo 1.25.0, só no computador — SPEC → "Subagente isolado num worktree"):
 * ver/aplicar/descartar as mudanças de um subagente lançado com `delegate_task.worktree`. NÃO entra
 * em TOOL_NAMES/enabledTools (não é uma unidade escolhível): vem junto com o `delegate_task`, como
 * as tools de gerenciar subagentes, logo depois das tools do chat.
 */
export const SUBAGENT_CHANGES_TOOL: ToolName = 'subagent_changes'

/**
 * Tools da memória modular (SPEC → Memória). NÃO entram em TOOL_NAMES/enabledTools: a
 * disponibilidade vem de ChatConfig.memory (ligada + algo ativo; escrita só com destino de escrita;
 * subagentes só search/read com `memory.subagents`). Vão no fim da lista de tools, nesta ordem.
 */
export const MEMORY_TOOL_NAMES: ToolName[] = [
  'memory_search',
  'memory_read',
  'memory_write',
  'memory_rewrite',
  'memory_delete'
]
/**
 * Tools de skills (SPEC → Skills). NÃO entram em TOOL_NAMES/enabledTools: disponíveis quando
 * `ChatConfig.skills.enabled` (subagentes: com `skills.subagents`). Só leitura (sem aprovação).
 * Definições estáticas — a lista de skills NUNCA vai nelas (prefixo de cache estável).
 */
export const SKILL_TOOL_NAMES: ToolName[] = ['list_skills', 'skill_load', 'skill_read']

/** Tools de memória que gravam (passam pelo gate de aprovação; nunca para subagentes). */
export const MEMORY_WRITE_TOOLS: ToolName[] = ['memory_write', 'memory_rewrite', 'memory_delete']

/** Rótulos curtos (pt-BR) para a UI. */
export const TOOL_LABELS: Record<ToolName, string> = {
  list_dir: 'Listar pasta',
  read_file: 'Ler arquivo',
  search_files: 'Buscar no conteúdo',
  find_files: 'Encontrar arquivos',
  present_file: 'Apresentar arquivo',
  write_file: 'Escrever arquivo',
  edit_file: 'Editar arquivo',
  shell: 'Terminal (shell)',
  shell_logs: 'Saída do comando',
  shell_list: 'Comandos em segundo plano',
  shell_stop: 'Encerrar comando',
  web_search: 'Pesquisa na web',
  browse_url: 'Abrir URL',
  list_models: 'Listar modelos',
  delegate_task: 'Delegar a subagente',
  get_chat_info: 'Info do chat',
  list_chats: 'Listar chats',
  send_to_chat: 'Enviar para chat',
  read_history: 'Ler histórico',
  check_subagents: 'Ver subagentes',
  wait_subagents: 'Aguardar subagentes',
  cancel_subagent: 'Cancelar subagente',
  message_subagent: 'Mensagem ao subagente',
  subagent_changes: 'Mudanças do subagente',
  ask_user: 'Perguntar ao usuário',
  datetime: 'Data e hora',
  weather: 'Previsão do tempo',
  schedule: 'Agendar',
  schedule_list: 'Listar agendamentos',
  schedule_stop: 'Parar agendamento',
  memory_search: 'Buscar memória',
  memory_read: 'Ler memória',
  memory_write: 'Gravar memória',
  memory_rewrite: 'Reescrever memória',
  memory_delete: 'Apagar memória',
  list_skills: 'Listar skills',
  skill_load: 'Carregar skill',
  skill_read: 'Ler arquivo da skill',
  end_call: 'Encerrar chamada',
  tool_search: 'Ler definição de tool'
}

/**
 * Tool da chamada de voz (SPEC → Chamada de voz → end_call): NÃO entra em TOOL_NAMES/enabledTools —
 * só existe nos turnos da chamada (sessão principal), salvo desligada em "O agente pode encerrar a
 * chamada". Sem aprovação (só encerra a chamada, depois de a resposta terminar de tocar).
 */
export const END_CALL_TOOL: ToolName = 'end_call'

/**
 * Tool automática da versão local das tools compactadas (protocolo 1.11.0 — @shared/compactTools):
 * vai sempre completa, só quando alguma tool da request vai compacta. NÃO é escolhível (fora de
 * TOOL_NAMES, `enabledTools` e `toolsFull`; leitores a ignoram nessas listas). Desde 1.12.0 se chama
 * `tool_search` (antes `search_tool`: alias de leitura em TOOL_ALIASES; o histórico não é regravado).
 * Nos modos de busca nativa do provedor (@shared/toolSearch) ela não vai.
 */
export const SEARCH_TOOL: ToolName = 'tool_search'
/** Nome antigo (≤ 1.11.0) da SEARCH_TOOL: chamadas antigas no histórico. */
export const LEGACY_SEARCH_TOOL = 'search_tool'

const def = (
  name: ToolName,
  description: string,
  properties: JsonSchema['properties'],
  required: string[] = []
): ToolDefinition => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false }
  }
})

const L = LIMITS
const n = (v: number): string => v.toLocaleString('pt-BR')

const MEMORY_CATEGORY_ENUM = ['profile', 'topics', 'areas', 'people', 'preferences']

/** Taxonomia fixa (descrição de memory_write). */
const MEMORY_TAXONOMY =
  'Categorias: profile = quem é o usuário (identidade, profissão, formação, onde vive); topics = hábitos e interesses recorrentes; areas = frentes ativas (projetos, tarefas em andamento, metas); people = pessoas (e animais) da vida do usuário — uma memória por pessoa; preferences = como o usuário quer que o chat se comporte (tom, formato, idioma, o que evitar).'

const MEMORY_OPS_PROP: JsonSchemaProp = {
  type: 'array',
  description:
    'Alterações nos tópicos (fatos curtos), aplicadas em ordem: add (novo tópico em `fact`), remove (`fact` = texto do tópico ou "#n"), replace (`fact` = tópico atual ou "#n", `with` = texto novo).',
  items: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['add', 'remove', 'replace'] },
      fact: {
        type: 'string',
        description: 'Tópico (add) ou o tópico atual / "#n" (remove, replace).'
      },
      with: { type: 'string', description: 'replace: texto novo do tópico.' }
    },
    required: ['op', 'fact'],
    additionalProperties: false
  }
}

export const MEMORY_TOOL_DEFINITIONS = {
  memory_search: def(
    'memory_search',
    `Busca nas memórias ativas deste chat (título, resumo e tópicos; sem acento/caixa). Retorna id, categoria, coleção (escrita/leitura), título, resumo e trecho. Use quando o índice não bastar para responder sobre o usuário, pessoas ou projetos, e antes de criar uma memória. Padrão ${ML.searchDefaultResults} resultados (máx. ${ML.searchMaxResults}).`,
    {
      query: { type: 'string', description: 'Palavras a buscar.' },
      category: {
        type: 'string',
        enum: MEMORY_CATEGORY_ENUM,
        description: 'Só esta categoria.'
      },
      collection: { type: 'string', description: 'Só esta coleção (id ou nome).' },
      limit: { type: 'number', description: `Máximo de resultados (máx. ${ML.searchMaxResults}).` }
    },
    ['query']
  ),
  memory_read: def(
    'memory_read',
    `Lê memórias completas (título, resumo, todos os tópicos, coleção, última atualização) pelos ids do índice/busca (ou slugs de [[slug]]). Até ${ML.readMaxIds} por chamada; só memórias de coleções ativas.`,
    {
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Ids (ou slugs) das memórias.'
      }
    },
    ['ids']
  ),
  memory_write: def(
    'memory_write',
    `Grava um fato durável sobre o usuário. ${MEMORY_TAXONOMY} Sem id → cria na coleção de escrita da categoria; se já existir memória parecida, nada é criado e as candidatas voltam: repita com o id (ou force_new se for outro assunto). Com id → atualiza (só memórias graváveis; memória de coleção só de leitura → memory_rewrite). Discrepância: se o usuário disser algo que contradiz uma memória, corrija-a (replace/remove) em vez de criar outra. Tópicos curtos e factuais (≤ ${ML.factChars} caracteres, ≤ ${ML.maxFacts} por memória); título ≤ ${ML.titleChars}; resumo ≤ ${ML.summaryChars} (uma frase). Cite outra memória com [[slug]].`,
    {
      category: {
        type: 'string',
        enum: MEMORY_CATEGORY_ENUM,
        description: 'Categoria (obrigatória ao criar; ao atualizar vem da memória).'
      },
      id: { type: 'string', description: 'Memória a atualizar (omita para criar).' },
      title: { type: 'string', description: 'Título curto (assunto da memória).' },
      summary: { type: 'string', description: 'Resumo de uma frase (aparece no índice).' },
      ops: MEMORY_OPS_PROP,
      force_new: {
        type: 'boolean',
        description: 'Criar mesmo havendo candidatas parecidas (só se forem outro assunto).'
      }
    }
  ),
  memory_rewrite: def(
    'memory_rewrite',
    'Corrige uma memória de coleção SÓ DE LEITURA: cria uma versão atualizada na coleção de escrita da categoria que a substitui neste chat; a original fica intacta na coleção dela. Em memória gravável equivale a memory_write com id. Passe facts (lista completa nova) ou ops (alterações sobre os tópicos atuais).',
    {
      id: { type: 'string', description: 'Memória a reescrever.' },
      title: { type: 'string', description: 'Novo título (padrão: o atual).' },
      summary: { type: 'string', description: 'Novo resumo (padrão: o atual).' },
      facts: {
        type: 'array',
        items: { type: 'string' },
        description: 'Lista completa nova de tópicos (substitui os atuais).'
      },
      ops: MEMORY_OPS_PROP
    },
    ['id']
  ),
  memory_delete: def(
    'memory_delete',
    'Apaga uma memória gravável (da coleção de escrita da categoria) que ficou errada ou obsoleta. Para corrigir parte dela, prefira memory_write com ops.',
    { id: { type: 'string', description: 'Memória a apagar.' } },
    ['id']
  )
} satisfies Partial<Record<ToolName, ToolDefinition>>

export const SKILL_TOOL_DEFINITIONS = {
  list_skills: def(
    'list_skills',
    'Lista as skills disponíveis neste chat — pacotes de instruções especializadas (SKILL.md + arquivos de referência e scripts) instalados pelo usuário: nome, descrição (o que faz e quando usar) e local. Chame antes de tarefas especializadas para ver se alguma se aplica; depois carregue a escolhida com skill_load.',
    {
      query: {
        type: 'string',
        description: 'Opcional: filtra por termos no nome ou na descrição.'
      }
    }
  ),
  skill_load: def(
    'skill_load',
    'Carrega uma skill: devolve o SKILL.md completo (instruções a seguir à risca), a lista de arquivos da pasta da skill (caminhos relativos e tamanhos) e o caminho absoluto dessa pasta. Leia os arquivos citados com skill_read; rode os scripts da skill com a tool shell usando o caminho absoluto.',
    { name: { type: 'string', description: 'Nome da skill (como em list_skills).' } },
    ['name']
  ),
  skill_read: def(
    'skill_read',
    `Lê um arquivo de dentro da pasta de uma skill (referências, templates, scripts) — mesmo formato e limites de read_file: linhas numeradas "N\tconteúdo", no máximo ${n(L.readDefaultLines)} linhas sem offset/limit. Só alcança arquivos da própria skill.`,
    {
      name: { type: 'string', description: 'Nome da skill.' },
      path: {
        type: 'string',
        description: 'Caminho do arquivo relativo à pasta da skill (ex.: "references/guia.md").'
      },
      offset: { type: 'number', description: 'Linha inicial (1 = primeira linha).' },
      limit: { type: 'number', description: 'Número máximo de linhas a ler.' }
    },
    ['name', 'path']
  )
} satisfies Partial<Record<ToolName, ToolDefinition>>

export const TOOL_DEFINITIONS: Record<ToolName, ToolDefinition> = {
  list_dir: def(
    'list_dir',
    `Lista arquivos e pastas de um diretório (pastas primeiro, com o tamanho dos arquivos). Caminhos relativos resolvem a partir do diretório raiz da sessão. Mostra no máximo ${n(L.listMaxEntries)} entradas; para árvores grandes prefira find_files / search_files.`,
    { path: { type: 'string', description: 'Diretório a listar (padrão: diretório raiz).' } }
  ),
  read_file: def(
    'read_file',
    `Lê um arquivo de texto — e, se o modelo desta sessão aceitar, imagens (png/jpg/webp/gif) e PDF, que voltam como imagem/documento para você ver (ideal para conferir screenshots que você gerou; imagens grandes são reduzidas — para ver um detalhe, leia de novo com region, que recorta e amplia PNG/JPEG sem criar arquivos). Texto: retorna as linhas numeradas no formato "N\\tconteúdo" e sempre informa o total de linhas. Sem offset/limit devolve o arquivo inteiro se for pequeno; se for grande (mais de ${n(L.readDefaultLines)} linhas ou ~${n(L.readFullMaxChars)} caracteres, limitado também pelo teto de saída do chat), só o início + o total de linhas e como continuar. Com offset/limit lê a faixa pedida (a saída total é limitada; o cabeçalho diz de onde continuar). Linhas com mais de ${n(L.readMaxLineChars)} caracteres são cortadas. Para arquivos grandes, localize o trecho com search_files e leia só a faixa necessária. Também lê as saídas grandes de ferramentas que foram salvas em arquivo (o caminho vem no resultado da ferramenta), os logs dos comandos do shell em segundo plano e as cópias dos anexos do usuário (o caminho vem na mensagem, em "[cópia do anexo …]").`,
    {
      path: {
        type: 'string',
        description: 'Caminho do arquivo (relativo ao diretório raiz ou absoluto).'
      },
      offset: { type: 'number', description: 'Linha inicial (1 = primeira linha).' },
      limit: { type: 'number', description: 'Número máximo de linhas a ler.' },
      region: {
        type: 'object',
        description:
          'Só imagens: trecho a mostrar, em pixels da imagem ORIGINAL (o resultado de uma leitura traz as dimensões dela).',
        properties: {
          x: { type: 'number', description: 'Borda esquerda do trecho.' },
          y: { type: 'number', description: 'Borda de cima do trecho.' },
          width: { type: 'number', description: 'Largura do trecho.' },
          height: { type: 'number', description: 'Altura do trecho.' }
        },
        required: ['x', 'y', 'width', 'height'],
        additionalProperties: false
      },
      scale: {
        type: 'number',
        description:
          'Só imagens: ampliação (2 = dobro; máx. 10). Padrão com region: amplia trechos pequenos sozinho, até 4×. O resultado nunca passa de 2.000 px de lado.'
      }
    },
    ['path']
  ),
  search_files: def(
    'search_files',
    `Busca uma expressão regular no conteúdo dos arquivos (como grep -rn / ripgrep). Retorna linhas "caminho:linha: texto" (caminhos relativos ao diretório raiz). Ignora .git, node_modules, arquivos binários e o que estiver no .gitignore. Padrão ${L.searchDefaultResults} resultados (máx. ${L.searchMaxResults}). Use para localizar trechos antes de ler arquivos grandes.`,
    {
      pattern: { type: 'string', description: 'Expressão regular a buscar.' },
      path: {
        type: 'string',
        description: 'Pasta ou arquivo onde buscar (padrão: diretório raiz).'
      },
      glob: {
        type: 'string',
        description: 'Filtra arquivos por glob (ex.: "*.ts", "src/**/*.py").'
      },
      max_results: {
        type: 'number',
        description: `Máximo de linhas de resultado (padrão ${L.searchDefaultResults}).`
      },
      case_insensitive: {
        type: 'boolean',
        description: 'Ignorar maiúsculas/minúsculas (padrão false).'
      }
    },
    ['pattern']
  ),
  find_files: def(
    'find_files',
    `Encontra arquivos pelo nome usando um glob (ex.: "*.md", "src/**/*.test.ts"). Retorna caminhos relativos ao diretório raiz, ordenados (máx. ${L.findMaxResults}). Ignora .git, node_modules e o que estiver no .gitignore.`,
    {
      glob: {
        type: 'string',
        description: 'Padrão glob. Sem "/", casa com o nome do arquivo em qualquer pasta.'
      },
      path: { type: 'string', description: 'Pasta base (padrão: diretório raiz).' }
    },
    ['glob']
  ),
  present_file: def(
    'present_file',
    `Mostra arquivos ao usuário num visualizador ao lado do chat (Markdown renderizado, HTML, imagens, vídeos, PDF, código com destaque e texto) e como cards clicáveis na conversa, na posição desta chamada. O primeiro arquivo abre no visualizador; os outros ficam disponíveis nos cards. Use ao terminar de gerar/editar algo que o usuário deve ver (relatório, documento, imagem, gráfico, vídeo, página, PDF) ou para apontar arquivos relevantes. Só leitura (não altera nada) e o conteúdo NÃO volta para você — o resultado só confirma o que foi apresentado. A prévia de HTML é estática (scripts não rodam, sem rede): para páginas/apps interativos, diga ao usuário para abrir o arquivo no navegador (botão "Abrir no app"). Caminhos relativos resolvem a partir do diretório raiz (mesmas regras de read_file). Até ${PL.maxFiles} arquivos por chamada.`,
    {
      files: {
        type: 'array',
        description: `Arquivos a apresentar, na ordem (1 a ${PL.maxFiles}).`,
        minItems: 1,
        maxItems: PL.maxFiles,
        items: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Caminho do arquivo (relativo ao diretório raiz ou absoluto).'
            },
            title: {
              type: 'string',
              description: 'Título curto para o card (opcional; sem ele aparece o nome do arquivo).'
            },
            description: {
              type: 'string',
              description: 'Uma frase dizendo o que é o arquivo (opcional).'
            }
          },
          required: ['path'],
          additionalProperties: false
        }
      }
    },
    ['files']
  ),
  write_file: def(
    'write_file',
    'Cria ou sobrescreve um arquivo com o conteúdo informado. Cria as pastas intermediárias se necessário.',
    {
      path: {
        type: 'string',
        description: 'Caminho do arquivo (relativo ao diretório raiz ou absoluto).'
      },
      content: { type: 'string', description: 'Conteúdo completo do arquivo.' }
    },
    ['path', 'content']
  ),
  edit_file: def(
    'edit_file',
    'Substitui um trecho exato de um arquivo. Falha se old_string não for encontrado ou não for único (a menos que replace_all seja true).',
    {
      path: {
        type: 'string',
        description: 'Caminho do arquivo (relativo ao diretório raiz ou absoluto).'
      },
      old_string: { type: 'string', description: 'Texto exato a ser substituído.' },
      new_string: { type: 'string', description: 'Texto novo.' },
      replace_all: {
        type: 'boolean',
        description: 'Substituir todas as ocorrências (padrão false).'
      }
    },
    ['path', 'old_string', 'new_string']
  ),
  shell: def(
    'shell',
    shellDescription(null),
    {
      command: { type: 'string', description: 'Comando a executar.' },
      timeout_ms: {
        type: 'number',
        description:
          'Quanto esperar, em ms (padrão 600000 = 10 min; sem teto). Passando disso o comando continua em segundo plano. Com wait_for, é a espera máxima pela linha.'
      },
      background: {
        type: 'boolean',
        description:
          'true = começa já em segundo plano (servidor, watcher…): devolve o id e a saída do 1º segundo.'
      },
      wait_for: {
        type: 'string',
        description:
          'Regex: espera uma linha da saída casar (ex.: "Listening on|ready in") e devolve com o comando seguindo em segundo plano; se ele sair antes, devolve o código e o fim da saída.'
      },
      name: {
        type: 'string',
        description: 'Rótulo curto do comando em segundo plano (ex.: "vite", "emulador").'
      }
    },
    ['command']
  ),
  shell_logs: def(
    'shell_logs',
    `Lê a saída (stdout+stderr) de um comando do shell em segundo plano, com as linhas numeradas pela posição no log ("N\ttexto"). Padrão: as últimas ${L.processLogsDefaultLines} linhas. Para acompanhar incrementalmente, passe since_line com o número da última linha já vista (só vem o que é novo). pattern filtra por regex. Informa o estado (rodando / encerrado com código), o total de linhas e o caminho do arquivo com o log completo (a memória guarda só as últimas ${n(L.processBufferLines)} linhas; para buscar no log inteiro use search_files/read_file nesse arquivo). Resultado grande é salvo em arquivo (trecho + caminho no resultado).`,
    {
      id: { type: 'string', description: 'Id do comando (ex.: "p1").' },
      pattern: { type: 'string', description: 'Regex para filtrar as linhas.' },
      case_insensitive: {
        type: 'boolean',
        description: 'pattern sem diferenciar maiúsculas (padrão false).'
      },
      tail: {
        type: 'number',
        description: `Últimas N linhas (ou ocorrências, com pattern). Padrão ${L.processLogsDefaultLines}, máx. ${n(L.processLogsMaxLines)}.`
      },
      since_line: {
        type: 'number',
        description:
          'Só linhas com número maior que este (leitura incremental; vem em ordem, a partir da primeira nova).'
      },
      offset: { type: 'number', description: 'Linha inicial (1 = primeira) para ler uma faixa.' },
      limit: {
        type: 'number',
        description: 'Máximo de linhas com since_line/offset (padrão = tail).'
      }
    },
    ['id']
  ),
  shell_list: def(
    'shell_list',
    'Lista os comandos do shell em segundo plano deste chat (iniciados por esta sessão, pela principal ou por subagentes): id, nome, comando, pid, diretório, estado, há quanto tempo roda, nº de linhas de log e a última linha. Inclui os que já terminaram sozinhos (com o código de saída ou o sinal — confira também os de código 0, e veja o motivo com shell_logs); só sai da lista o que foi encerrado/dispensado com shell_stop (ou pelo usuário).',
    {}
  ),
  shell_stop: def(
    'shell_stop',
    'Encerra um comando do shell em segundo plano (use também quando ele parecer travado): envia o sinal ao grupo de processos inteiro (filhos inclusos) e, se não sair em ~3 s, SIGKILL; o comando sai da lista e, como foi você que encerrou, não vem aviso de término. Num comando que já terminou, só o remove da lista (dispensa). Retorna o código final, o caminho do log (continua no disco; shell_logs pelo id ainda lê) e o fim do log.',
    {
      id: { type: 'string', description: 'Id do comando (ex.: "p1").' },
      signal: {
        type: 'string',
        enum: ['SIGTERM', 'SIGINT', 'SIGKILL'],
        description: 'Sinal inicial (padrão SIGTERM).'
      }
    },
    ['id']
  ),
  web_search: def(
    'web_search',
    `Pesquisa na web com UM buscador por vez — o primeiro habilitado na ordem configurada pelo usuário (DuckDuckGo, Brave, Exa, Tavily…); se ele falhar (chave, cota, bloqueio, rede), tenta o próximo automaticamente — e retorna até ${L.webMaxResults} resultados com título, URL e trecho; a 1ª linha diz qual buscador respondeu (e quais falharam antes). Há um intervalo mínimo global entre pesquisas (configurável; padrão 5 s): se preciso, a chamada espera a vez e a 1ª linha informa quanto aguardou.`,
    { query: { type: 'string', description: 'Termos de busca.' } },
    ['query']
  ),
  browse_url: def(
    'browse_url',
    `Abre uma URL em um navegador oculto (executa o JavaScript da página) e devolve o CONTEÚDO PRINCIPAL em Markdown compacto: título, URL, descrição, datas, dados estruturados (preço/produto/artigo, quando houver), títulos, parágrafos, listas, tabelas (com os números), blocos de código, citações e links absolutos [texto](url) — sem menus, cabeçalho, rodapé, barras laterais nem banners de cookies. Se o conteúdo principal não for identificado com segurança, devolve a página inteira sem menus e avisa. Página longa: o resultado traz o início e o caminho de um arquivo com o texto COMPLETO — leia o resto com read_file (offset/limit) ou search_files nesse arquivo, em vez de usar curl/python. mode="full" inclui menus/navegação/rodapé (ex.: para achar links do site); links=true acrescenta a lista "Links da página" (até ${L.browseMaxLinks}). Reler a mesma URL com outro mode/links em até 5 min usa a página já carregada.`,
    {
      url: { type: 'string', description: 'URL completa (http/https).' },
      mode: {
        type: 'string',
        enum: ['main', 'full'],
        description:
          '"main" (padrão): só o conteúdo principal. "full": a página inteira, com menus, navegação e rodapé.'
      },
      links: {
        type: 'boolean',
        description:
          'Acrescenta a seção "Links da página" com os links da página inteira (menus inclusos). Padrão false.'
      }
    },
    ['url']
  ),
  list_models: def(
    'list_models',
    `Lista os modelos de todos os provedores configurados (seções [Provedor]; o desta sessão primeiro), um por linha: id · contexto · preço por 1M tokens (entrada/saída) · grátis · tools. O cabeçalho de cada provedor traz a "situação:" dele — cota das assinaturas (% usado de cada janela e a hora em que volta), "sem crédito desde …" ou "limite até …" se a última chamada falhou assim e ainda não houve sucesso, saldo/uso do OpenRouter quando a API informa; sem "situação" = nada a avisar. Olhe antes de lançar subagentes: não aponte para um provedor sem crédito ou no limite. Use para escolher o modelo de um subagente (delegate_task com model e provider; ele precisa de "tools"). Modelos grátis (id ":free" ou preço 0) só para tarefas fáceis e SEM dados pessoais/sensíveis (o provedor pode registrar os prompts); são instáveis (429, erros, respostas vazias, sem tools): se falharem, tente outro grátis ou um pago. Tarefas difíceis ou com dados pessoais: modelo pago. Padrão ${L.modelsDefaultResults} por provedor (máx. ${L.modelsMaxResults}).`,
    {
      query: {
        type: 'string',
        description:
          'Filtra por parte do id ou do nome (sem diferenciar maiúsculas; ex.: "gpt-4.1", "claude").'
      },
      provider: {
        type: 'string',
        description: 'Só este provedor (nome ou id). Padrão: todos.'
      },
      tools_only: { type: 'boolean', description: 'Só modelos com suporte a tools.' },
      free_only: { type: 'boolean', description: 'Só modelos grátis.' },
      limit: {
        type: 'number',
        description: `Máximo de modelos listados por provedor (padrão ${L.modelsDefaultResults}, máx. ${L.modelsMaxResults}).`
      },
      sort: {
        type: 'string',
        enum: ['id', 'price', 'context'],
        description:
          'Ordem: id (padrão), price (mais barato primeiro) ou context (maior janela primeiro).'
      }
    }
  ),
  delegate_task: def(
    'delegate_task',
    'Delega uma tarefa autocontida a um subagente com as mesmas ferramentas e o mesmo diretório raiz. O subagente não vê esta conversa: descreva a tarefa com todo o contexto necessário. Retorna o relatório final do subagente. Com background=true retorna na hora e o resultado chega depois sozinho, como mensagem: se você estiver no meio de um turno, ele entra no próximo passo; se tiver encerrado o turno, você é acordado. Use para tarefas independentes ou longas e para rodar várias em paralelo; se dois ou mais vão editar o mesmo repositório ao mesmo tempo, passe worktree (cada um trabalha numa cópia isolada e não faz commit; você aplica as mudanças depois com subagent_changes). Sem mais nada a fazer enquanto eles rodam, ENCERRE O TURNO (pode dizer ao usuário o que está em andamento) — não precisa chamar wait_subagents nem consultar check_subagents; só use wait_subagents se o seu próximo passo, no mesmo turno, depende do resultado. Para outro modelo (ou o mesmo modelo por outro provedor), consulte list_models e passe model/provider; se o modelo falhar, tente outro.',
    {
      task: { type: 'string', description: 'Descrição completa e autocontida da tarefa.' },
      model: {
        type: 'string',
        description: 'Modelo do subagente (padrão: o mesmo desta sessão; veja list_models).'
      },
      provider: {
        type: 'string',
        description:
          'Provedor do subagente (nome, como em list_models, ou id). Padrão: o desta sessão.'
      },
      title: { type: 'string', description: 'Título curto para a subsessão.' },
      background: {
        type: 'boolean',
        description: 'Rodar em segundo plano e receber o resultado depois (padrão false).'
      },
      reasoning_effort: {
        type: 'string',
        enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        description:
          'Esforço de raciocínio só deste subagente (padrão: o desta conversa). Tarefas simples/mecânicas: low; difíceis: high. Ajustado ao que o modelo aceita.'
      },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Imagens (png/jpg/webp/gif) ou PDFs que o subagente recebe junto com a tarefa, para ver o conteúdo: caminhos relativos ao diretório raiz, absolutos ou as cópias dos anexos que aparecem nas mensagens ("[cópia do anexo …]"). O modelo do subagente precisa ler o tipo.'
      },
      worktree: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Repositórios git (caminhos relativos ao diretório raiz; "." = a própria raiz) em que o subagente trabalha numa CÓPIA ISOLADA (git worktree) do estado atual, inclusive do que ainda não foi commitado. Use quando dois ou mais subagentes vão editar o mesmo repositório ao mesmo tempo (um não roda teste no meio da edição do outro nem formata o arquivo dele). O subagente não faz commit; ao terminar, as mudanças dele ficam num patch por repositório e você as vê, aplica na árvore original ou descarta com subagent_changes.'
      }
    },
    ['task']
  ),
  get_chat_info: def(
    'get_chat_info',
    'Retorna informações deste chat: id, título, sessão atual (e sessão-pai, se for subagente), modelo, esforço de raciocínio desta sessão (o do chat ou o próprio do subagente, e se o modelo o ajusta), provedor, diretório raiz e data de criação.',
    {}
  ),
  list_chats: def(
    'list_chats',
    `Lista os chats do app (id, título, modelo, estado — ocioso, rodando ou aguardando aprovação — e última atualização), mais recentes primeiro; marca este chat. Com query, filtra pelo título (sem acentos/maiúsculas, mais parecidos primeiro). Os chats que rodam AGORA em outros dispositivos conectados (computador ou celular) vêm numa seção à parte, com o nome do dispositivo: esses não têm wait_for_reply; os de dispositivo desligado ou offline não aparecem. Para achar um chat pelo que foi DISCUTIDO nele, use read_history com scope "all". Padrão ${L.chatsDefaultResults} (máx. ${L.chatsMaxResults}).`,
    {
      query: {
        type: 'string',
        description: 'Filtra por palavras do título (ou início do id).'
      },
      limit: {
        type: 'number',
        description: `Máximo de chats listados (padrão ${L.chatsDefaultResults}).`
      }
    }
  ),
  send_to_chat: def(
    'send_to_chat',
    `Envia uma mensagem a OUTRO chat (id via list_chats), como se o usuário a digitasse lá: inicia um turno, ou entra na fila se o chat estiver ocupado. O destinatário vê de qual chat ela veio. Com wait_for_reply=true, aguarda o fim do turno e retorna a resposta final dele — só para chats DESTE dispositivo. Chat de outro dispositivo (seção à parte do list_chats): a mensagem vai, mas nunca há espera (a rede pode oscilar); encerre o turno ou continue e, se o agente de lá responder, a resposta chega como mensagem e te acorda. Chat apagado ou em dispositivo offline: erro (sem fila). Não envia para este próprio chat. Limite: até ${L.interChatWindowMax} mensagens entre os mesmos dois chats a cada ${L.interChatWindowMs / 1000} s (janela móvel: cada uma libera ${L.interChatWindowMs / 1000} s depois de enviada); ao bater nele, a tool diz quanto esperar. Não responda só para agradecer ou confirmar: cada mensagem abre um turno do outro lado.`,
    {
      chat_id: { type: 'string', description: 'Id do chat de destino.' },
      message: { type: 'string', description: 'Texto a entregar.' },
      wait_for_reply: {
        type: 'boolean',
        description:
          'Aguardar e retornar a resposta do chat (padrão false). Só vale para chats deste dispositivo; em outro dispositivo a mensagem vai sem espera.'
      },
      timeout_s: {
        type: 'number',
        description: `Espera máxima em segundos com wait_for_reply (padrão ${L.interChatDefaultTimeoutS}).`
      }
    },
    ['chat_id', 'message']
  ),
  read_history: def(
    'read_history',
    `Lê o histórico salvo desta sessão, inclusive mensagens anteriores a compactações (que não estão mais no seu contexto). Com query: busca o texto (sem diferenciar maiúsculas) em mensagens, argumentos e resultados de tools e retorna trechos com o número #seq. Sem query: retorna as mensagens de from_seq a to_seq (padrão ${L.historyDefaultMessages}). Mensagens longas são cortadas; para ler uma inteira, use from_seq = to_seq. OUTROS CHATS (só leitura): scope "all" + query busca em todos os chats menos este (por relevância, agrupado por chat, até ${L.historyAllPerChat} trechos cada) — use para achar algo discutido em outro chat ou o chat certo antes de send_to_chat; chat_id (id ou prefixo) busca ou lê a faixa naquele chat. Só alcança chats salvos neste dispositivo: os só ao vivo de outro dispositivo (seção "Rodam em outros dispositivos" do list_chats) não podem ser lidos daqui — pergunte ao agente de lá com send_to_chat.`,
    {
      query: {
        type: 'string',
        description:
          'Texto a buscar (em outros chats: palavras, sem acentos/maiúsculas, prefixos casam).'
      },
      chat_id: {
        type: 'string',
        description:
          'Outro chat salvo neste dispositivo (id ou prefixo único, via list_chats ou scope "all"): busca/faixa nele em vez desta sessão.'
      },
      scope: {
        type: 'string',
        enum: ['all'],
        description: '"all": buscar a query em todos os outros chats.'
      },
      session_id: {
        type: 'string',
        description: 'Com chat_id: subsessão (subagente) daquele chat; padrão a principal.'
      },
      from_seq: { type: 'number', description: 'Primeira mensagem (#seq).' },
      to_seq: { type: 'number', description: 'Última mensagem (#seq).' },
      limit: {
        type: 'number',
        description: `Máximo de mensagens (faixa: padrão ${L.historyDefaultMessages}; busca: padrão ${L.historySearchDefault}); com scope "all", de chats (padrão ${L.historyAllChatsDefault}).`
      },
      include_tool_results: {
        type: 'boolean',
        description:
          'Na faixa, inclui o conteúdo dos resultados de tools (padrão false: só o tamanho).'
      }
    }
  ),
  check_subagents: def(
    'check_subagents',
    'Lista os subagentes ATIVOS desta sessão (rodando ou esperando aprovação, resposta ou os próprios subagentes): id, título, modelo, estado, duração e as últimas ações (tool + argumento principal). all=true lista todos, inclusive os que terminaram, com o estado do resultado (um resultado ainda não entregue chega como mensagem logo depois desta chamada). Num subagente, lista também os IRMÃOS (criados pelo mesmo agente pai), com quem dá para falar por message_subagent. messages=true lista as mensagens que os seus subagentes trocaram diretamente entre si (hora, de → para, texto cortado; id filtra por um subagente). Não use para esperar: se não há mais nada a fazer, encerre o turno — os resultados chegam sozinhos e te acordam.',
    {
      all: {
        type: 'boolean',
        description:
          'Listar todos os subagentes da sessão, inclusive os que já terminaram, com o estado do resultado (padrão false: só os ativos).'
      },
      messages: {
        type: 'boolean',
        description:
          'Listar as mensagens trocadas entre os seus subagentes (irmãos entre si) em vez dos estados (padrão false).'
      },
      id: {
        type: 'string',
        description: 'Com messages=true: só as mensagens enviadas ou recebidas por este subagente.'
      }
    }
  ),
  wait_subagents: def(
    'wait_subagents',
    `Aguarda subagentes em segundo plano terminarem e retorna os resultados (que então não chegam de novo como mensagem). mode "all" (padrão) espera todos; "any", o primeiro. Sem ids: todos os pendentes desta sessão. No tempo limite (padrão ${L.subagentWaitDefaultS}s), retorna os estados. Raramente necessário: os resultados de subagentes em segundo plano já chegam sozinhos como mensagem (e te acordam se o turno tiver encerrado). Use só quando precisa do resultado para continuar NESTE turno; se não há mais nada a fazer, prefira encerrar o turno.`,
    {
      ids: { type: 'array', items: { type: 'string' }, description: 'Ids dos subagentes.' },
      mode: { type: 'string', enum: ['all', 'any'], description: 'all (padrão) ou any.' },
      timeout_s: {
        type: 'number',
        description: `Espera máxima em segundos (padrão ${L.subagentWaitDefaultS}).`
      }
    }
  ),
  cancel_subagent: def(
    'cancel_subagent',
    'Cancela um subagente em execução (e os subagentes dele). O cancelamento é informado na mensagem de resultado.',
    { id: { type: 'string', description: 'Id do subagente.' } },
    ['id']
  ),
  message_subagent: def(
    'message_subagent',
    `Envia uma mensagem a um subagente que VOCÊ criou com delegate_task (direto ou descendente) — ex.: para avisar de mudanças — ou, se você é um subagente, a um subagente IRMÃO (criado pelo mesmo agente pai; ids em check_subagents). Não serve para responder a quem te delegou uma tarefa (para isso, apenas responda). Rodando: entra no próximo passo dele; ocioso ou concluído: ele retoma e a nova resposta final volta como mensagem a quem o criou. Com wait_for_reply=true (só com os seus subagentes), aguarda e retorna essa resposta. Entre irmãos: no máximo ${L.siblingMaxPerWindow} mensagens por minuto por par, sem wait_for_reply (o irmão responde com message_subagent e a resposta chega como mensagem nova); prefira terminar a sua tarefa e deixar o agente pai coordenar. broadcast=true (sem id) envia a todos os irmãos ativos para descobrir quem trata de algo (máx. ${L.siblingBroadcastMaxPerWindow} por minuto): só o irmão a quem interessa responde, direto. Ao receber um broadcast, responda só se for com você — e nunca com outro broadcast.`,
    {
      id: {
        type: 'string',
        description: 'Id do subagente (seu ou irmão). Omita com broadcast=true.'
      },
      message: { type: 'string', description: 'Texto a entregar.' },
      wait_for_reply: {
        type: 'boolean',
        description:
          'Aguardar e retornar a próxima resposta final dele (padrão false; não vale com irmãos nem broadcast).'
      },
      timeout_s: {
        type: 'number',
        description: `Espera máxima em segundos com wait_for_reply (padrão ${L.subagentWaitDefaultS}).`
      },
      broadcast: {
        type: 'boolean',
        description:
          'Enviar a todos os seus irmãos ativos (rodando ou aguardando) em vez de a um id (padrão false).'
      },
      include_finished: {
        type: 'boolean',
        description:
          'Com broadcast: também retoma irmãos ociosos/concluídos (cada um roda de novo e gasta tokens; padrão false).'
      }
    },
    ['message']
  ),
  subagent_changes: def(
    'subagent_changes',
    'Vê, aplica ou descarta as mudanças que um subagente lançado com delegate_task worktree deixou na cópia isolada dele. show: arquivos por repositório com +/− e o caminho do .patch (leia com read_file). apply: aplica na árvore ORIGINAL sem commitar, sem mexer no índice do git e sem perder o que mudou lá desde a partida do subagente; um conflito deixa os marcadores de conflito no arquivo e vem listado; depois a cópia é removida (pede aprovação como uma edição de arquivos). discard: remove a cópia e o patch. Só vale para subagentes que você criou (ou de descendentes); id aceita prefixo; apply e discard esperam o subagente terminar.',
    {
      id: { type: 'string', description: 'Id do subagente (ou prefixo único).' },
      action: {
        type: 'string',
        enum: ['show', 'apply', 'discard'],
        description: 'show (ver), apply (aplicar na árvore original) ou discard (descartar).'
      },
      repos: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Só estes repositórios (os mesmos caminhos do worktree do delegate_task); padrão: todos.'
      }
    },
    ['id', 'action']
  ),
  ask_user: def(
    'ask_user',
    `Faz um questionário de múltipla escolha ao usuário (1 a ${AL.maxQuestions} perguntas, 1 a ${AL.maxOptions} opções cada) — a interface mostra uma pergunta por vez no lugar do campo de mensagem e o resultado chega quando ele envia as respostas (a ferramenta aguarda). Use quando há uma decisão com opções claras (ex.: qual banco de dados, qual abordagem) ou para coletar várias preferências de uma vez antes de começar. NÃO use para uma pergunta aberta simples ou para confirmar algo trivial — nesse caso apenas escreva a pergunta no chat e encerre o turno. O usuário sempre pode escolher "Outro" e escrever a própria resposta (a opção "Outro" é adicionada automaticamente: não a inclua). Ele não pode pular perguntas. Se ele cancelar, o resultado diz que não respondeu e o seu turno termina; não insista com o mesmo questionário. Campos opcionais por opção: icon (nome de ícone lucide em kebab-case como "database", um emoji, ou uma imagem pequena: URL http(s), caminho de arquivo dentro do diretório raiz ou "<svg…>" inline), description, image (imagem grande mostrada ao passar o mouse — URL, caminho ou "<svg…>") e help (texto de ajuda exibido em fonte monoespaçada, preservando espaços/ASCII art, ou uma imagem nas mesmas formas). Use imagens/ajuda só quando realmente ajudam a decidir.`,
    {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: AL.maxQuestions,
        description: `Perguntas (1 a ${AL.maxQuestions}), mostradas na ordem.`,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Pergunta (curta).' },
            description: { type: 'string', description: 'Contexto extra (opcional).' },
            multiple: {
              type: 'boolean',
              description: 'Permite marcar várias opções (padrão false = uma só).'
            },
            options: {
              type: 'array',
              minItems: 1,
              maxItems: AL.maxOptions,
              description: `1 a ${AL.maxOptions} opções (sem "Outro" — é adicionada automaticamente).`,
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Texto da opção.' },
                  icon: {
                    type: 'string',
                    description:
                      'Opcional: ícone lucide (kebab-case, ex. "database"), emoji, ou imagem pequena (URL http(s), caminho no diretório raiz ou "<svg…>").'
                  },
                  description: { type: 'string', description: 'Opcional: detalhe da opção.' },
                  image: {
                    type: 'string',
                    description:
                      'Opcional: imagem grande mostrada ao passar o mouse (URL http(s), caminho no diretório raiz ou "<svg…>").'
                  },
                  help: {
                    type: 'string',
                    description:
                      'Opcional: ajuda no botão "?" — texto (monoespaçado, preserva espaços) ou imagem (mesmas formas de image).'
                  }
                },
                required: ['title'],
                additionalProperties: false
              }
            }
          },
          required: ['title', 'options'],
          additionalProperties: false
        }
      }
    },
    ['questions']
  ),
  datetime: def(
    'datetime',
    `Data e hora atuais do aparelho que roda o chat, no fuso dele. Sem format: ISO 8601 com o deslocamento, o dia da semana e o fuso (IANA e UTC±hh:mm). Com format: códigos de strftime — ${DATETIME_CODES.join(' ')} (nomes de dia e mês em português; %Z = fuso IANA, %z = deslocamento, %s = segundos Unix).`,
    {
      format: {
        type: 'string',
        description: 'Opcional: formato com códigos de strftime (ex.: "%A, %d de %B de %Y, %H:%M").'
      }
    }
  ),
  weather: def(
    'weather',
    `Previsão do tempo pelo Open-Meteo (modelos dos serviços meteorológicos nacionais): o tempo agora, por dia (hoje e os seguintes, até ${WEATHER_LIMITS.daysMax}) e, se pedir, por hora (até ${WEATHER_LIMITS.hoursMax} h) — temperatura e sensação, condição, chuva (mm e chance), vento e rajadas, umidade, UV, nascer e pôr do sol. Onde: place (nome da cidade ou lugar; se for ambíguo, inclua o estado/país — "Springfield, Illinois", "Vila Madalena, São Paulo" — ou country), ou latitude + longitude; sem nenhum, a localização atual do aparelho quando ele a fornece (celular, com a aprovação de localização do usuário) — no computador, informe o lugar. Horários no fuso do lugar. A saída diz qual lugar foi usado e lista outros com o mesmo nome: se não era o certo, chame de novo com as coordenadas dele.`,
    {
      place: {
        type: 'string',
        description:
          'Cidade ou lugar (ex.: "Curitiba", "Lisboa, Portugal"). Omita para usar a localização atual (celular).'
      },
      country: {
        type: 'string',
        description: 'Opcional: código do país com 2 letras, para desambiguar place (ex.: "BR").'
      },
      latitude: { type: 'number', description: 'Em vez de place (com longitude).' },
      longitude: { type: 'number', description: 'Em vez de place (com latitude).' },
      days: {
        type: 'number',
        description: `Dias de previsão a partir de hoje (padrão ${WEATHER_LIMITS.daysDefault}, máximo ${WEATHER_LIMITS.daysMax}).`
      },
      hours: {
        type: 'number',
        description: `Opcional: previsão hora a hora a partir de agora (0 a ${WEATHER_LIMITS.hoursMax}; padrão 0 = nenhuma).`
      },
      past_days: {
        type: 'number',
        description: `Opcional: dias anteriores, em resumo diário (0 a ${WEATHER_LIMITS.pastDaysMax}).`
      }
    }
  ),
  schedule: def(
    'schedule',
    `Agenda algo para depois, enquanto o app estiver aberto: um lembrete (message) entregue a você no horário e/ou uma ferramenta (tool + args) executada no horário, com a saída entregue a você. Quando: at (data/hora local fixa) OU in (daqui a), e/ou every (repete a cada, mínimo ${SCHEDULE_LIMITS.minEveryMs / 60_000} min; sem at/in o 1º disparo é daqui a every; times limita as repetições). No horário chega uma mensagem "[Agendamento <id> disparou …]" e você continua a partir dela (se estiver ocupado, ela entra no próximo passo). Use para lembretes, checagens periódicas (ex.: shell_logs, shell com um teste rápido) e esperas longas — não fique em loop esperando. Cada agendamento tem um id: veja com schedule_list e pare com schedule_stop. Fechar o app cancela todos (você recebe um aviso com os ids). Criar pede aprovação do usuário; aprovado, cada disparo roda sem perguntar de novo. Não agendáveis: ask_user, subagentes, send_to_chat, present_file, gravar memória e as de agendamento.`,
    {
      message: {
        type: 'string',
        description:
          'Lembrete entregue a você no horário (o que fazer/verificar). Com tool, vai junto com a saída.'
      },
      tool: {
        type: 'string',
        description:
          'Opcional: ferramenta a rodar no horário (ex.: "shell", "shell_logs", "web_search").'
      },
      args: {
        type: 'object',
        description:
          'Argumentos da ferramenta, como numa chamada normal (ex.: {"command": "npm test"}).',
        additionalProperties: true
      },
      at: {
        type: 'string',
        description:
          'Horário fixo, no fuso do aparelho: "2026-11-15 18:30", "18:30" (a próxima vez que o relógio marcar) ou ISO com fuso.'
      },
      in: {
        type: 'string',
        description: 'Daqui a quanto tempo: "30s", "10m", "2h", "1h30m", "1d" (número = segundos).'
      },
      every: {
        type: 'string',
        description: `Repete a cada: "15m", "1h", "1d" (mínimo ${SCHEDULE_LIMITS.minEveryMs / 60_000} min).`
      },
      times: {
        type: 'integer',
        description: 'Com every: quantas execuções no total (padrão: até parar ou o app fechar).'
      },
      title: {
        type: 'string',
        description:
          'Opcional: nome curto para as listas (padrão: o início do lembrete ou a ferramenta).'
      }
    }
  ),
  schedule_list: def(
    'schedule_list',
    'Lista os agendamentos deste chat. Sem ids: só os ativos (o quê, repetição, próximo disparo, execuções) — encerrados e cancelados não aparecem. Com ids: os detalhes de cada um em qualquer estado, inclusive os cancelados quando o app fechou.',
    {
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Opcional: ids (ex.: ["sch-4f2kq"]) para ver os detalhes, mesmo encerrados.'
      }
    }
  ),
  schedule_stop: def(
    'schedule_stop',
    'Para agendamentos deste chat: não disparam mais (um disparo que já está rodando termina e é entregue).',
    {
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Ids dos agendamentos a parar (ex.: ["sch-4f2kq"]).'
      }
    },
    ['ids']
  ),
  ...MEMORY_TOOL_DEFINITIONS,
  ...SKILL_TOOL_DEFINITIONS,
  tool_search: def(
    'tool_search',
    'Devolve a definição completa (descrição e parâmetros) de ferramentas enviadas compactadas — só com o nome e uma descrição curta, sem os parâmetros. Leia uma ferramenta compactada com esta antes de usá-la; dá para pedir várias de uma vez.',
    {
      names: {
        type: 'array',
        items: { type: 'string' },
        description: 'Nomes das ferramentas (ex.: ["web_search", "datetime"]).'
      }
    },
    ['names']
  ),
  end_call: def(
    'end_call',
    'Encerra a chamada de voz em andamento (desliga). Use quando o usuário se despedir ("tchau", "até mais", "valeu, era isso") ou pedir para desligar/encerrar a chamada — depois de dizer uma despedida curta NESTE MESMO turno (ela termina de tocar antes de a chamada cair). Não use se ele só fez uma pausa, agradeceu no meio da conversa ou ainda espera algo de você. Depois desta ferramenta o seu turno termina.',
    {
      reason: {
        type: 'string',
        description: 'Opcional: motivo curto (ex.: "usuário se despediu").'
      }
    }
  )
}

/** Definição da tool `shell` com o shell detectado na descrição (null = genérica). */
export function shellToolDefinition(info: ShellInfoLite | null): ToolDefinition {
  const d = TOOL_DEFINITIONS.shell
  if (!info) return d
  return {
    ...d,
    function: { ...d.function, description: shellDescription(info) }
  }
}

/** Definição "como enviada" independente de provedores (shell com o shell detectado). */
export function currentToolDefinition(name: ToolName): ToolDefinition {
  return name === 'shell' ? shellToolDefinition(toolShellInfo()) : TOOL_DEFINITIONS[name]
}

/** Tools com o argumento `provider` (escolha entre os provedores configurados). */
const PROVIDER_ARG_TOOLS: ToolName[] = ['list_models', 'delegate_task']

/**
 * Definição enviada na request, ajustada aos provedores configurados: com um provedor só, o
 * argumento `provider` some (modelos fracos o preenchem com nomes inventados); com vários, ganha
 * `enum` com os nomes (quando únicos). As demais tools ficam iguais (mesmo objeto).
 */
export function toolDefinitionFor(name: ToolName, providerNames: string[]): ToolDefinition {
  const d = TOOL_DEFINITIONS[name]
  if (name === 'shell') return currentToolDefinition(name)
  if (!PROVIDER_ARG_TOOLS.includes(name)) return d
  const { provider, ...rest } = d.function.parameters.properties
  if (!provider) return d
  const names = [...new Set(providerNames)]
  const properties =
    providerNames.length <= 1
      ? rest
      : {
          ...d.function.parameters.properties,
          provider: names.length === providerNames.length ? { ...provider, enum: names } : provider
        }
  return {
    ...d,
    function: { ...d.function, parameters: { ...d.function.parameters, properties } }
  }
}

// ---------------- tool de leitura de arquivos ----------------

/**
 * Tool que lê arquivos para o modelo: a `read_file` do ClearChat ou, no motor Claude Code, a Read
 * nativa dele (a nossa sai da lista — engines/claudeCode.ts).
 */
export type FileReader = 'read_file' | 'Read'

/**
 * Texto do ClearChat (descrição de tool, orientação do prompt, aviso num resultado) com a tool de
 * leitura que o modelo tem. Só para texto do app — nunca para conteúdo (arquivo, página, saída de
 * comando), que pode falar de `read_file` por outro motivo.
 */
export function withFileReader(text: string, reader: FileReader = 'read_file'): string {
  return reader === 'read_file' ? text : text.replace(/\bread_file\b/g, reader)
}
