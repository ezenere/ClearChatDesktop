# DESIGN.md — design system do ClearChat Desktop

Referência visual: o app desktop do **OpenBot** (openbot.run). **Divergência intencional** (pedido do usuário, 2026-12-05): o padrão é violeta
(`#904fcc`; o azul da lista é `#1968da`, menos brilhante que o `#007cf7` do OpenBot) e o texto sobre a cor do tema é sempre branco (cores
claras fecham um pouco o tom do preenchimento para manter 3:1). O design system é **só visual**: mudar estilo nunca muda opções, textos, fluxos,
`data-testid` ou nomes acessíveis.

## 1. Princípios

1. **Hierarquia por superfície, não por borda.** Moldura (`frame`) < folha (`bg`) < superfície
   (`surface`) < elevado (`elevated`). Bordas existem, mas quase somem (8% do texto).
2. **Uma folha arredondada sobre a moldura.** A janela é a moldura escura. A faixa de 40 px do topo
   (logo, cabeçalho do chat, botões nativos) e a barra de chats à esquerda ficam na moldura — a cor
   do topo desce pela barra, como o rail do OpenBot. Conversa e painéis vivem numa folha única
   (raio 14) que começa à direita da barra e abaixo da faixa, com a curva no canto.
3. **Controles em pílula, conteúdo em raio 8–14.** Busca, botões do composer, chips e seletor de cor
   são pílulas; botões, campos e linhas têm raio 8; cards, menus, modais, composer e folha, 14.
4. **Ação neutra de alto contraste, cor do tema para estado.** Enviar/"novo" usam `action` (branco no
   escuro, quase preto no claro). A cor do tema (`accent`) marca seleção, foco de ação, switches
   ligados, links, o botão primário e os balões do usuário.
5. **Hover instantâneo, movimento nas entradas.** Troca de cor no hover não anima. O que anima:
   pressionar (escala .97), popovers (150 ms), modais (240 ms) e a troca de tema (1,2 s).
6. **Sem uppercase, sem gradiente, sem sombra decorativa.** Sombra só para separar camadas que
   flutuam (popover, modal, toast). No tema claro a separação vem do anel de 1 px.
7. **Densidade compacta.** Controles de 24/28/32/36 px, texto de 12–15 px, espaçamento em múltiplos de 4.

## 2. Tokens

Fonte única: `src/shared/appearance.ts` → `themeTokens()` gera as variáveis `--color-*`, que
`lib/theme.ts` aplica inline no `<html>`. Os valores do `@theme` em `src/renderer/src/styles.css` são o
padrão (escuro, violeta, neutro) usado até o JS aplicar a escolha. **Nunca use cor crua num componente**
(`#hex`, `rgb()`, `text-white`, `bg-black/40`, `text-emerald-400`…): use um token.

### 2.1 Cores (classes Tailwind)

| Token                            | Papel                                            | Escuro (padrão)                   | Claro (padrão)                    |
| -------------------------------- | ------------------------------------------------ | --------------------------------- | --------------------------------- |
| `frame`                          | moldura da janela, faixa de título               | `#0d0d0d`                         | `#e8e8eb`                         |
| `bg`                             | folha: lista, conversa, conteúdo, modais         | `#1a1a1a`                         | `#f5f5f6`                         |
| `surface`                        | cards, balão do assistente, item ativo, composer | `#212121`                         | `#ffffff`                         |
| `control`                        | campos e selects                                 | `#232323`                         | `#ffffff`                         |
| `elevated`                       | popovers, menus, toasts, tooltips                | `#242424`                         | `#ffffff`                         |
| `hover` / `active`               | estados (translúcidos: 6% / 10% do texto)        |                                   |                                   |
| `border` / `border-strong`       | 8% / 13% do texto                                |                                   |                                   |
| `fg`                             | texto principal                                  | `#ffffff`                         | `#141414`                         |
| `muted`                          | texto secundário (rótulos, botão ghost)          | `#c6c6c6`                         | —                                 |
| `subtle`                         | descrições, ícones, placeholders                 | `#979797`                         | `#6b6b70`                         |
| `faint`                          | horas, chevrons, decoração                       | `#727272`                         | —                                 |
| `accent`                         | cor do tema (preenchimento)                      | `#904fcc`                         |                                   |
| `accent-strong`                  | cor do tema como texto/ícone legível             | `#b474f4`                         | `#7d3bb7`                         |
| `accent-soft`                    | fundo suave da cor do tema (16% / 12%)           |                                   |                                   |
| `accent-hover`                   | hover do preenchimento                           |                                   |                                   |
| `on-accent`                      | texto/ícone sobre `accent`                       | `#ffffff`                         |                                   |
| `action` / `on-action`           | ação neutra (enviar, "novo")                     | `#f0f0f0` / `#141414`             | `#1c1c1e` / `#fff`                |
| `bubble` / `on-bubble`           | balão do usuário (Sólido/Suave/Clássico)         | = `accent`                        |                                   |
| `success` / `warning` / `danger` | estado (texto e ícone)                           | `#31cf76` / `#ff9412` / `#ff6069` | `#187a41` / `#9c5200` / `#c0141d` |
| `overlay`                        | véu atrás de modais                              | `rgb(0 0 0/.5)`                   | `rgb(20 20 20/.18)`               |

Regras: estado suave = `bg-success/12`, `bg-warning/15`, `bg-danger/15`, `bg-accent-soft`. Texto
sobre preenchimento colorido = `text-on-accent` (nunca `text-white`: em várias cores do tema o texto
legível é escuro). Bordas e hovers são translúcidos: funcionam sobre qualquer superfície, inclusive
dentro de balões coloridos.

### 2.2 Escalas

| Escala             | Valores (classe)                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Raio               | 4 `rounded` · 6 `rounded-md` · 8 `rounded-lg` · 12 `rounded-xl` · **14 `rounded-card`** · **22 `rounded-bubble`** · pílula `rounded-full`. Não use `rounded-2xl` (16): use `rounded-card`. |
| Altura de controle | 24 (`h-6`) · 28 (`h-7`) · 32 (`h-8`) · 36 (`h-9`)                                                                                                                                          |
| Texto              | 11 só em metadados mínimos · 12 · 13 (padrão de UI) · 14 (conteúdo, títulos de linha) · 15 (títulos de seção) · 16–18 (títulos de modal/página)                                            |
| Peso               | 400 corpo · 500 rótulos e nomes · 600 títulos                                                                                                                                              |
| Ícone              | 14 / 16 (padrão) / 20; traço 1.75 nos ícones de controle                                                                                                                                   |
| Sombra             | `shadow-popover` (anel 1 px + 0 12 32) · `shadow-modal`                                                                                                                                    |
| Fonte              | Inter Variable (UI) · JetBrains Mono (código)                                                                                                                                              |

### 2.3 Movimento

| O quê                         | Como                                                                  |
| ----------------------------- | --------------------------------------------------------------------- |
| Hover de cor                  | instantâneo                                                           |
| Pressionar                    | utilitário `press` (escala .97, 120 ms `--ease-out-strong`)           |
| Popover / menu / tooltip      | `animate-pop-in` (150 ms, `cubic-bezier(.16,1,.3,1)`, escala .95 → 1) |
| Modal                         | `animate-modal-in` (240 ms, sobe 8 px + escala .97)                   |
| Painel lateral / visualizador | `.panel-in` (shell.css: 200 ms, entra de 12 px à direita com fade)    |
| Toast                         | `animate-slide-up` (240 ms)                                           |
| Troca de tema                 | sweep de 1,2 s (§3.3)                                                 |

`prefers-reduced-motion` zera animações e transições (base do `styles.css`).

## 3. Temas (Configurações → Aparência)

### 3.1 O que o usuário escolhe

Setting `appearance` (local do dispositivo, **não sincroniza**: fora de `SETTING_IDS`):

- **Tema**: Sistema · Claro · Escuro (`mode`; "Sistema" segue `prefers-color-scheme` ao vivo).
- **Cor do tema**: uma volta pela roda de cores, Vermelho → Rosa, mais Grafite (sem matiz: o destaque
  é a cor do texto). Padrão Violeta `#904fcc` (escuro + violeta, pedido do usuário 2026-12-05). Todas as cores no mesmo nível de escuro do azul (texto branco ≥ 5:1). Os ids são gravados como escritos: acrescente cores,
  nunca renomeie.
- **Fundo tingido**: moldura, folha e superfícies com croma baixo do matiz do tema (OKLCH, mesma
  luminosidade dos neutros).
- **Seus balões**: Sólido (cor do tema cheia) · Suave (tom da cor sobre a superfície) · Clássico (cinza).

### 3.2 Como a paleta vira tokens

`themePalette(appearance, scheme)` parte dos neutros do OpenBot (escuro/claro) e calcula:
`accentText` com luminosidade OKLCH ≥ 0,68 no escuro e ≤ 0,50 no claro (legível sobre a folha), o
preenchimento `accent` com o tom fechado até o branco ter ≥ 3:1 (`fillForWhite`), `onAccent` sempre
branco (no Grafite, a cor da folha) e a tinta opcional. `themeTokens()` deriva estados translúcidos, sombras e o
balão. `windowColors()` dá o fundo da janela e a cor dos botões nativos.

### 3.3 Aplicação e troca

- **Primeiro paint**: `main.tsx` aplica o espelho em `localStorage` antes de renderizar; o main cria a
  janela já com as cores da aparência gravada (`main/windowTheme.ts`).
- **Boot**: o `App` aplica o valor do banco sem animação. Trocas depois usam o **sweep**: View
  Transition do tipo `theme-sweep`; a imagem nova é revelada por uma frente curva (máscara radial)
  em 1,2 s com cosseno, de cima para baixo indo ao claro e de baixo para cima indo ao escuro, com uma
  faixa iridescente na frente. Sem suporte, com aba oculta ou com movimento reduzido: troca na hora.
- **Barra de título nativa**: `api.app.setWindowTheme({ background, symbol })` → `setTitleBarOverlay`
  - `setBackgroundColor` (Windows/Linux).
- O realce de sintaxe tem paleta própria por esquema (`styles/code.css`: GitHub Dark / GitHub Light).

## 4. Shell

- `.app-shell` (styles/shell.css): `padding: 0 4px 4px`; o fundo da folha é o `::before` (inset
  `40px 4px 4px var(--sheet-left)`, `rounded-card`, fundo `bg`, atrás de tudo) e a **borda é o
  `::after`, por cima do conteúdo** (anel 1 px `border`, `pointer-events: none`): nada que rola cobre
  o pixel da borda. `--sheet-left` = onde a folha começa (App: largura da barra + 4; sem barra: 4).
  **Filhos são transparentes** sobre a folha; o que precisar de fundo opaco junto às bordas arredonda
  os cantos correspondentes.
- **Esmaecimento de rolagem** (`scroll-fade-top`, scroll-edges do OpenBot): área que rola encostada
  numa borda (conversa, Novo chat, lista de chats, árvore de arquivos) esmaece o conteúdo nos 24 px de
  cima, ligado à rolagem (0 px no início da lista → 24 px depois de rolar 24 px).
- **Faixa de título** (40 px, `h-titlebar`, `drag`): transparente sobre a moldura. Itens interativos
  `no-drag`. À direita, `overlay-spacer` reserva os botões nativos.
- **Sidebar** (248 px): na moldura (sem fundo próprio, sem divisor — a borda da folha separa).
  Botão "Novo chat": pílula de 32 px (`bg-surface`, hover `bg-active`). Rótulo de grupo ("Chats"):
  13 px 400 `text-subtle`, sem uppercase. Linha de chat: 36 px, raio 8, 14 px `text-fg`, hover
  `bg-hover`, selecionada `bg-surface`; hora 12 px `text-faint`; ações aparecem no hover.
- **Cabeçalho do chat**: título 14 px 500; botões de ícone 28 px raio 8 (`text-subtle`, hover
  `bg-hover text-fg`, aberto `bg-active`); chips de estado em pílula de 24–28 px com fundo suave.
- **Painéis** (arquivos, visualizador): sem fundo próprio; divisor de 1 px `border`; cabeçalhos de
  40 px com abas/ícones de 28 px raio 8.

## 5. Componentes

| Componente                                                   | Especificação                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button`                                                     | raio 8, 500, `press`; sm 28 / md 32 / lg 36. primary `bg-accent text-on-accent` (hover `accent-hover`); secondary `bg-hover` (hover `bg-active`); ghost `text-muted` (hover `bg-hover text-fg`); danger `bg-danger/15 text-danger`; warning idem com `warning`. Desabilitado: opacidade .42.  |
| `IconButton`                                                 | 24/28/32, raio 8, `text-subtle`, hover `bg-hover text-fg`, ativo `bg-active text-fg`; `tone="danger"` = hover vermelho (destrutivo).                                                                                                                                                          |
| Campo (`field`)                                              | raio 8, `border-border-strong`, `bg-control`, 13 px, foco = borda `subtle` (sem halo).                                                                                                                                                                                                        |
| `Select`                                                     | gatilho = `field` com chevron 16 px; menu = popover; item 32 px raio 8; selecionado com ✓ à direita em `text-fg`.                                                                                                                                                                             |
| `Switch`                                                     | 36×20 (thumb 16) · sm 28×16; desligado `bg-active` + anel `border-strong`, thumb `fg`; ligado `bg-accent`, thumb `on-accent`.                                                                                                                                                                 |
| Popover / menu                                               | `rounded-xl`, `bg-elevated/90` + `backdrop-blur-2xl`, `shadow-popover`, padding 6, itens 32 px raio 8, hover `bg-hover`, separador 1 px `border` sangrando até a borda.                                                                                                                       |
| `Modal`                                                      | `rounded-card`, fundo `bg`, `shadow-modal`, véu `bg-overlay` + blur 4 px; título 16 px 600; rodapé com divisor `border`.                                                                                                                                                                      |
| Tooltip                                                      | raio 6, `bg-elevated/90` + blur, 12 px 500; ajuda (?) em card `rounded-card` 12,5 px; o mesmo card com (i) (`HelpTip icon="info"`) para o estado de algo, ex.: a herança da persona em Configurações do chat › Geral.                                                                         |
| Toast                                                        | `rounded-card`, `bg-elevated`, `shadow-popover`, 13 px; erro com anel `danger`.                                                                                                                                                                                                               |
| `Chip`                                                       | pílula, fundo suave do tom (`bg-hover`, `bg-success/12`…), 10,5 px 500, sem borda.                                                                                                                                                                                                            |
| `Kbd`                                                        | 18 px, raio 4, `bg-hover`, sem borda; só em listas de atalhos.                                                                                                                                                                                                                                |
| Card agrupado (`group-card`, `SettingsGroup`/`SettingsRow`)  | borda 1 px `border`, `rounded-card`, sem fundo; linhas ≥ 48 px, padding 10×16, título 14 px `fg`, descrição 13 px `subtle`, divisor recuado 16 px.                                                                                                                                            |
| `card` (utilitário)                                          | `rounded-card bg-surface`, sem borda: item/bloco que é sozinho um bloco. Lista de N itens = um `group-card` com uma linha por item, nunca N cards empilhados.                                                                                                                                 |
| Campo dentro de card                                         | automático (styles.css): dentro de `group-card`, `settings-row`, `card`, `chat-step` ou `stack-card` o `field` fica sem borda, fundo `hover`; a borda volta no foco.                                                                                                                          |
| Segmentado (`.seg` + `.seg-item`)                            | trilho `bg-hover` raio 8 padding 2; item 28 px raio 6, 13 px 500 `muted`; selecionado (`aria-pressed`/`aria-checked`/`aria-selected`/`data-selected="true"`) `bg-active text-fg` (claro: `surface` + sombra leve). Sem borda. `.seg-stretch` = itens dividem a largura. Um desenho só no app. |
| Alerta (`.alert` + `.alert-{accent,warning,danger,success}`) | raio 12, padding 12×16, 13 px, ícone 16 na cor do tom como 1º filho, fundo do tom a 12%, **sem borda**. Substitui faixas coloridas de largura total e caixas de aviso com anel.                                                                                                               |
| Tile de ícone (`.icon-tile`)                                 | 32 px raio 8 (`data-size="lg"`: 36 px raio 12), `bg-hover`, ícone 16 `subtle`, sem borda.                                                                                                                                                                                                     |
| Checkbox / rádio (`.check-box`, `.radio-dot`)                | indicador de 16 px dentro do próprio botão/label (`data-checked="true"`): caixa raio 4 / círculo, anel `border-strong`; marcado = `accent` com ✓ / miolo `on-accent`.                                                                                                                         |
| Slider (`input[type=range]`, styles.css)                     | sem a trilha nativa (que tinha borda cinza no escuro): trilha 4 px pílula `active`, preenchida até o valor com `accent-strong` (`rangeFill` em `lib/format.ts` põe `--range-fill`); bolinha 12 branca com sombra leve, anel `hover` no hover e anel do tema no foco.                          |
| Confirmação destrutiva                                       | uma forma só: inline = texto 13 px `muted` "Apagar …?" + `Button sm ghost` "Cancelar" + `Button sm danger` "Apagar" (à direita, gap 6); em menu = item "Apagar" `text-danger`. Nunca bloco vermelho preenchido.                                                                               |
| Selos e metadados                                            | sempre `<Chip>` (pílula); nada de selo retangular feito à mão nem chip mono com borda. Metadado sem estado = texto 12 px `subtle` com " · ". Mono só no que o usuário copia (caminho, comando, id).                                                                                           |
| Atalho de teclado                                            | no tooltip do botão (`shortcut`), ou texto 12 px `faint` "Ctrl+Enter" sem caixa. `Kbd` só em listas de atalhos.                                                                                                                                                                               |

## 6. Chat

- **Mensagens**: 12 px entre mensagens. Texto 14 px, entrelinha 1,65, `letter-spacing: -0.15px`.
- **Balão do usuário**: à direita, `rounded-bubble`, `bg-bubble text-on-bubble`, padding 8×12,
  largura máx. `min(92%, max(420px, 50%), 800px)`. Dentro do balão os tokens de texto/borda são
  re-mapeados para a cor do texto do balão (links, código e metadados continuam legíveis no Sólido).
- **Assistente**: **sem balão** — o texto vai direto na folha, na largura toda da coluna (divergência
  intencional do OpenBot, pedido do usuário 2026-12-05). `.assistant-bubble` só marca o texto da
  resposta (voz, conversa remota). Só o usuário tem balão.
- **Passos (ferramentas, raciocínio, subagentes, memória, skills, agendamentos, extração)**: cada
  chamada continua sendo um passo próprio (mesmo expandir/recolher, mesmos testids), mas **sem caixa**:
  linha de cabeçalho de 28 px (chevron 12 que gira 90°, ícone 14 `subtle`, nome 13 px 500 `fg`,
  resumo 13 px `subtle`/mono só no comando, estado à direita 12 px), hover `bg-hover` raio 8. Corpo
  expandido recuado (`ml-[13px] pl-3`) com uma linha de 1 px `border` à esquerda; argumentos e saída
  em bloco `rounded-lg bg-control` **sem borda** (mono 12/18, `max-h` 220, rola); rótulos 12 px
  `subtle`; nada de divisores internos. Só o passo que **pede algo** (aprovação, pergunta) tem
  moldura: `.chat-step-warning` (fundo `warning` 8% + anel 30%), e dentro dela o conteúdo também
  não repete bordas.
- **Trilho do agente** (pedido do usuário 2026-12-06; regras puras em `lib/rail.ts` — o celular usa
  o mesmo arquivo, vendorado —, desenho em `RailItem`/`CallFoot` do `MessageList.tsx` e `.ri*` em
  `styles/chat.css`). Cada resposta do agente é uma **chamada** ao modelo (raciocínio · texto · tools,
  nessa ordem, cada parte opcional); as chamadas seguidas de um turno formam um **trecho** (uma
  chamada sem tools, ou qualquer outra coisa na conversa — mensagem sua, cartão, erro —, fecha o
  trecho).
  - **Bolinha** (7 px) **cheia** no raciocínio e nas tools; **toda chamada começa numa bolinha**: a
    que começa com a fala (texto ou arquivos, sem raciocínio) ganha uma bolinha **vazada** nesse
    primeiro bloco — inclusive a resposta final (contorno 1,5 px `faint`, miolo `bg`; centrada na 1ª
    linha do texto ou do 1º arquivo). Tudo isso só quando o trecho tem alguma tool (raciocínio +
    resposta, sem tool nenhuma, fica sem trilho). O resto do texto e dos arquivos não tem bolinha.
  - **Linha** (1 px `border-strong`) da **primeira à última bolinha** do trecho: o texto e os arquivos
    entre elas ficam com a linha ao lado; o que vem depois da última — o resto da **resposta
    final** — fica sem linha. A linha e o tracejado só descem da última tool quando já há algo
    abaixo dela: rodando, sem a próxima chamada ainda, a faixa (hora) aparece sem linha nem tracejado.
  - **Faixa entre chamadas** (`.ri-gap`, `data-testid="call-gap"`): depois de cada chamada que não
    fecha o trecho, as **informações dela** (modelo · tokens · cache · custo · tempo · envio das tools ·
    juiz) e as opções (‹ i/n ›, (i), Copiar o texto, Editar, Apagar, Regenerar quando der) no hover
    **da faixa**, e a **hora sempre** à direita; tracejada (traço 3 px `border-strong` — a cor da linha —, espaço 3) quando a
    linha passa por ali; 6 px em cima e embaixo. A **última chamada** do trecho tem o rodapé de
    sempre (`call-foot`: as mesmas informações e opções, no hover da resposta inteira, hora sempre).
    O passo aberto mostra só argumentos e resultado (cada um com o próprio Copiar).
  - **Coluna**: o texto, os arquivos, as notas, o erro, as informações da chamada e a resposta final
    começam na **coluna do ícone do passo** (o cabeçalho do passo e o do raciocínio têm 8 px de recuo
    antes do ícone — o hover deles começa 8 px antes); a coluna do trilho (20 px; bolinha e linha no
    centro) fica **pendurada na margem esquerda** (`.ri`: `margin-left: -20px; padding-left: 20px`),
    que por isso é mais larga: 40 px (coluna estreita, 28). Centro da bolinha a 14 px do topo do bloco
    (a linha de 28 px do cabeçalho do passo); 4 px entre blocos com bolinha; arquivos, notas e erro
    com 4 px em cima e embaixo, sem margem própria (ela colapsaria para fora do bloco e cortaria a
    linha); o 1º bloco de um trecho, sem linha chegando, respira 6 px (padding da chamada).
  - **Cor da bolinha**: raciocínio `faint`, rodando `accent-strong` pulsando **pela cor** (sólida — a
    linha nunca aparece por trás dela), ok `success`, erro/negada `danger`, pedindo algo `warning`. A
    bolinha diz o estado: à direita do cabeçalho da tool não há ✓/✗ nem estimativa de tokens — só o
    que está acontecendo ou pede algo (gerando, Smart-Approve, executando: ícone + spinner; aguardando
    aprovação/resposta, negada, interrompida: ícone + texto) e, no hover, o diretório do shell. Numa
    chamada aprovada a própria bolinha abre os **detalhes da aprovação** (hover/foco; clique fixa; anel
    `active` no hover, cursor de ajuda) — a bolinha da tool é do card (`StepDot` no `ToolCard`, posição
    absoluta na coluna do trilho). Sem chevron no passo (bolinha + ícone; o hover indica que abre); o
    corpo aberto perde a linha lateral própria (a do trilho segue ao lado dele).
- **Hora sempre; informações e opções no hover** (pedido do usuário 2026-12-06): a hora das
  mensagens (suas, das faixas entre chamadas e das respostas finais) fica sempre à direita
  (`MsgTime`, 12 px `faint`); o rodapé de uso, as ações e o ‹ i/n › aparecem só com o mouse sobre a
  mensagem (ou sobre a faixa, entre chamadas) ou o foco nela (`meta-reveal` dentro de `group/msg`;
  `.step-meta` — diretório do shell — dentro de `.chat-step`). O espaço fica reservado — nada pula.
- **Separador de dia**: 13 px `text-subtle`, centralizado, sem linhas laterais.
- **Troca de modelo/provedor** (pedido do usuário 2026-12-07; `ModelSwitch` no `MessageList.tsx`,
  regra `modelSwitchIds` em `@shared/models`): marcador de sistema (`.chat-marker`) antes da 1ª
  resposta do modelo/provedor novo — ícone `ArrowRightLeft` 14 + "Agora: **<modelo>** · <provedor>"
  (13 px `subtle`, o nome do modelo 500 `muted`; o id completo na dica, mono). Fica dentro da linha da
  resposta (como o do dia) e fecha o trecho do trilho — a linha nunca passa por cima dele.
- **Resposta interrompida**: "× Interrompida pelo usuário" (12 px `subtle`) depois do texto; no
  marcador da parada antes do texto (`kind: 'interrupt-notice'`), só o raciocínio e a marca — nunca
  o `content`. Dica com o aviso exato que vai ao modelo.
- **Código**: **nunca moldura dentro de moldura.** Dentro de um balão o bloco não tem borda nem
  raio próprios: vira uma faixa de ponta a ponta do balão, um tom mais fundo (`bg` 60% sobre
  `surface`), com o cabeçalho (linguagem em pílula · Copiar) e o código alinhados ao texto; o
  primeiro/último encosta no topo/fundo e herda os cantos; mensagem que é só código = o próprio
  balão (um tom só). Na folha (resposta do assistente): bloco de um tom só — `surface`, raio 12, sem
  borda; dentro de passo/pilha: `control`. Corpo mono
  12,5/19. Inline: raio 4, fundo `hover`, sem borda. A mesma regra vale para qualquer caixa
  dentro de card/passo: o conteúdo interno usa só um tom de fundo, sem segunda borda.
- **Tabela**: raio 8; cabeçalho `bg-hover` 500 `text-muted`; linhas internas `border`. Fora de
  balão, anel `border-strong`; dentro do balão, sem anel (só as linhas internas).
- **Composer**: `rounded-card`, `border-border-strong`, `bg-surface`, padding 10; foco = borda
  `subtle`. Botões de 28 px em pílula (`bg-hover text-subtle`, hover `bg-active text-fg`). **Enviar**:
  pílula de 28 px `bg-action text-on-action`; desabilitado `bg-hover text-faint`. Fila e avisos acima
  do campo em cards `rounded-card` `bg-surface`.
- **Aprovações**: `.chat-step-warning`. **As quatro decisões continuam visíveis** (mesmas opções,
  mesmos nomes acessíveis), com pesos diferentes: "Sim" `Button sm primary`; "Sim + whitelist" e
  "Não" `Button sm secondary`; "Não + blacklist" `Button sm ghost` com texto `danger` (nunca bloco
  vermelho). Linhas de sub-comando sem anel: comando mono 12,5 numa linha de 36 px com divisor
  recuado (ou só espaçamento); a linha "leitura (sempre liberada)" = texto `success` 12 px, sem caixa.
- **Pergunta do agente**: card `rounded-card bg-surface` (sem anel), título 14 px 600, opções como
  linhas de 2 níveis (título 14 + descrição 13 `subtle`) com `.radio-dot`/`.check-box`, hover
  `bg-hover` raio 10, marcada `bg-accent-soft`.
- **Marcadores de sistema** (chamada, compactação, agendamento): centralizados, 13 px `subtle`,
  pílula `bg-hover` opcional, **sem linhas laterais nem degradê**.
- **Pilha acima do composer** (fila, avisos, aprovação na faixa): `stack-card`; avisos de erro =
  `.alert-*`.

## 7. Configurações (modal)

- Modal 1040 × `min(800px, 84vh)`, `rounded-card`, fundo `bg`.
- **Navegação** (200 px): busca em pílula de 32 px (`bg-surface`); rótulo de grupo 12,5 px 500
  `text-subtle`; item 32 px raio 8, 14 px `text-muted`, ícone 16 `text-subtle`; hover `bg-hover`;
  atual `bg-active text-fg`.
- **Página**: título 20 px 600; título de seção (`PageSection`) 15 px 600; seções separadas por 24 px.
- **Listas de subpáginas** (`PageLinks`): card agrupado, linha ≥ 48 px, título 14 px, descrição
  13 px `subtle`, resumo 12,5 px `faint` (alterado: `accent-strong`), chevron `faint`.
- **Opções simples** (switch, select, número): sempre `SettingsGroup` + `SettingsRow` (48 px, título
  14, descrição 13 `subtle`, controle à direita: select 168–220 px, número 96 px). Exemplo:
  `AppearanceSettings.tsx`. `ToggleRow` solto na página não existe mais: vira linha de card agrupado.
  Rótulo acima do campo só para texto longo (prompt, JSON, chave).
- **Listas de entidades** (provedores, personas, conectores, coleções, buscadores, motores): um
  `group-card` com uma linha por item (tile 32 `icon-tile`, título 14/500, descrição 13 `subtle`,
  ações `IconButton sm` no hover, chevron `faint` quando abre). Estado vazio = linha 13 px `subtle`
  dentro do card. **Adicionar** = `Button sm secondary` com `+` no cabeçalho da seção/página; nada de
  botão tracejado (tracejado só em zona de soltar arquivo).
- **Cromo**: um cabeçalho por página (o breadcrumb, ancestrais clicáveis); nada de título repetido no
  corpo nem barra extra; no máximo uma barra fixa embaixo (a de salvar: 60 px, `border-t`, primário
  à direita).

## 8. Checklist de uma tela nova

1. Só tokens (`bg-*`, `text-*`, `border-*`); nada de cor crua nem paleta do Tailwind.
2. Funciona no claro e no escuro, e com uma cor de tema de texto escuro (Amarelo, Verde).
3. Raios e alturas da escala; pílula só em controles.
4. Texto sobre preenchimento colorido = `on-accent` / `on-bubble` / `on-action` (sobre a cor do tema é
   sempre branco; a paleta fecha o tom das cores claras para manter 3:1).
5. Hover instantâneo; `press` nos botões; entradas com as animações da §2.3.
6. Screenshots do mock (`VITE_CLEAR_MOCK=1`) nos dois esquemas antes de dar por pronto.
