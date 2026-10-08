"use strict";

/**
 * Resend Request - service worker (background MV3).
 *
 * Por que existe: em MV3, um fetch comum (seja no painel de DevTools, seja numa
 * pagina) NAO consegue (a) definir headers restritos ("proibidos") como Host,
 * Origin, Referer, Cookie, User-Agent, prefixos Sec-/Proxy-, etc., e (b) muitas
 * vezes esbarra em mixed content ao reenviar de uma pagina https para
 * http://localhost. Para ter fidelidade total ao "Edit & Resend" do Firefox,
 * movemos o fetch para o service worker e reescrevemos os headers restritos na
 * CAMADA DE REDE via declarativeNetRequest (regra dinamica modifyHeaders).
 *
 * Fluxo por reenvio:
 *  1. panel.js envia {method,url,headers,body} via chrome.runtime.sendMessage.
 *  2. Separamos headers normais (vao direto no fetch) dos restritos (vao via DNR).
 *  3. Registramos UMA regra dinamica temporaria que: aplica (set) os headers
 *     restritos e remove o header-marcador. Escopo: regexFilter que casa
 *     EXATAMENTE a URL alvo + resourceTypes ["xmlhttprequest"], com ciclo de
 *     vida curtissimo (criada imediatamente antes do fetch, removida no finally
 *     em TODOS os caminhos). O escopo e apenas por URL: enquanto a regra esta
 *     viva, outra requisicao xmlhttprequest para a MESMA URL tambem seria
 *     afetada, mas a janela e minima por desenho.
 *  4. Disparamos o fetch com credentials:"include" (cookies de sessao, padrao
 *     Firefox) e um header-marcador unico para associar a requisicao a regra.
 *  5. Lemos a resposta e devolvemos ao painel; a regra e sempre removida.
 */

importScripts("shared/messaging.js", "shared/forbidden-headers.js");

const {
  RESEND_MESSAGE_TYPE,
  RESEND_MARKER_HEADER,
  RESEND_GET_CAPTURED_TYPE,
  RESEND_CAPTURED_PUSH_TYPE,
} = globalThis.ResendMessaging;
const { isForbiddenHeader } = globalThis.ResendForbiddenHeaders;

// Content-Length NAO e aplicado manualmente: o navegador o calcula a partir do
// corpo. Forcar um valor divergente causaria erro/inconsistencia. Por isso ele
// e sempre descartado da lista de headers aplicados via DNR.
const NEVER_APPLY = new Set(["content-length"]);

// -------------------------------------------------------------------------
// Geracao de IDs unicos de regra DNR
// -------------------------------------------------------------------------
// Contador monotonico em memoria somado a uma base derivada do timestamp de
// inicializacao, para reduzir risco de colisao/acumulo entre ativacoes do SW.
let ruleIdCounter = Math.floor(Date.now() % 1_000_000);

function nextRuleId() {
  // IDs de regra DNR devem ser inteiros positivos. Mantemos num range seguro.
  ruleIdCounter = (ruleIdCounter + 1) % 2_000_000_000;
  if (ruleIdCounter <= 0) ruleIdCounter = 1;
  return ruleIdCounter;
}

// Token unico por reenvio, usado no valor do header-marcador.
function makeMarkerToken() {
  return (
    Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10)
  );
}

// -------------------------------------------------------------------------
// Monta o regexFilter que casa EXATAMENTE a URL alvo da regra DNR.
// -------------------------------------------------------------------------
// Nao usamos urlFilter aqui: nele os caracteres "*", "^" e "|" sao tokens de
// pattern (curinga, separador e ancora) e NAO ha como escapa-los. Uma URL com
// esses caracteres (ou com "?", "+", "." na query) poderia nao casar e os
// headers restritos sumiriam silenciosamente. Com regexFilter escapamos todos
// os metacaracteres de regex e ancoramos com ^...$ para casar a URL inteira,
// garantindo correspondencia exata e previsivel.
function escapeRegexFilter(url) {
  // Escapa os metacaracteres de regex aceitos pelo motor RE2 do Chromium.
  return url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildRegexFilter(url) {
  return "^" + escapeRegexFilter(url) + "$";
}

// =========================================================================
// Captura retroativa em background (chrome.webRequest)
// =========================================================================
// LIMITE DE PLATAFORMA: chrome.devtools.network / getHAR NAO recuperam o
// trafego anterior a abertura do DevTools -- o painel so enxerga o que passou
// enquanto o DevTools esteve aberto. Para a lista aparecer SEM F5, capturamos
// aqui no service worker via chrome.webRequest, que observa a rede de forma
// independente do DevTools. O corpo (requestBody) do webRequest vem como
// raw/formData e pode faltar ou ser menos completo que o do HAR; por isso o
// painel faz um MERGE/DEDUPE preferindo os dados do HAR, usando esta captura
// apenas para popular a lista imediatamente ao abrir.

// Buffer por aba: tabId -> entry[]. Limite por aba para nao crescer sem limite.
const capturedByTab = new Map();
const MAX_ENTRIES_PER_TAB = 500;
// Chave usada em chrome.storage.session para sobreviver ao ciclo de vida do SW.
const CAPTURED_STORAGE_KEY = "capturedByTab";

// Reidratacao na inicializacao do SW: o service worker MV3 e encerrado quando
// ocioso e perde o estado em memoria. chrome.storage.session guarda o buffer
// apenas na memoria do navegador (nao vai pro disco e some ao fechar o
// navegador), o que e exatamente o escopo que queremos para este historico.
try {
  chrome.storage.session.get(CAPTURED_STORAGE_KEY, (data) => {
    try {
      if (chrome.runtime.lastError) return; // falha silenciosa, mantem vazio.
      const stored = data && data[CAPTURED_STORAGE_KEY];
      if (stored && typeof stored === "object") {
        for (const key of Object.keys(stored)) {
          const list = stored[key];
          if (Array.isArray(list)) capturedByTab.set(Number(key), list);
        }
      }
    } catch (err) {
      console.error("Resend Request: falha ao reidratar captura", err);
    }
  });
} catch (err) {
  // storage.session pode nao existir em ambientes antigos; segue em memoria.
  console.error("Resend Request: storage.session indisponivel", err);
}

// Persistencia THROTTLED: no maximo ~1x/segundo para nao martelar o storage a
// cada evento de rede. Tratamos erros de cota/escrita de forma graciosa,
// mantendo o buffer em memoria mesmo se a gravacao falhar.
let persistTimer = null;
let persistPending = false;

function persistCaptured(force) {
  if (!force) {
    if (persistTimer) {
      persistPending = true;
      return;
    }
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (persistPending) {
        persistPending = false;
        persistCaptured(true);
      }
    }, 1000);
  }

  const plain = {};
  for (const [tabId, list] of capturedByTab.entries()) {
    plain[tabId] = list;
  }
  try {
    chrome.storage.session.set({ [CAPTURED_STORAGE_KEY]: plain }, () => {
      // Erros de cota caem aqui; so logamos e seguimos com o buffer em memoria.
      if (chrome.runtime.lastError) {
        console.warn(
          "Resend Request: falha ao persistir captura:",
          chrome.runtime.lastError.message
        );
      }
    });
  } catch (err) {
    console.warn("Resend Request: falha ao persistir captura", err);
  }
}

// Localiza/cria a entry de uma aba por requestId (correlacao entre eventos).
function getOrCreateEntry(tabId, requestId) {
  let list = capturedByTab.get(tabId);
  if (!list) {
    list = [];
    capturedByTab.set(tabId, list);
  }
  let entry = list.find((e) => e.requestId === requestId);
  if (!entry) {
    entry = {
      requestId,
      tabId,
      method: "GET",
      url: "",
      type: "",
      requestHeaders: [],
      bodyText: "",
      timeStamp: 0,
      statusCode: null,
    };
    // Mais recentes no inicio; descarta as mais antigas ao estourar o limite.
    list.unshift(entry);
    if (list.length > MAX_ENTRIES_PER_TAB) list.length = MAX_ENTRIES_PER_TAB;
  }
  return entry;
}

// Empurra a entry ao painel (se houver algum ouvindo). "Receiving end does not
// exist" e esperado quando nenhum painel esta aberto -- ignoramos.
function pushEntry(tabId, entry) {
  try {
    chrome.runtime.sendMessage(
      { type: RESEND_CAPTURED_PUSH_TYPE, tabId, entry },
      () => {
        void chrome.runtime.lastError; // consome o erro esperado.
      }
    );
  } catch (err) {
    void err; // ignora falhas de envio sem painel ouvindo.
  }
}

// Decodifica o corpo da requisicao a partir de requestBody (raw/formData).
function decodeRequestBody(requestBody) {
  if (!requestBody) return "";
  try {
    if (Array.isArray(requestBody.raw) && requestBody.raw.length) {
      // raw: lista de { bytes: ArrayBuffer }. Concatena e decodifica UTF-8.
      const decoder = new TextDecoder("utf-8");
      let text = "";
      for (const chunk of requestBody.raw) {
        if (chunk && chunk.bytes) {
          text += decoder.decode(new Uint8Array(chunk.bytes), { stream: true });
        }
      }
      text += decoder.decode();
      return text;
    }
    if (requestBody.formData && typeof requestBody.formData === "object") {
      // formData: { chave: [valores] } -> "k=v&k=v..." com encode.
      const parts = [];
      for (const key of Object.keys(requestBody.formData)) {
        const values = requestBody.formData[key] || [];
        for (const value of values) {
          parts.push(
            encodeURIComponent(key) + "=" + encodeURIComponent(value)
          );
        }
      }
      return parts.join("&");
    }
  } catch (err) {
    console.error("Resend Request: falha ao decodificar corpo", err);
  }
  return "";
}

// onBeforeRequest: cria/atualiza a entry com dados basicos + corpo.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return; // ignora o fetch do proprio SW e afins.
    const entry = getOrCreateEntry(details.tabId, details.requestId);
    entry.method = (details.method || "GET").toUpperCase();
    entry.url = details.url || "";
    entry.type = details.type || "";
    entry.timeStamp = details.timeStamp || Date.now();
    entry.bodyText = decodeRequestBody(details.requestBody);
    pushEntry(details.tabId, entry);
    persistCaptured(false);
  },
  { urls: ["<all_urls>"] },
  ["requestBody"]
);

// onSendHeaders: preenche os headers de requisicao da mesma entry.
chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const entry = getOrCreateEntry(details.tabId, details.requestId);
    entry.requestHeaders = (details.requestHeaders || []).map((h) => ({
      name: h.name,
      value: h.value != null ? h.value : "",
    }));
    pushEntry(details.tabId, entry);
    persistCaptured(false);
  },
  { urls: ["<all_urls>"] },
  ["requestHeaders", "extraHeaders"]
);

// onCompleted: grava o statusCode final e persiste (ao menos aqui).
chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const entry = getOrCreateEntry(details.tabId, details.requestId);
    entry.statusCode =
      typeof details.statusCode === "number" ? details.statusCode : null;
    pushEntry(details.tabId, entry);
    persistCaptured(true); // garante persistencia ao concluir.
  },
  { urls: ["<all_urls>"] }
);

// onErrorOccurred: a requisicao falhou; statusCode fica null.
chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const entry = getOrCreateEntry(details.tabId, details.requestId);
    entry.statusCode = null;
    pushEntry(details.tabId, entry);
    persistCaptured(false);
  },
  { urls: ["<all_urls>"] }
);

// -------------------------------------------------------------------------
// Listener principal
// -------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return; // nada a fazer.

  // Historico capturado em background: responde com as entradas da aba pedida.
  if (message.type === RESEND_GET_CAPTURED_TYPE) {
    sendResponse({ entries: capturedByTab.get(message.tabId) || [] });
    return; // resposta sincrona; nao mantem o canal aberto.
  }

  // Reenvio: roteado SO pelo seu type. Qualquer outro type nao e nosso.
  if (message.type !== RESEND_MESSAGE_TYPE) {
    return; // nao e para nos; nao usamos o canal.
  }

  // Processa de forma assincrona e responde depois: retornar true mantem o
  // canal de sendResponse aberto.
  handleResend(message)
    .then((result) => sendResponse(result))
    .catch((err) =>
      sendResponse({
        status: 0,
        statusText: "",
        headers: [],
        bodyText: "",
        elapsedMs: 0,
        restrictedHeaders: [],
        error: err && err.message ? err.message : String(err),
      })
    );

  return true;
});

// -------------------------------------------------------------------------
// Ciclo completo de reenvio
// -------------------------------------------------------------------------
async function handleResend({ method, url, headers, body }) {
  const safeMethod = (method || "GET").toUpperCase();
  const token = makeMarkerToken();
  const ruleId = nextRuleId();

  // Separa headers normais (direto no fetch) dos restritos (via DNR).
  const normalHeaders = [];
  const restrictedHeaders = [];
  for (const h of headers || []) {
    if (!h || !h.name) continue;
    const lower = h.name.trim().toLowerCase();
    if (NEVER_APPLY.has(lower)) continue; // Content-Length: navegador calcula.
    if (isForbiddenHeader(h.name)) {
      restrictedHeaders.push({ name: h.name, value: h.value });
    } else {
      normalHeaders.push({ name: h.name, value: h.value });
    }
  }

  let ruleRegistered = false;
  try {
    // Monta as acoes da regra: aplica cada header restrito (set) e remove o
    // header-marcador para que ele nao vaze para o servidor alvo.
    const requestHeadersActions = restrictedHeaders.map((h) => ({
      header: h.name,
      operation: "set",
      value: h.value,
    }));
    requestHeadersActions.push({
      header: RESEND_MARKER_HEADER,
      operation: "remove",
    });

    // So registramos a regra se houver headers restritos para aplicar; se nao,
    // ainda registramos para remover o marcador (mantem o marcador fora do alvo).
    const rule = {
      id: ruleId,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: requestHeadersActions,
      },
      condition: {
        // Casa exatamente a URL do nosso fetch via regex ancorada; ciclo de
        // vida curtissimo (removida no finally) reduz a janela de exposicao a
        // outras requisicoes xmlhttprequest para a MESMA URL enquanto a regra
        // esta viva (o escopo e so por URL, nao ha condicao por header).
        regexFilter: buildRegexFilter(url),
        resourceTypes: ["xmlhttprequest"],
      },
    };

    await chrome.declarativeNetRequest.updateDynamicRules({
      addRules: [rule],
      removeRuleIds: [ruleId], // limpa qualquer resto com o mesmo id, por garantia.
    });
    ruleRegistered = true;

    // Monta os headers que vao direto no fetch + o header-marcador que associa
    // esta requisicao a regra DNR acima.
    const fetchHeaders = new Headers();
    for (const h of normalHeaders) {
      try {
        fetchHeaders.append(h.name, h.value);
      } catch {
        // Valor invalido: ignora silenciosamente este header normal.
      }
    }
    fetchHeaders.set(RESEND_MARKER_HEADER, token);

    const options = {
      method: safeMethod,
      headers: fetchHeaders,
      // Inclui cookies/credenciais da sessao por padrao (padrao Firefox).
      credentials: "include",
      redirect: "follow",
    };

    // GET/HEAD nao podem ter body.
    if (safeMethod !== "GET" && safeMethod !== "HEAD" && body != null && body !== "") {
      options.body = body;
    }

    console.info(
      "Resend Request: disparando fetch",
      safeMethod,
      url,
      "| headers normais:",
      normalHeaders.map((h) => h.name),
      "| restritos (via DNR):",
      restrictedHeaders.map((h) => h.name)
    );

    const started = Date.now();
    const res = await fetch(url, options);
    const elapsedMs = Date.now() - started;
    const bodyText = await res.text();

    const responseHeaders = [];
    for (const [name, value] of res.headers.entries()) {
      responseHeaders.push({ name, value });
    }

    return {
      status: res.status,
      statusText: res.statusText,
      headers: responseHeaders,
      bodyText,
      elapsedMs,
      // Nomes dos headers restritos roteados via DNR, para o painel sinalizar
      // ao usuario que foram aplicados na camada de rede.
      restrictedHeaders: restrictedHeaders.map((h) => h.name),
      error: null,
    };
  } catch (err) {
    const rawMsg = err && err.message ? err.message : String(err);
    console.error("Resend Request: fetch falhou", url, err);

    // "Failed to fetch" e um erro de rede generico (TypeError). Para localhost,
    // as causas tipicas sao: servidor nao esta no ar, porta errada, ou a
    // permissao de host nao foi concedida para a origem. Damos uma dica
    // acionavel em vez do antigo texto vago sobre CORS.
    let hint = "";
    if (/failed to fetch/i.test(rawMsg)) {
      let origin = url;
      try {
        origin = new URL(url).origin;
      } catch {
        /* mantem url crua */
      }
      hint =
        " Nao foi possivel conectar a " +
        origin +
        ". Verifique se: (1) o servidor esta rodando nessa porta; " +
        "(2) a URL/porta estao corretas; " +
        "(3) a extensao tem permissao de host para essa origem " +
        "(chrome://extensions > detalhes > 'Permissoes do site'). " +
        "Como o fetch roda no service worker da extensao, CORS do alvo " +
        "NAO deveria bloquear este reenvio.";
    }

    return {
      status: 0,
      statusText: "",
      headers: [],
      bodyText: "",
      elapsedMs: 0,
      restrictedHeaders: restrictedHeaders.map((h) => h.name),
      error: "Falha ao reenviar: " + rawMsg + "." + hint,
    };
  } finally {
    // Remove a regra em TODOS os caminhos (sucesso ou erro), para nao acumular.
    if (ruleRegistered) {
      try {
        await chrome.declarativeNetRequest.updateDynamicRules({
          removeRuleIds: [ruleId],
        });
      } catch (cleanupErr) {
        console.error(
          "Resend Request: falha ao remover regra DNR",
          ruleId,
          cleanupErr
        );
      }
    }
  }
}
