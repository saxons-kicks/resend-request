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
const { RESEND_MESSAGE_TYPE } = globalThis.ResendMessaging;
const { isForbiddenHeader } = globalThis.ResendForbiddenHeaders;

// -------------------------------------------------------------------------
// Estado
// -------------------------------------------------------------------------
const state = {
  requests: [], // { id, method, url, headers:[{name,value}], body }
  selectedId: null,
  nextId: 1,
  filter: "",
};

// -------------------------------------------------------------------------
// Referencias de DOM
// -------------------------------------------------------------------------
const el = {
  requestList: document.getElementById("requestList"),
  emptyState: document.getElementById("emptyState"),
  filterInput: document.getElementById("filterInput"),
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
if (chrome.devtools && chrome.devtools.network) {
  chrome.devtools.network.onRequestFinished.addListener((harEntry) => {
    try {
      addCapturedRequest(harEntry);
    } catch (err) {
      // Nunca deixar um erro de parsing quebrar o listener.
      console.error("Resend Request: falha ao capturar entrada HAR", err);
    }
  });
}

function addCapturedRequest(harEntry) {
  const req = harEntry.request;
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

  const entry = {
    id: state.nextId++,
    method: (req.method || "GET").toUpperCase(),
    url: req.url,
    headers,
    body,
  };

  state.requests.unshift(entry);
  renderRequestList();
}

// -------------------------------------------------------------------------
// Lista de requisicoes
// -------------------------------------------------------------------------
function matchesFilter(entry) {
  if (!state.filter) return true;
  const f = state.filter.toLowerCase();
  return (
    entry.url.toLowerCase().includes(f) ||
    entry.method.toLowerCase().includes(f)
  );
}

function renderRequestList() {
  const visible = state.requests.filter(matchesFilter);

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
  state.selectedId = null;
  el.editorContent.hidden = true;
  el.editorEmpty.hidden = false;
  renderRequestList();
});

el.filterInput.addEventListener("input", (e) => {
  state.filter = e.target.value;
  renderRequestList();
});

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
