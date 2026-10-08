"use strict";

/**
 * Protocolo de mensagens entre o painel (panel.js) e o service worker
 * (background.js). Esta e a FONTE UNICA DE VERDADE dos nomes de campos: os dois
 * lados devem usar exatamente as mesmas constantes/nomes definidos aqui.
 *
 * Carregamento sem bundler:
 *  - panel.js: via <script src="shared/messaging.js"> em panel.html.
 *  - background.js: via importScripts("shared/messaging.js") (service worker
 *    classico, sem "type":"module" no manifest).
 *
 * IMPORTANTE (por que uma IIFE e nao `const` no topo):
 *  No service worker, importScripts() concatena todos os scripts no MESMO
 *  escopo global. Um `const RESEND_MESSAGE_TYPE = ...` no topo deste arquivo
 *  vira uma declaracao global que colide ("Identifier already declared") se o
 *  script for importado mais de uma vez ou se o nome existir em outro lugar do
 *  escopo global. Por isso NAO declaramos nada global aqui: encapsulamos tudo
 *  numa IIFE e expomos apenas via globalThis (atribuicao, nao declaracao).
 *
 * Formato do REQUEST enviado pelo painel ao worker:
 *   {
 *     type: RESEND_MESSAGE_TYPE,
 *     method: string,                     // ex.: "GET", "POST"
 *     url: string,                        // URL alvo (pode ser http://localhost)
 *     headers: [{ name: string, value: string }],  // TODOS, inclusive restritos
 *     body: string|null                   // corpo cru; null/ausente em GET/HEAD
 *   }
 *
 * Formato da RESPONSE devolvida pelo worker ao painel:
 *   {
 *     status: number,                     // status HTTP
 *     statusText: string,
 *     headers: [{ name: string, value: string }],  // headers da resposta
 *     bodyText: string,                   // corpo da resposta como texto
 *     elapsedMs: number,                  // tempo medido no worker
 *     restrictedHeaders: [string],        // nomes dos headers restritos que o
 *                                         //   worker roteou via DNR nesta req.
 *     error: string|null                  // mensagem de erro, se houver
 *   }
 *
 * -------------------------------------------------------------------------
 * Captura retroativa (service worker via chrome.webRequest) <-> painel
 * -------------------------------------------------------------------------
 * O painel so recebe trafego do HAR a partir do momento em que o DevTools e
 * aberto. Para a lista aparecer SEM F5, o service worker captura em background
 * via chrome.webRequest e mantem um buffer por aba; o painel pede esse historico
 * ao abrir e tambem recebe entradas em tempo real por push. Os dois tipos abaixo
 * cobrem esse protocolo. Os NOMES DE CAMPO sao identicos nos dois lados.
 *
 * get-captured REQUEST (painel -> worker):
 *   { type: RESEND_GET_CAPTURED_TYPE, tabId: number }
 *
 * get-captured RESPONSE (worker -> painel):
 *   { entries: entry[] }
 *
 * captured-push (worker -> painel, em tempo real):
 *   { type: RESEND_CAPTURED_PUSH_TYPE, tabId: number, entry: entry }
 *
 * Shape de 'entry' (identico nos dois lados):
 *   {
 *     requestId: string,                  // id da requisicao (correlacao webRequest)
 *     tabId: number,                      // aba de origem
 *     method: string,                     // ex.: "GET", "POST"
 *     url: string,                        // URL alvo
 *     type: string,                       // resourceType (ex.: "xmlhttprequest")
 *     requestHeaders: [{ name: string, value: string }],
 *     bodyText: string,                   // corpo cru decodificado (pode ser "")
 *     timeStamp: number,                  // epoch ms do inicio da requisicao
 *     statusCode: number|null             // status HTTP; null em erro/pendente
 *   }
 */

(function (global) {
  // Idempotente: se ja foi carregado (ex.: reimport no worker), nao refaz.
  if (global.ResendMessaging) return;

  global.ResendMessaging = {
    // Tipo da mensagem de reenvio. Nome unico e estavel usado pelos dois lados.
    RESEND_MESSAGE_TYPE: "resend-request",
    // Header-marcador que escopa a regra DNR apenas a esta requisicao (ver
    // background.js).
    RESEND_MARKER_HEADER: "X-Resend-Request-Id",
    // Painel pede ao worker o historico capturado em background para a aba.
    RESEND_GET_CAPTURED_TYPE: "resend-get-captured",
    // Worker empurra ao painel uma entrada nova/atualizada em tempo real.
    RESEND_CAPTURED_PUSH_TYPE: "resend-captured-push",
  };
})(globalThis);
