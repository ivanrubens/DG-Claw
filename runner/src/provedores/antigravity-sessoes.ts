// Leitura dos transcripts de conversas do Antigravity CLI (`agy`).
//
// O Antigravity CLI grava cada conversa em:
//   <HOME>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
//   (e o resumo rolante em transcript.jsonl). Preferimos transcript_full.jsonl para não perder texto truncado.
import fs from "node:fs";
import path from "node:path";
import { mascarar } from "../mascara.js";
import type { InspecaoDoTranscript, Mensagem } from "../transcript.js";

const RE_TOOL_DGCHAT_TEXTO = /(?:^|__|_|[:.])(?:dgchat(?:__|_)reply|whatsapp_reply)$/i;
const RE_TOOL_DGCHAT_ARQUIVO = /(?:^|__|_|[:.])(?:dgchat(?:__|_)send_file|whatsapp_send_file)$/i;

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

function extrairTextoDeToolCalls(toolCalls: unknown): string {
  if (!Array.isArray(toolCalls)) return "";
  const partes: string[] = [];
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== "object") continue;
    const obj = tc as { name?: unknown; args?: unknown };
    const nome = typeof obj.name === "string" ? obj.name : "";
    const args = obj.args && typeof obj.args === "object" ? (obj.args as Record<string, unknown>) : null;
    if (!args) continue;
    if (RE_TOOL_DGCHAT_TEXTO.test(nome)) {
      const txt = typeof args.text === "string" ? args.text : typeof args.message === "string" ? args.message : "";
      if (txt.trim()) partes.push(txt.trim());
    } else if (RE_TOOL_DGCHAT_ARQUIVO.test(nome)) {
      const cap = typeof args.caption === "string" ? args.caption : typeof args.text === "string" ? args.text : "";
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
    const texto = extrairTextoDeRegistro(o);
    if (!texto) continue;
    out.push({ role, text: segredos.length ? mascarar(texto, segredos) : texto });
  }
  return limite > 0 ? out.slice(-limite) : [];
}
