// O handler de hook do Antigravity CLI (`agy`), como TEXTO, gravado em `pastaDeHooks`.
//
// Contrato documentado em https://antigravity.google/docs/hooks:
//   - recebe JSON em camelCase no stdin (`conversationId`, `rootConversationId`, `cwd`,
//     `toolCall: { id, name, args }`, `hookEventName`);
//   - responde JSON válido no stdout (`{}` ou `{ injectSteps: [{ systemMessage: { systemMessage } }] }`
//     no `SessionStart` quando há arquivo de identidade);
//   - sempre sai com código 0 e nunca segura o turno além de ~2,5s.
export const ANTIGRAVITY_HOOK_HANDLER_SOURCE = String.raw`import fs from "node:fs";
import http from "node:http";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const event = arg("--event") || "?";
const agentId = arg("--agent") || process.env.DGCLAW_HOOK_AGENT || "";
const port = parseInt(arg("--port") || process.env.DGCLAW_HOOK_PORT || "0", 10);
const nonce = arg("--nonce") || process.env.DGCLAW_HOOK_NONCE || "";
const contextFile = arg("--context-file") || process.env.DGCLAW_HOOK_CONTEXT_FILE || null;

function respostaStdout() {
  if (contextFile && event === "SessionStart") {
    try {
      const texto = fs.readFileSync(contextFile, "utf8").trim();
      if (texto) {
        return JSON.stringify({
          injectSteps: [
            {
              systemMessage: {
                systemMessage: texto,
              },
            },
          ],
        });
      }
    } catch {
      /* sem contexto adicional: segue com {} */
    }
  }
  return "{}";
}

let saiu = false;
function sair() {
  if (saiu) return;
  saiu = true;
  try {
    process.stdout.write(respostaStdout() + "\n");
  } catch {
    /* stdout fechado */
  }
  process.exit(0);
}

// Cinto de segurança: nunca segura o turno do agente além de ~2,5s.
setTimeout(sair, 2500);

function lerStdin(tetoMs) {
  return new Promise((resolve) => {
    let dados = "";
    let feito = false;
    const fim = () => {
      if (feito) return;
      feito = true;
      resolve(dados);
    };
    const t = setTimeout(fim, tetoMs);
    try {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c) => { dados += c; });
      process.stdin.on("end", () => { clearTimeout(t); fim(); });
      process.stdin.on("error", () => { clearTimeout(t); fim(); });
    } catch {
      clearTimeout(t);
      fim();
    }
  });
}

const stdin = await lerStdin(1000);
let ev = {};
try { ev = JSON.parse(stdin) || {}; } catch { /* corpo sem JSON */ }

const convId = typeof ev.conversationId === "string" && ev.conversationId ? ev.conversationId : null;
const rootId = typeof ev.rootConversationId === "string" && ev.rootConversationId ? ev.rootConversationId : null;
const ehSubagente = Boolean(convId && rootId && convId !== rootId);
const toolCall = ev.toolCall && typeof ev.toolCall === "object" ? ev.toolCall : null;

// PreInvocation dispara antes de CADA chamada ao modelo dentro do turno: só invocationNum === 0 é o recibo do turno.
if (event === "PreInvocation" && typeof ev.invocationNum === "number" && ev.invocationNum > 0) {
  sair();
}

const eventoMapeado =
  event === "PreInvocation"
    ? "UserPromptSubmit"
    : event === "Stop" && ev.terminationReason === "ERROR" && typeof ev.error === "string" && ev.error.trim()
      ? "StopFailure"
      : event;

const payload = JSON.stringify({
  agentId,
  nonce,
  event: eventoMapeado,
  cwd: typeof ev.cwd === "string" && ev.cwd ? ev.cwd : null,
  sessionId: ehSubagente ? rootId : convId,
  subagentId: ehSubagente ? convId.slice(0, 100) : null,
  toolName: toolCall && typeof toolCall.name === "string" ? toolCall.name : null,
  toolUseId: toolCall && typeof toolCall.id === "string" ? toolCall.id : null,
  source: typeof ev.source === "string" ? ev.source : null,
  error: typeof ev.error === "string" ? ev.error : null,
});

if (!agentId || !port) sair();

function enviar(tentativa) {
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path: "/api/agent-hook",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      timeout: 1000,
    },
    (res) => {
      res.resume();
      res.on("end", sair);
    },
  );
  const falhou = () => {
    try { req.destroy(); } catch { /* já encerrada */ }
    if (tentativa === 1) setTimeout(() => enviar(2), 300);
    else sair();
  };
  let tratado = false;
  const uma = () => { if (tratado) return; tratado = true; falhou(); };
  req.on("error", uma);
  req.on("timeout", uma);
  req.write(payload);
  req.end();
}
enviar(1);
`;
