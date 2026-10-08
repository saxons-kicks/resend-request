# Captura retroativa via webRequest no service worker e filtros refeitos da sidebar

A extensão passa a capturar o tráfego de rede no service worker via `chrome.webRequest`, de forma independente do DevTools, mantendo um buffer por aba (até 500 entradas) persistido em `chrome.storage.session`. Ao abrir, o painel pede esse histórico ao SW e faz merge/dedupe com a captura via HAR (`onRequestFinished`/`getHAR`), preferindo os dados do HAR. Com isso a lista aparece sem F5, respondendo à reclamação central do usuário ("o getHAR vem vazio, tenho que dar F5"). Em paralelo, o bloco de filtros da sidebar foi reescrito: busca multi-termo com exclusão por `-termo`, chips de método, "Somente XHR/Fetch" ligado por padrão (corta ruído como `primeicons.woff2`), chips de status e contador.

Watch for: a captura retroativa só cobre tráfego que ocorre depois que os listeners de webRequest do SW ficam ativos; o buffer de 500/aba descarta o mais antigo e `storage.session` some ao fechar o navegador (confirmed, limite de plataforma documentado). O dedupe por timestamp arredondado ao segundo pode duplicar uma mesma requisição que caia em segundos adjacentes nas duas fontes (possible). Quando `inspectedWindow.tabId` é indisponível (`null`), o painel aceita pushes de qualquer aba (possible, caso degenerado).

**Verdict**: APPROVED

## High-level view

A captura ganhou uma segunda fonte no service worker. Os listeners `onBeforeRequest`/`onSendHeaders`/`onCompleted`/`onErrorOccurred` são registrados no topo do SW, então o Chrome religa o worker ocioso quando chega tráfego — é isso que permite popular a lista antes de o painel abrir, sem depender do HAR. O requestBody vem como raw/formData e pode ser menos completo que o HAR, o que justifica o merge do lado do painel.

O painel unifica HAR e webRequest por uma função `upsert` com chave `method+url+segundo`. HAR é tratado como fonte de maior fidelidade (sobrescreve headers/body); o webRequest só preenche buracos e completa `statusCode`/`type`. O modelo de cada linha passou a carregar `type` e `statusCode`, que são exatamente os campos que os filtros do FEAT-002 consomem.

O protocolo novo (`resend-get-captured`, `resend-captured-push`, shape de `entry`) vive em `shared/messaging.js` como fonte única, com os mesmos nomes dos dois lados, e o padrão IIFE/`globalThis` idempotente foi preservado — nada é declarado no escopo global, o que mantém o `importScripts` do SW seguro contra colisões. O manifest ganhou só `webRequest` (sem `webRequestBlocking`, proibido em MV3).

Os filtros trocaram o `state.filter` string por `state.filters` com `text/methods/onlyXhr/statusClasses`, com `onlyXhr` iniciando `true`. A busca é AND multi-termo com `-exclusão` contra url+path+método+status, os chips de método são derivados do que está presente, e o contador mostra "N requisições (M filtradas)". O tema escuro é reusado via as variáveis de `:root`. O fluxo de reenvio (`handleResend`, DNR, `credentials:"include"`) e a captura via `onRequestFinished` ficaram intactos — a mudança é aditiva.

<details>
<summary>Issues (3)</summary>

1. **Dedupe em borda de segundo** — `dedupeKey` arredonda o timestamp ao segundo; a mesma requisição vista por HAR e webRequest em segundos adjacentes gera duas linhas. Segue o shape pedido na tarefa; aceitável, mas vale documentar como limitação conhecida.
2. **Push aceito de qualquer aba quando tabId é null** — se `chrome.devtools.inspectedWindow.tabId` for indisponível, o guard de `inspectedTabId != null` é pulado e o painel ingere pushes de outras abas. Considerar ignorar pushes quando `inspectedTabId` for null.
3. **README não cobre a nova arquitetura de captura** — a seção "Como funciona" e a tabela de estrutura ainda descrevem `background.js` só como DNR/fetch; não mencionam a captura retroativa via webRequest nem o buffer em `storage.session`. Atualizar para refletir a nova fonte.

</details>

<details>
<summary>Details</summary>

### Captura retroativa no SW e por que resolve o "F5"

O ponto central da reclamação é que o HAR do DevTools só enxerga tráfego posterior à abertura do painel. A solução correta a nível de plataforma é observar a rede fora do DevTools, e é o que `background.js` faz: `onBeforeRequest` (com `extraInfoSpec ['requestBody']`), `onSendHeaders` (`['requestHeaders','extraHeaders']`), `onCompleted` e `onErrorOccurred`, todos com filtro `{urls:['<all_urls>']}`, registrados sincronamente no topo do script. Em MV3 isso é o que importa: listeners de evento registrados no top-level permitem ao Chrome religar o SW ocioso quando um request casa, de modo que o buffer se enche mesmo antes de o painel existir.

```
página  ──tráfego──►  webRequest (SW)  ──push──►  painel (tempo real)
                           │
                           ▼
                   capturedByTab (Map, 500/aba)
                           │
                  storage.session (sobrevive ao SW ocioso)
                           ▲
                           └── get-captured (painel ao abrir)
```

Nenhum `requestBody` exige `webRequestBlocking` — só a observação assíncrona — então o manifest fica correto com `webRequest` apenas. O `tabId < 0` é descartado em todos os handlers, o que exclui o próprio fetch do SW do buffer.

Limite real a ter em mente: tráfego que ocorre antes de os listeners ficarem ativos pela primeira vez (ex.: logo após carregar a extensão, com o SW nunca aceso) não entra no buffer. Depois de instalado, o primeiro request casado acorda o SW. É o melhor que a plataforma permite e está documentado em pt-BR no código.

### Persistência throttled e reidratação

`capturedByTab` é persistido em `chrome.storage.session` sob `capturedByTab`, com throttle de ~1x/segundo e flush forçado em `onCompleted`. Na inicialização o Map é reidratado do storage. Falhas de cota/escrita caem em `console.warn` e o buffer segue em memória — o comportamento é fail-soft, sem perder a sessão corrente. `storage.session` fica só na memória do navegador e some ao fechar, o que é o escopo pretendido.

### Merge/dedupe HAR x webRequest

`upsert(incoming, source)` é o ponto único por onde entram as duas fontes. A chave é `method + '\n' + url + '\n' + Math.round(timeStamp/1000)`. Com `source === 'har'`, headers e body do HAR sobrescrevem (maior fidelidade); com `webRequest`, só preenche quando o campo está vazio. `statusCode`/`type` são completados por qualquer fonte quando faltarem.

O ponto frágil é a chave de tempo: HAR (`Date.parse(startedDateTime)`) e webRequest (`details.timeStamp`) são ambos epoch ms, o que é consistente, mas o arredondamento ao segundo pode cair em segundos distintos para a mesma requisição (ex.: 1499ms vs 1501ms), gerando duas linhas em vez de uma. É o shape pedido pela tarefa, então não é regressão, mas é a limitação de dedupe mais provável de aparecer na prática.

### Protocolo em fonte única e IIFE idempotente

`shared/messaging.js` ganhou `RESEND_GET_CAPTURED_TYPE` e `RESEND_CAPTURED_PUSH_TYPE` como chaves do objeto exposto em `globalThis.ResendMessaging`, com o shape de `entry` documentado em pt-BR e idêntico nos dois lados. Nada é declarado no escopo global (sem `const`/`function` no topo), o guard `if (global.ResendMessaging) return;` mantém a idempotência — essencial porque `importScripts` concatena no mesmo escopo do SW. O painel lê os tipos com fallback tolerante a `undefined`, então a captura não fica refém da ordem de carregamento dos módulos.

### Filtros refeitos

`state.filters = { text, methods:Set, onlyXhr:true, statusClasses:Set }` substitui a string antiga. `matchesFilter` aplica, em ordem, onlyXhr → métodos → status → busca textual. A busca divide por espaços: `-termo` exclui, os demais são AND, comparados case-insensitive contra `url + path + método + statusCode`. Os chips de método são derivados dos métodos presentes; o input tem debounce de ~150ms; "Limpar filtros" reseta tudo e devolve `onlyXhr` a `true`, refletindo nos controles. O contador "N requisições (M filtradas)" distingue total de visível.

"Somente XHR/Fetch" ligado por padrão trata `type` ausente como não-API, filtrando-o — é o comportamento que corta assets como `primeicons.woff2` que o usuário viu vazar. Entradas do webRequest trazem `type` do resourceType, e as do HAR trazem `_resourceType`, então o filtro funciona nas duas fontes.

### Tema e diagnóstico no console

O CSS novo (`.filters`, `.chips`, `.chip.active`, `.toggle`, `.filters-footer`, `.request-count`) reusa só as variáveis de `:root`, sem cores soltas, mantendo o visual DevTools. Os `console.info` adicionados no registro do listener, em `onRequestFinished` e no resultado do `getHAR` respondem à queixa de "nada no console" — lembrando que esses logs saem no console do próprio painel de DevTools (inspecionar o painel), não no console da página.

</details>

<details>
<summary>Mapa de arquivos</summary>

- `manifest.json` — adiciona `webRequest` às permissions (sem `webRequestBlocking`).
- `background.js` — captura via webRequest, buffer por aba, persistência em storage.session, novo handler de get-captured; handleResend/DNR intactos.
- `shared/messaging.js` — dois novos tipos de mensagem e shape de `entry`, dentro da IIFE idempotente.
- `panel.js` — consumo do histórico do SW, push em tempo real, upsert/dedupe, modelo com type/statusCode, filtros refeitos.
- `panel.html` — bloco de filtros (filterInput, methodChips, onlyXhrToggle, statusChips, clearFiltersBtn, requestCount).
- `panel.css` — estilos dos filtros reusando `:root`.
- `README.md` — seção de filtros em pt-BR (não cobre ainda a nova captura via webRequest).

Diff completo: `git diff c449a7e`.

</details>
