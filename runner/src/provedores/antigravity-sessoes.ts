// Leitura dos transcripts de conversas do Antigravity CLI (`agy`).
//
// O Antigravity CLI grava cada conversa em:
//   <HOME>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
//   (e o resumo rolante em transcript.jsonl). Preferimos transcript_full.jsonl para não perder texto truncado.
import fs from "node:fs";
import path from "node:path";
import { mascarar } from "../mascara.js";
import { abrirArquivoComum, categoriaParaOCard, type DesfechoDoTurno, type InspecaoDoTranscript, type Mensagem } from "../transcript.js";

const RE_TOOL_DGCHAT_TEXTO = /(?:^|__|_|[:.])(?:dgchat(?:__|_)reply|whatsapp_reply)$/i;
const RE_TOOL_DGCHAT_ARQUIVO = /(?:^|__|_|[:.])(?:dgchat(?:__|_)send_file|whatsapp_send_file)$/i;
const CAUDA_INICIAL_AGY = 256 * 1024;
const CAUDA_MAXIMA_AGY = 16 * 1024 * 1024;

function objetoOuNull(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      /* string não é JSON */
    }
  }
  return null;
}

function desembrulharUserRequest(texto: string): string {
  const t = texto.trim();
  if (!t.startsWith("<USER_REQUEST>")) return texto;
  const fim = t.indexOf("</USER_REQUEST>");
  if (fim >= 0) return t.slice("<USER_REQUEST>".length, fim).trim();
  return t
    .replace(/^<USER_REQUEST>\s*/, "")
    .replace(/\n<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*$/, "")
    .trim();
}

export function caminhoTranscriptCompletoAntigravity(sessionId: string, dataDir: string): string {
  return path.join(dataDir, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
}

export function caminhoTranscriptAntigravity(sessionId: string, dataDir: string): string {
  return path.join(dataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

export function inspecionarSessaoDoAntigravity(sessionId: string, dataDir: string): InspecaoDoTranscript {
  const candidatos = [
    caminhoTranscriptCompletoAntigravity(sessionId, dataDir),
    caminhoTranscriptAntigravity(sessionId, dataDir),
  ];
  let erroInconclusivo: string | null = null;
  for (const arquivo of candidatos) {
    try {
      fs.statSync(arquivo);
      return { estado: "achou", arquivo };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      erroInconclusivo = err instanceof Error ? err.message : String(err);
    }
  }
  if (erroInconclusivo) return { estado: "inconclusivo", motivo: erroInconclusivo };
  return { estado: "nao-existe" };
}

function extrairChamadaEnvioAntigravity(tc: unknown): { tipo: "texto" | "arquivo"; args: Record<string, unknown> } | null {
  if (!tc || typeof tc !== "object") return null;
  const obj = tc as { name?: unknown; args?: unknown; arguments?: unknown };
  const nome = typeof obj.name === "string" ? obj.name : "";
  const inp = objetoOuNull(obj.args !== undefined ? obj.args : obj.arguments);
  if (!inp) return null;

  if (nome === "call_mcp_tool") {
    const server = String(inp.ServerName ?? inp.serverName ?? "").trim().toLowerCase();
    const tool = String(inp.ToolName ?? inp.toolName ?? "").trim().toLowerCase();
    if (server !== "dgchat" && !(tool.startsWith("whatsapp_") && (server === "dgchat" || server === "whatsapp"))) return null;
    const args = objetoOuNull(inp.Arguments ?? inp.arguments) ?? {};
    if (tool === "reply" || tool === "whatsapp_reply") return { tipo: "texto", args };
    if (tool === "send_file" || tool === "whatsapp_send_file") return { tipo: "arquivo", args };
    return null;
  }

  if (RE_TOOL_DGCHAT_TEXTO.test(nome)) return { tipo: "texto", args: inp };
  if (RE_TOOL_DGCHAT_ARQUIVO.test(nome)) return { tipo: "arquivo", args: inp };
  return null;
}

function extrairTextoDeToolCalls(toolCalls: unknown): string {
  if (!Array.isArray(toolCalls)) return "";
  const partes: string[] = [];
  for (const tc of toolCalls) {
    const envio = extrairChamadaEnvioAntigravity(tc);
    if (!envio) continue;
    if (envio.tipo === "texto") {
      const txt = typeof envio.args.text === "string" ? envio.args.text : typeof envio.args.message === "string" ? envio.args.message : "";
      if (txt.trim()) partes.push(txt.trim());
    } else {
      const cap = typeof envio.args.caption === "string" ? envio.args.caption : typeof envio.args.text === "string" ? envio.args.text : "";
      if (cap.trim()) partes.push(cap.trim());
    }
  }
  return partes.join("\n").trim();
}

function extrairTextoDeRegistro(o: Record<string, unknown>): string {
  const viaTool = extrairTextoDeToolCalls(o.tool_calls);
  if (viaTool) return viaTool;
  for (const chave of ["content", "text", "message", "response", "userInput", "prompt"]) {
    const v = o[chave];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Array.isArray(v)) {
      const partes = v
        .map((x) => (typeof x === "string" ? x : x && typeof x === "object" && typeof (x as { text?: unknown }).text === "string" ? (x as { text: string }).text : ""))
        .map((s) => s.trim())
        .filter(Boolean);
      if (partes.length) return partes.join("\n");
    }
  }
  return "";
}

function extrairTextoBruto(o: Record<string, unknown>): string {
  for (const chave of ["content", "text", "message", "response", "userInput", "prompt"]) {
    const v = o[chave];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Array.isArray(v)) {
      const partes = v
        .map((x) => (typeof x === "string" ? x : x && typeof x === "object" && typeof (x as { text?: unknown }).text === "string" ? (x as { text: string }).text : ""))
        .map((s) => s.trim())
        .filter(Boolean);
      if (partes.length) return partes.join("\n");
    }
  }
  return "";
}

/** Devolve as últimas `limite` mensagens (user/assistant) de um transcript do Antigravity CLI. */
export function mensagensDaSessaoAntigravity(
  sessionId: string,
  dataDir: string,
  limite: number,
  segredos: readonly string[] = [],
): Mensagem[] | null {
  const inspecao = inspecionarSessaoDoAntigravity(sessionId, dataDir);
  if (inspecao.estado !== "achou") return null;

  let bruto: string;
  try {
    bruto = fs.readFileSync(inspecao.arquivo, "utf8");
  } catch {
    return null;
  }

  const out: Mensagem[] = [];
  for (const linha of bruto.split(/\r?\n/)) {
    if (!linha.trim()) continue;
    let o: Record<string, unknown>;
    try {
      const parsed = JSON.parse(linha) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      o = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const rawRole = String(o.role ?? o.type ?? o.author ?? "").toLowerCase();
    let role: "user" | "assistant" | null = null;
    if (rawRole === "user" || rawRole === "human" || rawRole === "user_input") role = "user";
    else if (rawRole === "assistant" || rawRole === "model" || rawRole === "planner_response" || rawRole === "agent") role = "assistant";
    if (!role) continue;
    const texto = role === "user" ? desembrulharUserRequest(extrairTextoDeRegistro(o)) : extrairTextoDeRegistro(o);
    if (!texto) continue;
    out.push({ role, text: segredos.length ? mascarar(texto, segredos) : texto });
  }
  return limite > 0 ? out.slice(-limite) : [];
}

function lerCaudaSeguraAgy(arquivo: string, bytes: number): { linhas: string[]; inteiro: boolean } {
  const fd = abrirArquivoComum(arquivo);
  try {
    const { size } = fs.fstatSync(fd);
    const inicio = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - inicio);
    fs.readSync(fd, buf, 0, buf.length, inicio);
    let cauda = buf.toString("utf8");
    if (inicio > 0) {
      const quebra = cauda.indexOf("\n");
      cauda = quebra >= 0 ? cauda.slice(quebra + 1) : "";
    }
    return { linhas: cauda.split(/\r?\n/).filter((l) => l.trim()), inteiro: size <= bytes };
  } finally {
    fs.closeSync(fd);
  }
}

function desfechoAntigravityNaCauda(linhas: string[], desdeMs: number, ateMs: number): DesfechoDoTurno | { acabou: DesfechoDoTurno } {
  const sem = (motivo: string): DesfechoDoTurno => ({ estado: "inconclusivo", motivo });
  let semDesfecho: string | null = null;

  for (let i = linhas.length - 1; i >= 0; i--) {
    let o: Record<string, unknown> | null;
    try {
      const lido = JSON.parse(linhas[i]) as unknown;
      if (!lido || typeof lido !== "object" || Array.isArray(lido)) continue;
      o = lido as Record<string, unknown>;
    } catch {
      const motivo = "a última linha do transcript está incompleta";
      if (i === linhas.length - 1) return i === 0 ? { acabou: sem(motivo) } : sem(motivo);
      continue;
    }

    const rawQuando = typeof o.created_at === "string" ? o.created_at : typeof o.timestamp === "string" ? o.timestamp : "";
    const quando = rawQuando ? Date.parse(rawQuando) : NaN;
    if (Number.isFinite(quando) && quando > ateMs) continue;

    const rawRole = String(o.type ?? o.role ?? o.author ?? "").toLowerCase();
    if (rawRole === "user" || rawRole === "human" || rawRole === "user_input") {
      if (Number.isFinite(quando) && quando < desdeMs) {
        return sem(semDesfecho ?? "a última mensagem é anterior ao começo do turno atual");
      }
      semDesfecho ??= "a última mensagem é do usuário";
      continue;
    }

    if (rawRole !== "assistant" && rawRole !== "model" && rawRole !== "planner_response" && rawRole !== "agent") {
      continue;
    }

    if (!Number.isFinite(quando) || quando < desdeMs) {
      return sem(semDesfecho ?? "a última resposta é anterior ao começo do turno atual");
    }

    const status = String(o.status ?? "").toUpperCase();
    if (status === "ERROR") {
      return {
        estado: "erro",
        motivo: "o turno do Antigravity terminou com erro",
        quando,
        categoria: categoriaParaOCard(null, extrairTextoBruto(o)),
      };
    }

    const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
    if (calls.some((tc) => extrairChamadaEnvioAntigravity(tc) !== null)) {
      return {
        estado: "respondeu",
        motivo: "a resposta saiu por uma ferramenta de resposta no Antigravity, neste turno",
        quando,
      };
    }

    if (calls.length > 0) {
      semDesfecho ??= "a última mensagem do agente é uma chamada de ferramenta";
      continue;
    }

    if (semDesfecho) continue;

    if ((!status || status === "DONE") && extrairTextoBruto(o) !== "") {
      return {
        estado: "respondeu",
        motivo: "a última mensagem é do agente no Antigravity, neste turno",
        quando,
      };
    }
    semDesfecho = "a última mensagem do agente não tem texto";
  }

  return { acabou: sem(semDesfecho ?? "nenhuma mensagem no fim do transcript") };
}

/** Confere no transcript do Antigravity (`transcript_full.jsonl` / `transcript.jsonl`) se o turno respondeu. */
export function respostaNoFimDoTranscriptAntigravity(
  sessionId: string,
  dataDir: string,
  desdeMs: number,
  ateMs = Infinity,
): DesfechoDoTurno {
  const inspecao = inspecionarSessaoDoAntigravity(sessionId, dataDir);
  if (inspecao.estado === "nao-existe") {
    return { estado: "inconclusivo", motivo: `transcript da sessão ${sessionId} não encontrado` };
  }
  if (inspecao.estado === "inconclusivo") {
    return { estado: "inconclusivo", motivo: inspecao.motivo };
  }

  for (let bytes = CAUDA_INICIAL_AGY; ; bytes *= 4) {
    let lido: { linhas: string[]; inteiro: boolean };
    try {
      lido = lerCaudaSeguraAgy(inspecao.arquivo, bytes);
    } catch {
      return { estado: "inconclusivo", motivo: "transcript ilegível" };
    }
    const r = desfechoAntigravityNaCauda(lido.linhas, desdeMs, ateMs);
    if (!("acabou" in r)) return r;
    if (lido.inteiro || bytes >= CAUDA_MAXIMA_AGY) return r.acabou;
  }
}
