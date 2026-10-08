"use strict";

/**
 * Resend Request - logica do painel de DevTools.
 *
 * Fluxo:
 *  1. Captura requisicoes da aba Network via chrome.devtools.network.onRequestFinished.
 *  2. Lista na lateral. Ao selecionar, carrega metodo/URL/headers/body no editor.
 *  3. O usuario edita o que quiser e clica "Reenviar": enviamos os dados ao
 *     service worker (background.js), que aplica TODOS os headers (inclusive os
 *     restritos, via declarativeNetRequest) e dispara o fetch. A resposta volta
 *     ao painel e e exibida.
 *
 * Fidelidade ao Firefox: diferente de um fetch comum (que descarta headers
 * "proibidos" como Host, Origin, Cookie, User-Agent, etc.), aqui esses headers
 * SAO aplicados de verdade na camada de rede pelo service worker. Marcamos esses
 * headers na UI apenas de forma informativa.
 */

// Protocolo de mensagens e lista de headers restritos vem dos modulos
// compartilhados (carregados em panel.html antes deste arquivo).
//
// IMPORTANTE: acessamos com fallback tolerante a undefined. Se um desses
// modulos nao tiver carregado, uma destruturacao direta (const {x} = undefined)
// lancaria TypeError no TOPO do arquivo e abortaria TODO o panel.js, incluindo
// o registro do listener de captura la embaixo -- fazendo a extensao parar de
// capturar requisicoes. A captura NAO pode depender da parte de reenvio.
const ResendMessaging = globalThis.ResendMessaging || {};
const ResendForbiddenHeaders = globalThis.ResendForbiddenHeaders || {};
const RESEND_MESSAGE_TYPE = ResendMessaging.RESEND_MESSAGE_TYPE || "resend-request";
// Mesmo fallback tolerante a undefined: a captura/consumo do historico nao pode
// ficar refem do carregamento dos modulos compartilhados.
const RESEND_GET_CAPTURED_TYPE =
  ResendMessaging.RESEND_GET_CAPTURED_TYPE || "resend-get-captured";
const RESEND_CAPTURED_PUSH_TYPE =
  ResendMessaging.RESEND_CAPTURED_PUSH_TYPE || "resend-captured-push";
const isForbiddenHeader =
  ResendForbiddenHeaders.isForbiddenHeader || (() => false);

if (!globalThis.ResendMessaging || !globalThis.ResendForbiddenHeaders) {
  // Diagnostico: a captura continua funcionando (usamos fallbacks acima), mas o
  // reenvio pode ficar degradado. Avisa no console do painel de DevTools.
  console.warn(
    "Resend Request: modulos compartilhados (shared/messaging.js, " +
      "shared/forbidden-headers.js) nao carregaram. A captura segue ativa; " +
      "verifique a ordem/inclusao dos <script> em panel.html."
  );
}

// -------------------------------------------------------------------------
// Estado
// -------------------------------------------------------------------------
const state = {
  // { id, method, url, headers:[{name,value}], body, type, statusCode }
  requests: [],
  selectedId: null,
  nextId: 1,
  // Estado dos filtros da sidebar (FEAT-002):
  //  - text: busca textual (multi-termo AND, '-termo' = exclusao).
  //  - methods: Set de metodos selecionados (vazio = todos).
  //  - onlyXhr: quando true, mantem so XHR/Fetch (ligado por padrao, reduz
  //    ruido de assets como primeicons.woff2).
  //  - statusClasses: Set de classes de status ('2xx'..'5xx'; vazio = todos).
  filters: {
    text: "",
    methods: new Set(),
    onlyXhr: true,
    statusClasses: new Set(),
  },
  // Map dedupeKey -> entry ja inserida, para o merge/dedupe HAR x webRequest.
  byKey: new Map(),
};

// Classes de status oferecidas nos chips, na ordem de exibicao.
const STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx"];

// tabId da aba inspecionada; usado para filtrar o historico/push do SW.
const inspectedTabId =
  (chrome.devtools &&
    chrome.devtools.inspectedWindow &&
    chrome.devtools.inspectedWindow.tabId) ||
  null;

// -------------------------------------------------------------------------
// Referencias de DOM
// -------------------------------------------------------------------------
const el = {
  requestList: document.getElementById("requestList"),
  emptyState: document.getElementById("emptyState"),
  filterInput: document.getElementById("filterInput"),
  methodChips: document.getElementById("methodChips"),
  onlyXhrToggle: document.getElementById("onlyXhrToggle"),
  statusChips: document.getElementById("statusChips"),
  clearFiltersBtn: document.getElementById("clearFiltersBtn"),
  requestCount: document.getElementById("requestCount"),
  clearBtn: document.getElementById("clearBtn"),

  editorEmpty: document.getElementById("editorEmpty"),
  editorContent: document.getElementById("editorContent"),

  methodSelect: document.getElementById("methodSelect"),
  urlInput: document.getElementById("urlInput"),
  sendBtn: document.getElementById("sendBtn"),

  addHeaderBtn: document.getElementById("addHeaderBtn"),
  headersEditor: document.getElementById("headersEditor"),

  bodyInput: document.getElementById("bodyInput"),

  responseMeta: document.getElementById("responseMeta"),
  responseBody: document.getElementById("responseBody"),

  tabs: Array.from(document.querySelectorAll(".tab")),
  panels: Array.from(document.querySelectorAll(".tab-panel")),
};

// -------------------------------------------------------------------------
// Captura de requisicoes (API de DevTools)
// -------------------------------------------------------------------------
// Mostra uma mensagem de diagnostico no proprio painel (sem precisar abrir o
// console separado do painel), facilitando entender o estado da captura.
function setDiag(text) {
  if (el.emptyState) el.emptyState.textContent = text;
}

if (chrome.devtools && chrome.devtools.network) {
  console.info(
    "Resend Request: listener de captura registrado (onRequestFinished)."
  );

  chrome.devtools.network.onRequestFinished.addListener((harEntry) => {
    try {
      const u = harEntry && harEntry.request && harEntry.request.url;
      console.info("Resend Request: onRequestFinished disparou ->", u);
      addCapturedRequest(harEntry);
    } catch (err) {
      console.error("Resend Request: falha ao capturar entrada HAR", err);
    }
  });

  // Carrega o que ja esta no HAR da aba inspecionada, para popular a lista
  // mesmo que o painel tenha sido aberto depois das requisicoes acontecerem.
  // O DevTools do Chrome so comeca a gravar rede a partir do momento em que
  // esta aberto; requisicoes anteriores a isso nao estarao no HAR -- por isso,
  // se a lista vier vazia, recarregar a pagina (F5) com o DevTools aberto e o
  // caminho para capturar o trafego inicial.
  if (typeof chrome.devtools.network.getHAR === "function") {
    chrome.devtools.network.getHAR((harLog) => {
      try {
        const entries = (harLog && harLog.entries) || [];
        console.info(
          "Resend Request: getHAR retornou",
          entries.length,
          "entradas iniciais."
        );
        for (const entry of entries) addCapturedRequest(entry);
        if (state.requests.length === 0) {
          setDiag(
            "Captura ativa, mas o historico (HAR) veio vazio. Recarregue a " +
              "pagina (F5) com o DevTools aberto para capturar as requisicoes."
          );
        }
      } catch (err) {
        console.error("Resend Request: falha ao carregar HAR inicial", err);
        setDiag("Captura ativa. Faca/recarregue requisicoes na pagina.");
      }
    });
  } else {
    setDiag("Captura ativa. Faca/recarregue requisicoes na pagina.");
  }
} else {
  console.warn(
    "Resend Request: chrome.devtools.network indisponivel."
  );
  setDiag(
    "ERRO: este painel nao esta no contexto de DevTools (chrome.devtools " +
      "indisponivel). Abra o painel dentro do DevTools de uma aba."
  );
}

// -------------------------------------------------------------------------
// Captura retroativa vinda do service worker (chrome.webRequest)
// -------------------------------------------------------------------------
// O HAR so enxerga trafego posterior a abertura do DevTools. Para a lista
// aparecer SEM F5, pedimos ao service worker o historico capturado em
// background e tambem ouvimos pushes em tempo real. So consideramos entradas da
// aba inspecionada.
if (chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
  // 1) Historico ja capturado em background, para popular imediatamente.
  try {
    chrome.runtime.sendMessage(
      { type: RESEND_GET_CAPTURED_TYPE, tabId: inspectedTabId },
      (resp) => {
        // Erro esperado se o SW ainda nao respondeu; so ignoramos.
        if (chrome.runtime.lastError) {
          console.info(
            "Resend Request: historico do SW indisponivel:",
            chrome.runtime.lastError.message
          );
          return;
        }
        const entries = (resp && resp.entries) || [];
        console.info(
          "Resend Request: historico do SW retornou",
          entries.length,
          "entradas."
        );
        for (const entry of entries) ingestCapturedEntry(entry);
      }
    );
  } catch (err) {
    console.error("Resend Request: falha ao pedir historico do SW", err);
  }

  // 2) Pushes em tempo real: a lista cresce sem polling. Aceita so a aba atual.
  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== RESEND_CAPTURED_PUSH_TYPE) return;
    const entry = message.entry;
    if (!entry) return;
    if (inspectedTabId != null && entry.tabId !== inspectedTabId) return;
    ingestCapturedEntry(entry);
  });
}

// Converte uma entry do webRequest (shape do protocolo) para o modelo do painel
// e faz o upsert com dedupe. Mais tolerante/menos completa que o HAR.
function ingestCapturedEntry(entry) {
  if (!entry || !entry.url) return;
  upsert(
    {
      method: (entry.method || "GET").toUpperCase(),
      url: entry.url,
      headers: Array.isArray(entry.requestHeaders)
        ? entry.requestHeaders.map((h) => ({ name: h.name, value: h.value }))
        : [],
      body: typeof entry.bodyText === "string" ? entry.bodyText : "",
      type: entry.type || "",
      statusCode: entry.statusCode != null ? entry.statusCode : null,
      timeStamp: entry.timeStamp || 0,
    },
    "webRequest"
  );
}

// Converte uma entrada HAR (onRequestFinished/getHAR) para o modelo do painel e
// faz o upsert com dedupe. O HAR e a fonte de MAIOR fidelidade (headers/body).
function addCapturedRequest(harEntry) {
  const req = harEntry && harEntry.request;
  if (!req || !req.url) return;

  const headers = (req.headers || [])
    .filter((h) => h && h.name && !h.name.startsWith(":")) // descarta pseudo-headers HTTP/2
    .map((h) => ({ name: h.name, value: h.value }));

  let body = "";
  if (req.postData) {
    if (typeof req.postData.text === "string") {
      body = req.postData.text;
    } else if (Array.isArray(req.postData.params)) {
      body = req.postData.params
        .map(
          (p) =>
            encodeURIComponent(p.name || "") +
            "=" +
            encodeURIComponent(p.value || "")
        )
        .join("&");
    }
  }

  // type/statusCode do HAR (quando disponiveis): _resourceType e response.status.
  const type = harEntry._resourceType || "";
  const statusCode =
    harEntry.response && typeof harEntry.response.status === "number"
      ? harEntry.response.status
      : null;

  // timeStamp do HAR em ms (startedDateTime). Fallback para agora.
  let timeStamp = 0;
  if (harEntry.startedDateTime) {
    const parsed = Date.parse(harEntry.startedDateTime);
    if (!Number.isNaN(parsed)) timeStamp = parsed;
  }

  upsert(
    { method: (req.method || "GET").toUpperCase(), url: req.url, headers, body, type, statusCode, timeStamp },
    "har"
  );
}

// -------------------------------------------------------------------------
// Merge/dedupe HAR x webRequest
// -------------------------------------------------------------------------
// Chave de dedupe: metodo + URL + timestamp arredondado ao segundo. Isso agrupa
// a mesma requisicao vista pelas duas fontes (webRequest no SW e HAR no painel),
// que chegam com instantes proximos.
function dedupeKey(incoming) {
  return (
    incoming.method +
    "\n" +
    incoming.url +
    "\n" +
    Math.round((incoming.timeStamp || 0) / 1000)
  );
}

// Insere ou atualiza uma requisicao na lista.
//  - source 'har': fonte de maior fidelidade (headers/body mais completos).
//  - source 'webRequest': captura retroativa; usada para popular ao abrir.
// Se a chave ja existe, fazemos UPGRADE preferindo os dados do HAR e
// preenchendo statusCode/type quando faltarem. Senao, inserimos nova linha.
function upsert(incoming, source) {
  const key = dedupeKey(incoming);
  const existing = state.byKey.get(key);

  if (existing) {
    // Prefere headers/body do HAR; so sobrescreve se vier do HAR (ou se o atual
    // estiver vazio e o novo tiver conteudo).
    if (source === "har") {
      if (incoming.headers && incoming.headers.length) existing.headers = incoming.headers;
      if (incoming.body) existing.body = incoming.body;
      existing.method = incoming.method;
      existing.url = incoming.url;
    } else {
      // webRequest so completa buracos para nao sobrescrever o HAR.
      if ((!existing.headers || !existing.headers.length) && incoming.headers.length) {
        existing.headers = incoming.headers;
      }
      if (!existing.body && incoming.body) existing.body = incoming.body;
    }
    // statusCode/type: preenche quando faltarem (qualquer fonte serve).
    if (existing.statusCode == null && incoming.statusCode != null) {
      existing.statusCode = incoming.statusCode;
    }
    if (!existing.type && incoming.type) existing.type = incoming.type;
    renderRequestList();
    return;
  }

  const entry = {
    id: state.nextId++,
    method: incoming.method,
    url: incoming.url,
    headers: incoming.headers || [],
    body: incoming.body || "",
    type: incoming.type || "",
    statusCode: incoming.statusCode != null ? incoming.statusCode : null,
  };

  state.requests.unshift(entry);
  state.byKey.set(key, entry);
  renderRequestList();
}

// -------------------------------------------------------------------------
// Lista de requisicoes
// -------------------------------------------------------------------------
// Classe de status de uma entry ('2xx'..'5xx') ou null quando indisponivel.
function statusClassOf(entry) {
  if (entry.statusCode == null) return null;
  const cls = Math.floor(entry.statusCode / 100);
  if (cls < 1 || cls > 5) return null;
  return cls + "xx";
}

// Aplica os filtros na ordem: onlyXhr -> metodos -> status -> busca textual.
function matchesFilter(entry) {
  const f = state.filters;

  // (a) Somente XHR/Fetch. Quando ligado, mantem so requisicoes de API. Se o
  // 'type' estiver ausente, tratamos como nao-API => fica fora quando ligado.
  if (f.onlyXhr) {
    const t = entry.type || "";
    if (t !== "xmlhttprequest" && t !== "fetch") return false;
  }

  // (b) Metodos: se houver selecao, mantem so os metodos escolhidos.
  if (f.methods.size > 0 && !f.methods.has(entry.method)) return false;

  // (c) Status: se houver selecao e a entry tiver statusCode, mantem so a
  // classe correspondente. Entradas sem statusCode ficam fora quando ha filtro.
  if (f.statusClasses.size > 0) {
    const sc = statusClassOf(entry);
    if (!sc || !f.statusClasses.has(sc)) return false;
  }

  // (d) Busca textual: multi-termo separado por espaco. Termo iniciado por '-'
  // e exclusao (nao pode aparecer); os demais sao AND (todos devem aparecer).
  // Comparacao case-insensitive contra url + path + metodo + statusCode.
  const text = f.text.trim();
  if (text) {
    const haystack = buildHaystack(entry);
    const terms = text.toLowerCase().split(/\s+/).filter(Boolean);
    for (const term of terms) {
      if (term.startsWith("-")) {
        const needle = term.slice(1);
        if (needle && haystack.includes(needle)) return false;
      } else if (!haystack.includes(term)) {
        return false;
      }
    }
  }

  return true;
}

// String de busca composta: url completa + path + metodo + status, minuscula.
function buildHaystack(entry) {
  let path = "";
  try {
    path = new URL(entry.url).pathname;
  } catch {
    path = "";
  }
  return (
    entry.url +
    " " +
    path +
    " " +
    entry.method +
    " " +
    (entry.statusCode != null ? entry.statusCode : "")
  )
    .toLowerCase();
}

// Renderiza os chips de metodo a partir dos metodos presentes nas requisicoes.
// Clicar liga/desliga o metodo no Set e re-renderiza a lista.
function renderMethodChips() {
  if (!el.methodChips) return;
  const present = Array.from(new Set(state.requests.map((r) => r.method))).sort();

  el.methodChips.innerHTML = "";
  for (const method of present) {
    const chip = document.createElement("button");
    chip.className = "chip" + (state.filters.methods.has(method) ? " active" : "");
    chip.textContent = method;
    chip.addEventListener("click", () => {
      if (state.filters.methods.has(method)) state.filters.methods.delete(method);
      else state.filters.methods.add(method);
      renderRequestList();
    });
    el.methodChips.appendChild(chip);
  }
}

// Renderiza os chips de status (2xx..5xx). Alterna a classe no Set ao clicar.
function renderStatusChips() {
  if (!el.statusChips) return;
  el.statusChips.innerHTML = "";
  for (const cls of STATUS_CLASSES) {
    const chip = document.createElement("button");
    chip.className = "chip" + (state.filters.statusClasses.has(cls) ? " active" : "");
    chip.textContent = cls;
    chip.addEventListener("click", () => {
      if (state.filters.statusClasses.has(cls)) state.filters.statusClasses.delete(cls);
      else state.filters.statusClasses.add(cls);
      renderRequestList();
    });
    el.statusChips.appendChild(chip);
  }
}

function renderRequestList() {
  // Mantem os chips em sincronia (metodos presentes e estados ativos).
  renderMethodChips();
  renderStatusChips();

  const visible = state.requests.filter(matchesFilter);

  // Contador 'N requisicoes (M filtradas)': N = total, M = visiveis.
  if (el.requestCount) {
    el.requestCount.textContent =
      state.requests.length +
      " requisicoes (" +
      visible.length +
      " filtradas)";
  }

  el.emptyState.hidden = state.requests.length > 0;
  el.requestList.innerHTML = "";

  for (const entry of visible) {
    const li = document.createElement("li");
    li.className = "request-item";
    if (entry.id === state.selectedId) li.classList.add("selected");
    li.dataset.id = String(entry.id);

    const method = document.createElement("span");
    method.className = "req-method " + entry.method.toLowerCase();
    method.textContent = entry.method;

    const url = document.createElement("span");
    url.className = "req-url";
    url.textContent = shortUrl(entry.url);
    url.title = entry.url;

    li.appendChild(method);
    li.appendChild(url);
    li.addEventListener("click", () => selectRequest(entry.id));
    el.requestList.appendChild(li);
  }
}

function shortUrl(url) {
  try {
    const u = new URL(url);
    return u.pathname + u.search || "/";
  } catch {
    return url;
  }
}

// -------------------------------------------------------------------------
// Selecao / editor
// -------------------------------------------------------------------------
function selectRequest(id) {
  const entry = state.requests.find((r) => r.id === id);
  if (!entry) return;

  state.selectedId = id;
  el.editorEmpty.hidden = true;
  el.editorContent.hidden = false;

  // Garante que o metodo exista no select (adiciona se vier algo incomum).
  ensureMethodOption(entry.method);
  el.methodSelect.value = entry.method;
  el.urlInput.value = entry.url;
  el.bodyInput.value = entry.body || "";

  renderHeaders(entry.headers);
  clearResponse();
  activateTab("headers");
  renderRequestList();
}

function ensureMethodOption(method) {
  const exists = Array.from(el.methodSelect.options).some(
    (o) => o.value === method
  );
  if (!exists) {
    const opt = document.createElement("option");
    opt.value = method;
    opt.textContent = method;
    el.methodSelect.appendChild(opt);
  }
}

// -------------------------------------------------------------------------
// Editor de headers
// -------------------------------------------------------------------------
function renderHeaders(headers) {
  el.headersEditor.innerHTML = "";
  for (const h of headers) {
    el.headersEditor.appendChild(createHeaderRow(h.name, h.value));
  }
}

function createHeaderRow(name = "", value = "") {
  const row = document.createElement("div");
  row.className = "header-row";

  const keyInput = document.createElement("input");
  keyInput.className = "header-key";
  keyInput.placeholder = "Nome";
  keyInput.value = name;

  const valueInput = document.createElement("input");
  valueInput.className = "header-value";
  valueInput.placeholder = "Valor";
  valueInput.value = value;

  const markRestricted = () => {
    const restricted = isForbiddenHeader(keyInput.value);
    row.classList.toggle("header-restricted", restricted);
    // Marcacao apenas informativa: estes headers agora SAO aplicados de verdade,
    // via camada de rede (declarativeNetRequest) no service worker.
    keyInput.title = restricted
      ? "Header restrito: aplicado via camada de rede ao reenviar."
      : "";
  };
  keyInput.addEventListener("input", markRestricted);
  markRestricted();

  const removeBtn = document.createElement("button");
  removeBtn.className = "header-remove";
  removeBtn.textContent = "\u00d7"; // ×
  removeBtn.title = "Remover header";
  removeBtn.addEventListener("click", () => row.remove());

  row.appendChild(keyInput);
  row.appendChild(valueInput);
  row.appendChild(removeBtn);
  return row;
}

function collectHeaders() {
  const headers = [];
  for (const row of el.headersEditor.querySelectorAll(".header-row")) {
    const name = row.querySelector(".header-key").value.trim();
    const value = row.querySelector(".header-value").value;
    if (name) headers.push({ name, value });
  }
  return headers;
}

// -------------------------------------------------------------------------
// Abas
// -------------------------------------------------------------------------
function activateTab(tabName) {
  for (const tab of el.tabs) {
    tab.classList.toggle("active", tab.dataset.tab === tabName);
  }
  for (const panel of el.panels) {
    panel.hidden = panel.dataset.panel !== tabName;
    panel.classList.toggle("active", panel.dataset.panel === tabName);
  }
}

// -------------------------------------------------------------------------
// Reenvio
// -------------------------------------------------------------------------
async function resend() {
  const method = el.methodSelect.value;
  const url = el.urlInput.value.trim();

  if (!url) {
    showResponseError("Informe uma URL valida.");
    activateTab("response");
    return;
  }

  // Coleta TODOS os headers (inclusive os restritos): quem decide o roteamento
  // (fetch direto x declarativeNetRequest) e o service worker.
  const headers = collectHeaders();

  // GET/HEAD nao podem ter body.
  const hasBody =
    method !== "GET" && method !== "HEAD" && el.bodyInput.value !== "";

  const payload = {
    type: RESEND_MESSAGE_TYPE,
    method,
    url,
    headers,
    body: hasBody ? el.bodyInput.value : null,
  };

  el.sendBtn.disabled = true;
  el.sendBtn.textContent = "Enviando...";
  activateTab("response");
  el.responseMeta.textContent = "Enviando requisicao...";
  el.responseBody.textContent = "";

  try {
    // Delega o reenvio ao service worker, que aplica os headers restritos via
    // camada de rede e dispara o fetch com credentials:"include".
    const resp = await chrome.runtime.sendMessage(payload);

    if (!resp) {
      showResponseError(
        "Sem resposta do service worker. Recarregue a extensao e tente novamente."
      );
    } else if (resp.error) {
      showResponseError(resp.error);
    } else {
      showResponse(resp);
    }
  } catch (err) {
    showResponseError(
      "Falha ao comunicar com o service worker: " +
        (err && err.message ? err.message : String(err))
    );
  } finally {
    el.sendBtn.disabled = false;
    el.sendBtn.textContent = "Reenviar";
  }
}

// Recebe a resposta do service worker:
// { status, statusText, headers:[{name,value}], bodyText, elapsedMs, error }.
function showResponse(resp) {
  const ok = resp.status >= 200 && resp.status < 400;
  const statusClass = ok ? "status-ok" : "status-err";

  const contentType = findHeaderValue(resp.headers, "content-type");

  let meta =
    `<span class="${statusClass}">${resp.status} ${escapeHtml(
      resp.statusText || ""
    )}</span>` +
    `  &middot;  ${resp.elapsedMs} ms  &middot;  ${formatBytes(
      resp.bodyText.length
    )}`;

  // Sinaliza ao usuario quais headers restritos foram aplicados via camada de
  // rede (declarativeNetRequest). Sem esse aviso, se a aplicacao falhasse a
  // resposta apareceria normal e a edicao teria passado despercebida.
  const applied = Array.isArray(resp.restrictedHeaders)
    ? resp.restrictedHeaders
    : [];
  if (applied.length > 0) {
    meta +=
      `<div class="response-note">Headers restritos aplicados via camada ` +
      `de rede: ${escapeHtml(applied.join(", "))}. Confirme na aba Network do ` +
      `alvo se chegaram com o valor editado.</div>`;
  }

  el.responseMeta.innerHTML = meta;
  el.responseBody.textContent = prettify(resp.bodyText, contentType);
}

// Busca o valor de um header (case-insensitive) na lista da resposta.
function findHeaderValue(headers, name) {
  const lower = name.toLowerCase();
  const found = (headers || []).find(
    (h) => h.name && h.name.toLowerCase() === lower
  );
  return found ? found.value : null;
}

function showResponseError(message) {
  el.responseMeta.innerHTML = `<span class="status-err">Erro</span>`;
  el.responseBody.textContent = message;
}

function clearResponse() {
  el.responseMeta.textContent = "";
  el.responseBody.textContent = "";
}

// -------------------------------------------------------------------------
// Utilidades
// -------------------------------------------------------------------------
function prettify(text, contentType) {
  if (contentType && contentType.includes("json")) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* mantem texto cru */
    }
  }
  return text;
}

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// -------------------------------------------------------------------------
// Eventos de UI
// -------------------------------------------------------------------------
el.sendBtn.addEventListener("click", resend);

el.addHeaderBtn.addEventListener("click", () => {
  el.headersEditor.appendChild(createHeaderRow());
});

el.clearBtn.addEventListener("click", () => {
  state.requests = [];
  state.byKey.clear();
  state.selectedId = null;
  el.editorContent.hidden = true;
  el.editorEmpty.hidden = false;
  renderRequestList();
});

// Debounce ~150ms no input de busca para nao re-renderizar a cada tecla.
let filterDebounce = null;
el.filterInput.addEventListener("input", (e) => {
  const value = e.target.value;
  if (filterDebounce) clearTimeout(filterDebounce);
  filterDebounce = setTimeout(() => {
    state.filters.text = value;
    renderRequestList();
  }, 150);
});

// Toggle 'Somente XHR/Fetch'.
if (el.onlyXhrToggle) {
  el.onlyXhrToggle.addEventListener("change", (e) => {
    state.filters.onlyXhr = e.target.checked;
    renderRequestList();
  });
}

// 'Limpar filtros': zera text/methods/status e volta onlyXhr para true,
// refletindo o reset nos proprios controles da UI.
if (el.clearFiltersBtn) {
  el.clearFiltersBtn.addEventListener("click", () => {
    state.filters.text = "";
    state.filters.methods.clear();
    state.filters.onlyXhr = true;
    state.filters.statusClasses.clear();
    if (filterDebounce) {
      clearTimeout(filterDebounce);
      filterDebounce = null;
    }
    el.filterInput.value = "";
    if (el.onlyXhrToggle) el.onlyXhrToggle.checked = true;
    renderRequestList();
  });
}

for (const tab of el.tabs) {
  tab.addEventListener("click", () => activateTab(tab.dataset.tab));
}

// Ctrl/Cmd + Enter reenvia.
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    if (!el.editorContent.hidden) resend();
  }
});

// Primeiro render.
renderRequestList();
