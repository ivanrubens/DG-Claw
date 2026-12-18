// O handler de hook do Gemini CLI, como TEXTO, para ser gravado em `pastaDeHooks`.
//
// Segue as mesmas invariantes do `HOOK_HANDLER_SOURCE` (Claude):
//   - SEMPRE sai com código 0 (nunca trava o turno do agente);
//   - nunca segura o turno por mais de ~2,5s (cinto de segurança armado no topo);
//   - imprime JSON válido no stdout (`{}` ou `hookSpecificOutput.additionalContext` no
//     SessionStart quando há arquivo de identidade), como exige o contrato de hooks
//     do Gemini CLI (qualquer texto fora de JSON no stdout quebra o parser dele).
export const GEMINI_HOOK_HANDLER_SOURCE = String.raw`import fs from "node:fs";
import http from "node:http";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const event = arg("--event") || "?";
const agentId = arg("--agent") || "";
const port = parseInt(arg("--port") || "0", 10);
const nonce = arg("--nonce") || "";
const contextFile = arg("--context-file");

function respostaStdout() {
  if (contextFile && event === "SessionStart") {
    try {
      const texto = fs.readFileSync(contextFile, "utf8").trim();
      if (texto) {
        return JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: texto,
          },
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

const payload = JSON.stringify({
  agentId,
  nonce,
  event,
  cwd: ev.cwd || null,
  sessionId: ev.session_id || ev.sessionId || null,
  toolName: ev.tool_name || ev.toolName || null,
  toolUseId: typeof ev.tool_use_id === "string" ? ev.tool_use_id : null,
  source: ev.source || null,
  error: typeof ev.error === "string" ? ev.error : null,
  lastAssistantMessage: typeof ev.prompt_response === "string" ? ev.prompt_response.slice(0, 500) : null,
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
