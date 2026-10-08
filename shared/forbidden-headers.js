"use strict";

/**
 * Lista de "headers proibidos" (forbidden header names) que um fetch comum do
 * navegador nao deixa o codigo definir manualmente.
 * Referencia: https://developer.mozilla.org/docs/Glossary/Forbidden_header_name
 *
 * FONTE UNICA desta lista, usada por:
 *  - panel.js: apenas para MARCACAO VISUAL informativa no editor de headers.
 *  - background.js: para decidir quais headers precisam ser aplicados via
 *    declarativeNetRequest (camada de rede) em vez de irem direto no fetch.
 *
 * Carregamento sem bundler:
 *  - panel.js: <script src="shared/forbidden-headers.js"> em panel.html.
 *  - background.js: importScripts("shared/forbidden-headers.js").
 *
 * IMPORTANTE: nada e declarado no escopo global (sem `const`/`function` no
 * topo). No service worker, importScripts() concatena os scripts no mesmo
 * escopo global e declaracoes globais colidem ("Identifier already declared").
 * Encapsulamos tudo numa IIFE e expomos apenas via globalThis.
 */

(function (global) {
  // Idempotente: evita refazer em reimport.
  if (global.ResendForbiddenHeaders) return;

  // Nomes exatos (minusculos) de headers restritos pelo navegador no fetch.
  const FORBIDDEN_HEADERS = new Set(
    [
      "accept-charset",
      "accept-encoding",
      "access-control-request-headers",
      "access-control-request-method",
      "connection",
      "content-length",
      "cookie",
      "cookie2",
      "date",
      "dnt",
      "expect",
      "host",
      "keep-alive",
      "origin",
      "referer",
      "te",
      "trailer",
      "transfer-encoding",
      "upgrade",
      // User-Agent tambem e forbidden: o fetch comum o descarta silenciosamente.
      // Precisa ser roteado via DNR para que o valor editado chegue ao alvo.
      "user-agent",
      "via",
    ].map((h) => h.toLowerCase())
  );

  /**
   * Diz se um header e restrito pelo navegador (precisa ir via DNR no worker).
   * Cobre a lista acima e os prefixos proibidos "proxy-" e "sec-".
   */
  function isForbiddenHeader(name) {
    const lower = String(name || "").trim().toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower)) return true;
    return lower.startsWith("proxy-") || lower.startsWith("sec-");
  }

  global.ResendForbiddenHeaders = {
    FORBIDDEN_HEADERS,
    isForbiddenHeader,
  };
})(globalThis);
