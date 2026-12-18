// Leitura dos transcripts de conversas do Antigravity CLI (`agy`).
//
// O Antigravity CLI grava cada conversa em:
//   <HOME>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl
import fs from "node:fs";
import path from "node:path";
import { mascarar } from "../mascara.js";
import type { InspecaoDoTranscript, Mensagem } from "../transcript.js";

export function caminhoTranscriptAntigravity(sessionId: string, dataDir: string): string {
  return path.join(dataDir, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
}

export function inspecionarSessaoDoAntigravity(sessionId: string, dataDir: string): InspecaoDoTranscript {
  const arquivo = caminhoTranscriptAntigravity(sessionId, dataDir);
  try {
    fs.statSync(arquivo);
    return { estado: "achou", arquivo };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { estado: "nao-existe" };
    return { estado: "inconclusivo", motivo: err instanceof Error ? err.message : String(err) };
  }
}

function extrairTextoDeRegistro(o: Record<string, unknown>): string {
  for (const chave of ["text", "content", "message", "response", "userInput", "prompt"]) {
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

/** Devolve as últimas `limite` mensagens (user/assistant) de um transcript.jsonl do Antigravity CLI. */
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
