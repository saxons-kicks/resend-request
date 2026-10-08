# Resend Request

Extensão de DevTools (Chrome / Edge, Manifest V3) inspirada no recurso
**Edit and Resend** do Firefox Developer Edition.

Captura as requisições que passam pela aba Network, deixa você editar
**método, URL, headers e body** e reenvia a versão modificada, mostrando a
resposta.

## Instalação (modo desenvolvedor)

1. Abra `chrome://extensions` (ou `edge://extensions`).
2. Ative o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação** e selecione a pasta deste projeto
   (`resend-request`).
4. Abra o **DevTools** (F12) em qualquer aba e vá até o painel **Resend Request**.

## Como usar

1. Navegue na página normalmente. As requisições aparecem na lista à esquerda.
2. Clique em uma requisição para carregá-la no editor.
3. Edite o que quiser:
   - **Método** e **URL** na barra superior.
   - **Headers**: edite valores, adicione (`+ Header`) ou remova (`×`).
   - **Body**: na aba *Body* (JSON é formatado automaticamente na resposta).
4. Clique em **Reenviar** (ou `Ctrl` / `Cmd` + `Enter`).
5. Veja status, tempo, tamanho e corpo na aba **Resposta**.

### Filtros da lista

A sidebar traz um bloco de filtros para localizar requisições rapidamente:

- **Busca textual (multi-termo).** Separe termos por espaço: todos precisam
  aparecer (lógica **E**). Prefixe um termo com `-` para **excluir** (ex.:
  `api -png` mantém o que contém `api` e descarta o que contém `png`). A busca é
  _case-insensitive_ e casa contra URL completa, path, método e status.
- **Chips de método.** Mostram apenas os métodos presentes na lista
  (GET, POST, etc.). Clique para ligar/desligar; sem nenhum selecionado, todos
  passam.
- **Somente XHR/Fetch (ligado por padrão).** Mantém só requisições de API,
  reduzindo o ruído de assets (fontes, imagens como `primeicons.woff2`).
  Desligue para ver todo o tráfego.
- **Chips de status 2xx/3xx/4xx/5xx.** Filtram pela classe do status quando
  disponível. Entradas sem status conhecido ficam de fora quando há seleção.
- **Contador** no formato `N requisições (M filtradas)`, onde `N` é o total
  capturado e `M` o que passa pelos filtros atuais.
- **Limpar filtros** reseta todos os filtros de uma vez (o _Somente XHR/Fetch_
  volta a ficar ligado). É diferente de **Limpar**, que esvazia a lista inteira.

## Fidelidade ao Firefox

Diferente de um `fetch` comum (que descarta headers "proibidos"), esta versão
tem **fidelidade total** ao *Edit & Resend* do Firefox:

- **Headers restritos são aplicados de verdade.** `Host`, `Origin`, `Referer`,
  `Cookie`, `User-Agent` e prefixos `Sec-` / `Proxy-` são reescritos na **camada
  de rede** via a API `declarativeNetRequest`. No editor eles aparecem com
  destaque apenas **informativo** (não são mais riscados nem ignorados).
- **Reenvio para `localhost` / `127.0.0.1`**, inclusive *mixed content* (página
  `https` reenviando para `http://localhost`). Como o `fetch` roda no service
  worker, não sofre o bloqueio de conteúdo misto da página.
- **Cookies / credenciais da sessão incluídos por padrão** (`credentials:
  "include"`, padrão do Firefox).
- **`Content-Length` é deixado para o navegador calcular** a partir do corpo —
  defini-lo manualmente causaria divergência, então ele é ignorado.

### Como funciona (arquitetura MV3)

1. O painel coleta método, URL, headers (todos, inclusive restritos) e body e
   envia ao service worker via `chrome.runtime.sendMessage`.
2. O service worker (`background.js`) separa os headers normais (que vão direto
   no `fetch`) dos restritos. Antes do `fetch`, registra uma **regra dinâmica
   temporária** de `declarativeNetRequest` (`modifyHeaders`) que reescreve os
   headers restritos. O escopo da regra é **por URL** (um `regexFilter`
   ancorado que casa exatamente a URL alvo + `resourceTypes:
   ["xmlhttprequest"]`); em seguida dispara o `fetch` com `credentials:
   "include"`.
3. A regra é **sempre removida** depois do `fetch` (inclusive em erro), evitando
   acúmulo de regras.
4. A resposta (status, tempo, headers e corpo) volta ao painel e é exibida. O
   painel ainda lista quais headers restritos foram roteados pela regra, para
   você conferir na aba Network do alvo que chegaram com o valor editado.

## Limitações conhecidas

- O reenvio continua sujeito às regras de **CORS** da origem alvo quando ela
  rejeita requisições de outras origens no nível do servidor.
- **Escopo da regra de headers restritos é só por URL.** A regra
  `declarativeNetRequest` casa a URL alvo exata, não a requisição específica.
  Enquanto ela está viva — uma janela curtíssima, entre o registro e a remoção
  no `finally` — qualquer outra requisição `xmlhttprequest` para a **mesma URL**
  também teria seus headers restritos reescritos. Na prática o risco é baixo por
  causa da janela mínima, mas o isolamento não é por requisição individual.
- A edição é feita por requisição; não há reexecução em lote.

## Estrutura

| Arquivo                       | Função                                                            |
| ----------------------------- | ---------------------------------------------------------------- |
| `manifest.json`               | Manifesto MV3; declara a página de DevTools e o service worker.  |
| `devtools.html`/`devtools.js` | Cria o painel "Resend Request".                                  |
| `background.js`               | Service worker; aplica headers restritos via DNR e faz o `fetch`.|
| `panel.html`                  | Marcação da interface do painel.                                 |
| `panel.css`                   | Estilos (tema escuro, estilo DevTools).                          |
| `panel.js`                    | Captura, edição e envio das requisições ao service worker.       |
| `shared/messaging.js`         | Protocolo de mensagens painel ↔ worker (fonte única).            |
| `shared/forbidden-headers.js` | Lista de headers restritos (fonte única).                        |
| `icons/`                      | Ícones da extensão (16/48/128 px).                               |
