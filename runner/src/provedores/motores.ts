// Registro dos motores: do nome do catálogo (`claude`, `codex`, `gemini`, `antigravity`) ao objeto que sabe subir o CLI.
import { motorAntigravity } from "./antigravity.js";
import { motorClaude } from "./claude.js";
import { motorCodex } from "./codex.js";
import { motorGemini } from "./gemini.js";
import type { NomeProvedor } from "./escolha.js";
import type { Motor } from "./motor.js";

export function motorDe(provedor: NomeProvedor): Motor {
  if (provedor === "codex") return motorCodex;
  if (provedor === "gemini") return motorGemini;
  if (provedor === "antigravity") return motorAntigravity;
  return motorClaude;
}
