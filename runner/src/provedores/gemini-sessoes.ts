// Leitura do histórico de sessões do Gemini CLI no disco.
//
// O Gemini CLI grava cada sessão como um arquivo JSON sob:
//   <GEMINI_CLI_HOME>/.gemini/tmp/<hash-do-projeto>/chats/session-*.json
// com `{ sessionId, messages: [{ type: "user" | "gemini", content, timestamp }] }`.
import fs from "node:fs";
import path from "node:path";
import { mascarar } from "../mascara.js";
import type { InspecaoDoTranscript, Mensagem } from "../transcript.js";

interface MensagemGeminiBruta {
  type?: unknown;
  role?: unknown;
  content?: unknown;
}

interface SessaoGeminiBruta {
  sessionId?: unknown;
  id?: unknown;
  messages?: unknown;
}

function extrairTexto(conteudo: unknown): string {
  if (typeof conteudo === "string") return conteudo.trim();
  if (Array.isArray(conteudo)) {
    const partes: string[] = [];
    for (const item of conteudo) {
      if (typeof item === "string" && item.trim()) {
        partes.push(item.trim());
      } else if (item && typeof item === "object") {
        const obj = item as { text?: unknown };
        if (typeof obj.text === "string" && obj.text.trim()) partes.push(obj.text.trim());
      }
    }
    return partes.join("\n").trim();
  }
  return "";
}

function lerSessaoJson(arquivo: string): SessaoGeminiBruta | null {
  try {
    const bruto = JSON.parse(fs.readFileSync(arquivo, "utf8")) as unknown;
    if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null;
    return bruto as SessaoGeminiBruta;
  } catch {
    return null;
  }
}

/** Inspeciona se a sessão `sessionId` existe sob `<geminiHome>/.gemini/tmp/<proj>/chats/`. */
export function inspecionarSessaoDoGemini(sessionId: string, geminiHome: string): InspecaoDoTranscript {
  const raiz = path.join(geminiHome, ".gemini", "tmp");
  let projetos: string[];
  try {
    projetos = fs.readdirSync(raiz);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { estado: "nao-existe" };
    return { estado: "inconclusivo", motivo: err instanceof Error ? err.message : String(err) };
  }

  const erros: string[] = [];
  for (const proj of projetos) {
    const chatsDir = path.join(raiz, proj, "chats");
    let arquivos: string[];
    try {
      arquivos = fs.readdirSync(chatsDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      erros.push(`${chatsDir}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    for (const nome of arquivos) {
      if (!nome.endsWith(".json")) continue;
      const caminho = path.join(chatsDir, nome);
      if (nome.includes(sessionId)) return { estado: "achou", arquivo: caminho };
      const dados = lerSessaoJson(caminho);
      if (!dados) continue;
      const id = typeof dados.sessionId === "string" ? dados.sessionId : typeof dados.id === "string" ? dados.id : null;
      if (id === sessionId) return { estado: "achou", arquivo: caminho };
    }
  }

  if (erros.length) {
    return { estado: "inconclusivo", motivo: `não consegui olhar ${erros.length} pasta(s) do Gemini: ${erros.slice(0, 3).join("; ")}` };
  }
  return { estado: "nao-existe" };
}

/** Devolve as últimas `limite` mensagens (user/assistant) de uma sessão do Gemini CLI, já mascaradas. */
export function mensagensDaSessaoGemini(
  sessionId: string,
  geminiHome: string,
  limite: number,
  segredos: readonly string[] = [],
): Mensagem[] | null {
  const inspecao = inspecionarSessaoDoGemini(sessionId, geminiHome);
  if (inspecao.estado !== "achou") return null;
  const dados = lerSessaoJson(inspecao.arquivo);
  if (!dados || !Array.isArray(dados.messages)) return [];

  const out: Mensagem[] = [];
  for (const item of dados.messages as MensagemGeminiBruta[]) {
    if (!item || typeof item !== "object") continue;
    const tipo = typeof item.type === "string" ? item.type : typeof item.role === "string" ? item.role : "";
    let role: "user" | "assistant" | null = null;
    if (tipo === "user") role = "user";
    else if (tipo === "gemini" || tipo === "model" || tipo === "assistant") role = "assistant";
    if (!role) continue;
    const texto = extrairTexto(item.content);
    if (!texto) continue;
    out.push({ role, text: segredos.length ? mascarar(texto, segredos) : texto });
  }
  return limite > 0 ? out.slice(-limite) : [];
}
