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
 * Exposicao via globalThis para funcionar nos dois contextos.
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
 *                                         //   (para o painel sinalizar ao
 *                                         //   usuario que foram aplicados na
 *                                         //   camada de rede)
 *     error: string|null                  // mensagem de erro, se houver
 *   }
 */

// Tipo da mensagem de reenvio. Nome unico e estavel usado pelos dois lados.
const RESEND_MESSAGE_TYPE = "resend-request";

// Nome do header-marcador que o painel/worker usam para escopar a regra DNR
// apenas a esta requisicao especifica (ver background.js).
const RESEND_MARKER_HEADER = "X-Resend-Request-Id";

// Expor no escopo global para que panel.js e background.js acessem as mesmas
// constantes sem precisar de modulos ES.
globalThis.ResendMessaging = {
  RESEND_MESSAGE_TYPE,
  RESEND_MARKER_HEADER,
};
