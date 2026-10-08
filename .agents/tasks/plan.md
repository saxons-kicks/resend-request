# Implementation Plan — Captura retroativa (sem F5) + filtros muito melhores

Objetivo: (1) fazer as requisicoes aparecerem assim que o painel abre, sem precisar dar F5,
capturando em background via `chrome.webRequest` no service worker (independente do DevTools) e
fazendo merge/dedupe com a captura via HAR existente; (2) refazer a UI de filtros da sidebar com
busca textual melhor, chips de metodo, filtro por tipo de recurso (XHR/Fetch ligado por padrao),
filtro por status e contadores.

NAO usar worktree — trabalhar direto em `c:\projetos\fork\resend-request`.

## Decisoes de design (tomadas aqui, com justificativa)

- **Captura em background via `chrome.webRequest` no service worker.** A API
  `chrome.devtools.network` so enxerga requisicoes que ocorrem com o DevTools ABERTO e `getHAR`
  nao recupera o trafego anterior — e limitacao da plataforma, nao bug. A unica forma de ter o
  historico ao abrir o painel e capturar no SW com `chrome.webRequest`, que roda independente do
  DevTools. Documentar esse limite no codigo e no README (nao tentar contornar de outra forma).
- **Dois listeners de webRequest + um de status.** `onBeforeRequest` (extraInfoSpec
  `["requestBody"]`) para capturar metodo/url/tipo e o corpo cru; `onSendHeaders` (extraInfoSpec
  `["requestHeaders","extraHeaders"]`) para capturar os request headers, inclusive restritos;
  `onCompleted`/`onErrorOccurred` para gravar `statusCode`. Chave de correlacao entre os tres: o
  `requestId` que o Chrome fornece em todos eles.
- **Buffer por aba, limitado.** No SW, `Map<tabId, Array<entry>>` com no maximo 500 entradas por
  aba (descarta as mais antigas) para nao vazar memoria. `entry` =
  `{requestId, tabId, method, url, type, requestHeaders:[{name,value}], bodyText, timeStamp, statusCode}`.
  Requisicoes sem aba (`tabId < 0`, ex. o proprio fetch do SW) sao ignoradas.
- **Persistencia em `chrome.storage.session` (throttled).** O SW MV3 e encerrado quando ocioso e
  perderia o buffer em memoria. `chrome.storage.session` nao persiste em disco, some ao fechar o
  navegador e ja esta coberto pela permissao `storage`. Grava o buffer de forma throttled
  (ex. no maximo 1x/segundo e no `onCompleted`) sob a chave `"capturedByTab"`; na inicializacao
  do SW, reidrata o `Map` a partir dela. Abordagem mais simples que faz o historico sobreviver ao
  ciclo de vida do SW e aparecer ao abrir o painel.
- **Novo tipo de mensagem no protocolo (fonte unica em `shared/messaging.js`).** Seguindo o
  padrao IIFE/globalThis idempotente (sem declaracoes no escopo global, senao o SW quebra com
  "Identifier already declared"): adicionar `RESEND_GET_CAPTURED_TYPE: "resend-get-captured"`
  (request painel->SW: `{type, tabId}`; response SW->painel: `{entries: [entry...]}`) e um canal
  de push `RESEND_CAPTURED_PUSH_TYPE: "resend-captured-push"` (SW->painel:
  `{type, tabId, entry}`) emitido via `chrome.runtime.sendMessage` quando chega captura nova,
  para a lista crescer em tempo real sem polling. Nomes de campos identicos nos dois lados.
- **Merge/dedupe HAR + webRequest.** Chave estavel de dedupe: `method + "\n" + url + "\n" +
  bucket(timeStamp)`, onde `bucket = Math.round(timeStamp/1000)` (janela de ~1s) para casar o
  mesmo request vindo das duas fontes com timestamps levemente diferentes. Preferir SEMPRE os
  dados do HAR quando ambos existirem (body/headers mais completos e fieis); o webRequest serve
  para popular cedo e para o que o HAR nao viu. O `state` do painel mantem um `Map` por chave de
  dedupe apontando para a entrada ja inserida; ao chegar a mesma chave por outra fonte, faz
  upgrade dos campos em vez de criar nova linha.
- **Escopo por aba inspecionada.** O painel usa `chrome.devtools.inspectedWindow.tabId` e so
  pede/aceita entradas desse tabId, para nao misturar trafego de outras abas.
- **Permissao `webRequest`** adicionada ao manifest. `webRequestBlocking` NAO e usada (proibida
  em MV3). `host_permissions` ja cobre `<all_urls>`. Documentar que o `requestBody` do webRequest
  vem como raw/formData e pode faltar — por isso o merge com HAR.
- **Filtros: estado estruturado + render com dataset de tipo/status.** Trocar o unico
  `state.filter` string por `state.filters = {text, methods:Set, onlyXhr:boolean, statusClasses:Set}`.
  `onlyXhr` comeca `true` (a maioria quer chamadas de API, nao assets; o usuario citou ruido de
  `primeicons.woff2`). Busca textual: case-insensitive, multiplos termos separados por espaco
  (AND), suporte a `-termo` para excluir, casando em url completa+path+metodo+status. Chips de
  metodo (multiselect) mostram so os metodos presentes. Toggle XHR/Fetch usa o campo `type`
  (xmlhttprequest/fetch = API; demais = asset). Filtro por status 2xx/3xx/4xx/5xx quando houver
  `statusCode`. Debounce de ~150ms no input de busca para nao re-renderizar a cada tecla.
  Contador "N requisicoes (M filtradas)". Botao "Limpar filtros" alem do "Limpar lista" existente.

## Verificacao (comandos reais do projeto)

Projeto vanilla JS, sem build/bundler/testes. Node v24 disponivel. Verificacao estatica:

- Sintaxe de cada JS alterado/criado:
  `node --check background.js`, `node --check panel.js`,
  `node --check shared/messaging.js` (exit code 0, sem saida).
- JSON do manifest:
  `powershell -Command "Get-Content manifest.json -Raw | ConvertFrom-Json | Out-Null; if ($?) { 'manifest OK' }"`.
- Verificacao funcional (carregar a extensao, abrir o painel SEM F5 e ver a lista populada,
  conferir os filtros) e manual no navegador — descrita no README por ser extensao de DevTools.

---

# Implementation Plan

- [ ] 1. Adicionar os novos tipos de mensagem ao protocolo em `shared/messaging.js`.
      Dentro da IIFE existente, acrescentar ao objeto `global.ResendMessaging`:
      `RESEND_GET_CAPTURED_TYPE: "resend-get-captured"` e
      `RESEND_CAPTURED_PUSH_TYPE: "resend-captured-push"`. Manter EXATAMENTE o padrao
      IIFE/globalThis idempotente (sem `const`/`function` no escopo global). Documentar em
      comentario pt-BR o formato: get-captured request `{type, tabId}` / response `{entries:[...]}`;
      push `{type, tabId, entry}`; e o shape de `entry`
      (`{requestId, tabId, method, url, type, requestHeaders, bodyText, timeStamp, statusCode}`).
      Files: `shared/messaging.js`
      Verify: `node --check shared/messaging.js` — exit code 0.

- [ ] 2. Adicionar a permissao `webRequest` ao `manifest.json`.
      Acrescentar `"webRequest"` ao array `permissions` (manter `"storage"` e
      `"declarativeNetRequestWithHostAccess"`). NAO adicionar `webRequestBlocking`.
      `host_permissions` permanece. NAO usar `"type":"module"`.
      Files: `manifest.json`
      Verify: `powershell -Command "Get-Content manifest.json -Raw | ConvertFrom-Json | Out-Null; if ($?) { 'manifest OK' }"` — imprime "manifest OK".

- [ ] 3. Implementar a captura em background no service worker, com buffer por aba e persistencia.
      Em `background.js`, SEM quebrar `handleResend`/DNR/`credentials:include`: registrar
      `chrome.webRequest.onBeforeRequest` (`["requestBody"]`), `onSendHeaders`
      (`["requestHeaders","extraHeaders"]`), `onCompleted` e `onErrorOccurred` (filtro
      `{urls:["<all_urls>"]}`). Manter `Map<tabId, entry[]>` (`capturedByTab`), correlacionando
      por `requestId`, limite 500/aba, ignorando `tabId < 0`. Decodificar `requestBody`
      (raw -> texto UTF-8; formData -> `k=v&...`), capturar `requestHeaders`, gravar `statusCode`
      em onCompleted/onErrorOccurred. Persistir em `chrome.storage.session` chave `capturedByTab`
      de forma throttled (<=1x/s) e reidratar o Map na inicializacao do SW. Tratar
      `RESEND_GET_CAPTURED_TYPE` em `onMessage` (responder `{entries}` do tabId pedido) e emitir
      `RESEND_CAPTURED_PUSH_TYPE` via `chrome.runtime.sendMessage` a cada entrada nova/atualizada.
      O listener `onMessage` existente do reenvio deve continuar roteando so pelo seu `type`.
      Comentarios pt-BR, inclusive o limite da plataforma (webRequest nao traz body tao completo
      quanto o HAR) e o ciclo de vida do SW.
      Files: `background.js`
      Verify: `node --check background.js` — exit code 0.

- [ ] 4. Enriquecer o modelo de captura no painel e fazer merge/dedupe HAR + webRequest.
      Em `panel.js`: ao abrir, obter `chrome.devtools.inspectedWindow.tabId`, enviar
      `RESEND_GET_CAPTURED_TYPE {tabId}` ao SW e popular a lista com as entradas recebidas;
      registrar listener de `RESEND_CAPTURED_PUSH_TYPE` filtrando pelo mesmo tabId para crescer em
      tempo real. Acrescentar `type` e `statusCode` ao modelo de cada entrada e computar uma
      `dedupeKey = method + "\n" + url + "\n" + Math.round(timeStamp/1000)`. Manter um
      `state.byKey` (Map dedupeKey->entry); `addCapturedRequest` (HAR) e a ingestao de webRequest
      passam por um `upsert(entry, source)` comum que: se a chave ja existe, faz upgrade dos
      campos preferindo HAR (body/headers), senao insere nova linha. Preservar
      `onRequestFinished` como fonte de MAIOR fidelidade e `getHAR` como fonte adicional. Nao
      quebrar o fallback tolerante a undefined no topo do arquivo.
      Files: `panel.js`
      Verify: `node --check panel.js` — exit code 0.

- [ ] 5. Refazer a UI de filtros em `panel.html` (estrutura) e `panel.css` (estilo, tema escuro).
      Substituir o unico `#filterInput` por um bloco de filtros na sidebar: input de busca
      (`#filterInput`, novo placeholder com dica de multiplos termos e `-exclusao`); linha de
      chips de metodo (`#methodChips`); toggle "Somente XHR/Fetch" (`#onlyXhrToggle`, marcado por
      padrao); chips/select de status 2xx/3xx/4xx/5xx (`#statusChips`); botao "Limpar filtros"
      (`#clearFiltersBtn`); e um contador (`#requestCount`). Reutilizar as variaveis CSS de
      `:root`; adicionar classes para chips (ativo/inativo) e contador coerentes com o tema. Nao
      alterar o editor/abas/resposta. Carregar os scripts na mesma ordem atual.
      Files: `panel.html`, `panel.css`
      Verify: `node --check panel.js` segue 0; conferir que `panel.html` referencia
      `shared/messaging.js`, `shared/forbidden-headers.js`, `panel.js` nessa ordem e que os novos
      ids existem. Verificacao visual e manual no navegador.

- [ ] 6. Implementar a logica dos novos filtros em `panel.js`.
      Trocar `state.filter` (string) por `state.filters = {text:"", methods:new Set(),
      onlyXhr:true, statusClasses:new Set()}`. Reescrever `matchesFilter(entry)` para: aplicar
      `onlyXhr` (mantem so `type` em {xmlhttprequest, fetch} quando ligado); AND de termos de
      busca com suporte a `-exclusao`, casando em url+path+metodo+status (case-insensitive);
      multiselect de metodo; classe de status (2xx..5xx) quando houver `statusCode`. Renderizar os
      chips de metodo a partir dos metodos presentes; ligar os handlers (chips, toggle, status,
      limpar filtros) chamando `renderRequestList`. Debounce ~150ms no input de busca. Atualizar o
      contador "N requisicoes (M filtradas)". Manter `selectRequest`, metodo colorido e url
      encurtada. Manter performance (sem re-render por tecla sem debounce).
      Files: `panel.js`
      Verify: `node --check panel.js` — exit code 0.

- [ ] 7. Atualizar o `README.md` (pt-BR).
      Documentar: a captura em background via `chrome.webRequest` que faz o historico aparecer ao
      abrir o painel SEM F5; o limite da plataforma (`chrome.devtools.network`/`getHAR` nao
      recuperam trafego anterior ao DevTools; webRequest nao traz o corpo tao completo quanto o
      HAR, por isso o merge); a persistencia em `chrome.storage.session`; a nova permissao
      `webRequest`; e os novos filtros (busca multi-termo com exclusao, chips de metodo, "Somente
      XHR/Fetch" ligado por padrao, filtro por status, contador, limpar filtros). Atualizar a
      secao "Como usar" e a tabela de estrutura se necessario. Estilo atual.
      Files: `README.md`
      Verify: revisao de conteudo — README menciona captura em background, o limite da API e os
      novos filtros.

- [ ] 8. Verificacao estatica final do conjunto.
      Files: (nenhum)
      Verify: `node --check background.js; node --check panel.js; node --check shared/messaging.js`
      todos exit 0; e
      `powershell -Command "Get-Content manifest.json -Raw | ConvertFrom-Json | Out-Null; if ($?) { 'manifest OK' }"`
      imprime "manifest OK". Verificacao funcional (abrir painel sem F5 e ver lista populada;
      exercitar filtros) e manual no navegador conforme README.

## Lacunas / suposicoes

- `chrome.storage.session` tem cota (~10MB por padrao, ajustavel); 500 entradas/aba com headers e
  corpos pode se aproximar disso em sessoes pesadas. Assumimos cap de 500/aba + throttle como
  suficiente; se estourar cota, degradar gracioso (ignorar erro de escrita) mantendo o buffer em
  memoria.
- `onSendHeaders` com `extraHeaders` entrega headers restritos (Cookie/UA etc.) de forma
  best-effort por versao de Chromium; o merge com HAR cobre lacunas. Documentado.
- Sem framework de testes; verificacao automatizada e estatica (node --check + ConvertFrom-Json).
  Comportamento (sem F5, filtros) e validado manualmente no navegador.
