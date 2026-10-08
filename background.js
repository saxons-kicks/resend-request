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

const { RESEND_MESSAGE_TYPE, RESEND_MARKER_HEADER } = globalThis.ResendMessaging;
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

// -------------------------------------------------------------------------
// Listener principal
// -------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== RESEND_MESSAGE_TYPE) {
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
    return {
      status: 0,
      statusText: "",
      headers: [],
      bodyText: "",
      elapsedMs: 0,
      restrictedHeaders: restrictedHeaders.map((h) => h.name),
      error:
        "Falha ao reenviar: " +
        (err && err.message ? err.message : String(err)) +
        " (pode ser rede, URL invalida ou CORS do alvo).",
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
