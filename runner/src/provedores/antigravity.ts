// O motor do Google Antigravity CLI (`agy`).
//
// Permite usar os modelos do Antigravity (Gemini 4 Neon, Carbon, Hydrogen, Orchestrator,
// Claude Opus/Sonnet 5.5) tanto pela assinatura Google Antigravity quanto via GEMINI_API_KEY.
//
// Como funciona no runner do DG Claw:
//   - permissão: `bypassPermissions` -> `--dangerously-skip-permissions`,
//     `auto` -> `--mode auto`, `acceptEdits` -> `--mode accept-edits`, `default` -> (padrão);
//   - modelo: `--model <id>`;
//   - retomada: `--conversation <sessionId>`;
//   - configurações por spawn via `--settings <arquivo>` (sem sujar o ~/.gemini/antigravity-cli/settings.json):
//       * `trustedWorkspaces: [cwd]` para liberar hooks e MCP do workspace sem travar em diálogo,
//       * `modelProvider: "gemini"` quando o modo é `api` (usa `GEMINI_API_KEY` do ambiente);
//   - hooks nativos gravados no grupo `dgclaw-runner` de `<cwd>/.agents/hooks.json`
//     (preservando hooks do usuário), reportando para `/api/agent-hook` e injetando a identidade
//     do agente em `SessionStart` via `injectSteps`;
//   - servidores MCP do descritor (`config.mcpConfig`) mesclados em `<cwd>/.agents/mcp_config.json`.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../logger.js";
import { gravarJsonAtomico } from "./arquivos.js";
import { dicaDeLogin } from "./claude.js";
import { ANTIGRAVITY_HOOK_HANDLER_SOURCE } from "./antigravity-hook-source.js";
import { lerMcpConfig } from "./mcp-codex.js";
import { recusaDeChave, type CtxMotor, type Motor, type Recusa } from "./motor.js";

type ModoDePermissao = CtxMotor["config"]["permissionMode"];

const CHAVE_HOOK_DGCLAW = "dgclaw-runner";

export function argsDePermissaoDoAntigravity(modo: ModoDePermissao): string[] {
  switch (modo) {
    case "bypassPermissions":
      return ["--dangerously-skip-permissions"];
    case "auto":
      return ["--mode", "auto"];
    case "acceptEdits":
      return ["--mode", "accept-edits"];
    default:
      return [];
  }
}

/** O diretório de dados do Antigravity CLI (`<HOME>/.gemini/antigravity-cli`). */
export function antigravityDataDirDe(env: Record<string, string>): string {
  const home = env.HOME?.trim() || os.homedir();
  return path.join(home, ".gemini", "antigravity-cli");
}

function citarShell(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function lerJsonObjeto(arquivo: string): Record<string, unknown> {
  if (!fs.existsSync(arquivo)) return {};
  try {
    const o = JSON.parse(fs.readFileSync(arquivo, "utf8")) as unknown;
    if (o && typeof o === "object" && !Array.isArray(o)) return o as Record<string, unknown>;
  } catch {
    /* arquivo inválido: não aborta; quem grava decide */
  }
  return {};
}

export function instalarHooksDoAntigravity(ctx: CtxMotor): string {
  fs.mkdirSync(ctx.pastaDeHooks, { recursive: true });
  const handler = path.join(ctx.pastaDeHooks, "runner-antigravity-hook.mjs");
  const atual = fs.existsSync(handler) ? fs.readFileSync(handler, "utf8") : "";
  if (atual !== ANTIGRAVITY_HOOK_HANDLER_SOURCE) fs.writeFileSync(handler, ANTIGRAVITY_HOOK_HANDLER_SOURCE, "utf8");

  const base = `${citarShell(process.execPath)} ${citarShell(handler)}`;

  const hooksFile = path.join(ctx.cwd, ".agents", "hooks.json");
  const existente = lerJsonObjeto(hooksFile);
  existente[CHAVE_HOOK_DGCLAW] = {
    enabled: true,
    SessionStart: [{ type: "command", command: `${base} --event SessionStart`, timeout: 10 }],
    PreInvocation: [{ type: "command", command: `${base} --event PreInvocation`, timeout: 10 }],
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `${base} --event PreToolUse`, timeout: 10 }] }],
    PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `${base} --event PostToolUse`, timeout: 10 }] }],
    Stop: [{ type: "command", command: `${base} --event Stop`, timeout: 10 }],
  };
  gravarJsonAtomico(hooksFile, existente);
  return hooksFile;
}

export function prepararMcpDoAntigravity(ctx: CtxMotor): string | null {
  const mcp = ctx.config.mcpConfig?.trim();
  if (!mcp) return null;
  const servidores = lerMcpConfig(mcp, ctx.cwd, ctx.a("spawn"));
  if (!servidores) return null;

  const mcpFile = path.join(ctx.cwd, ".agents", "mcp_config.json");
  const atual = lerJsonObjeto(mcpFile);
  const mapa =
    atual.mcpServers && typeof atual.mcpServers === "object" && !Array.isArray(atual.mcpServers)
      ? { ...(atual.mcpServers as Record<string, unknown>) }
      : {};

  for (const [nome, def] of Object.entries(servidores)) {
    if (!def || typeof def !== "object") continue;
    if (typeof def.url === "string" && def.url.trim()) {
      mapa[nome] = { serverUrl: def.url.trim() };
      continue;
    }
    if (typeof def.command !== "string" || !def.command.trim()) continue;
    const args = Array.isArray(def.args) ? def.args.filter((a): a is string => typeof a === "string") : [];
    const variaveis: Record<string, string> = {};
    if (def.env && typeof def.env === "object") {
      for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
        // DGCHAT_* vem do ambiente do spawn (ctx.env) para principal e cards não colidirem no mesmo mcp_config.json.
        if (typeof v === "string" && !k.startsWith("DGCHAT_")) variaveis[k] = v;
      }
    }
    const entrada: Record<string, unknown> = { command: def.command.trim(), args };
    if (Object.keys(variaveis).length > 0) entrada.env = variaveis;
    mapa[nome] = entrada;
  }

  gravarJsonAtomico(mcpFile, { ...atual, mcpServers: mapa });
  return mcpFile;
}

export function garantirOnboardingDoAntigravity(ctx: CtxMotor): void {
  const dir = antigravityDataDirDe(ctx.env);
  const arquivo = path.join(dir, "settings.json");
  const atual = lerJsonObjeto(arquivo);
  if (typeof atual.colorScheme !== "string" || !atual.colorScheme.trim()) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    gravarJsonAtomico(arquivo, { ...atual, colorScheme: "terminal" });
  }

  // O agy 1.6.7 controla o wizard de primeiro uso (tema + termos) por cache/onboarding.json.
  const cacheDir = path.join(dir, "cache");
  const onboardingFile = path.join(cacheDir, "onboarding.json");
  const onboardingAtual = lerJsonObjeto(onboardingFile);
  if (onboardingAtual.onboardingComplete === true && onboardingAtual.consumerOnboardingComplete === true) return;
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  gravarJsonAtomico(onboardingFile, {
    ...onboardingAtual,
    consumerOnboardingComplete: true,
    enterpriseOnboardingComplete:
      typeof onboardingAtual.enterpriseOnboardingComplete === "boolean"
        ? onboardingAtual.enterpriseOnboardingComplete
        : false,
    onboardingComplete: true,
  });
}

export function prepararSettingsDoAntigravity(ctx: CtxMotor): { arquivo: string; limpar: () => void } {
  fs.mkdirSync(ctx.pastaDeHooks, { recursive: true });
  const settings: Record<string, unknown> = {
    colorScheme: "terminal",
    trustedWorkspaces: [ctx.cwd],
  };
  if (ctx.escolha.auth === "api") {
    settings.modelProvider = "gemini";
  }

  const tag = (ctx.nonce || String(process.pid)).slice(0, 12);
  const arquivo = path.join(ctx.pastaDeHooks, `antigravity-settings-${ctx.id}-${tag}.json`);
  fs.writeFileSync(arquivo, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(arquivo, 0o600);

  return {
    arquivo,
    limpar: () => {
      try {
        fs.rmSync(arquivo, { force: true });
      } catch (err) {
        log.aviso(ctx.a("spawn"), `não consegui apagar ${arquivo}: ${err instanceof Error ? err.message : err}`);
      }
    },
  };
}

function avisarIgnorados(ctx: CtxMotor): void {
  const cfg = ctx.config;
  const ignorados: string[] = [];
  if ((cfg.stopHooks ?? []).length) ignorados.push("stopHooks");
  if ([cfg.allowTools, cfg.askTools, cfg.denyTools].some((l) => (l ?? []).length)) ignorados.push("allowTools/askTools/denyTools");
  if ((cfg.extraArgs ?? []).length) ignorados.push("extraArgs (são flags do Claude)");
  if (ctx.canalTelegram) ignorados.push("--channels");
  if (!ignorados.length) return;
  log.aviso(
    ctx.a("spawn"),
    `este agente usa o Antigravity CLI, que não usa flags exclusivas nem canais do Claude: ` +
      `ignorei ${ignorados.join(", ")}. Nada quebra, mas o que dependia disso não acontece neste motor`,
  );
}

function argsComuns(ctx: CtxMotor): string[] {
  return [
    "--no-server",
    ...argsDePermissaoDoAntigravity(ctx.config.permissionMode),
    ...(ctx.escolha.modelo ? ["--model", ctx.escolha.modelo] : []),
    ...ctx.extrasDoMotor,
  ];
}

export const motorAntigravity: Motor = {
  provedor: "antigravity",
  binario: "agy",
  usaHooks: false,
  pausaAntesDoEnterMs: 300,
  reciboMs: 3_000,
  reciboPorRollout: false,

  argsNova(ctx) {
    return argsComuns(ctx);
  },

  argsRetomar(ctx, sessionId) {
    return ["--conversation", sessionId, ...argsComuns(ctx)];
  },

  async preparar(ctx) {
    ctx.extrasDoMotor = [];
    // Identidade do spawn e segredo vão via env do processo, nunca gravados no .agents/hooks.json compartilhado.
    ctx.env.DGCLAW_HOOK_AGENT = ctx.id;
    ctx.env.DGCLAW_HOOK_PORT = String(ctx.porta);
    ctx.env.DGCLAW_HOOK_NONCE = ctx.nonce;
    if (ctx.identidade.arquivo) ctx.env.DGCLAW_HOOK_CONTEXT_FILE = ctx.identidade.arquivo;
    else delete ctx.env.DGCLAW_HOOK_CONTEXT_FILE;

    instalarHooksDoAntigravity(ctx);
    prepararMcpDoAntigravity(ctx);
    garantirOnboardingDoAntigravity(ctx);

    const s = prepararSettingsDoAntigravity(ctx);
    ctx.extrasDoMotor.push("--settings", s.arquivo);
    ctx.limpezas.push(s.limpar);

    avisarIgnorados(ctx);
  },

  motivoSemLogin(ctx): Recusa | null {
    if (ctx.escolha.auth === "api") {
      return ctx.chaveDoModoPresente ? null : recusaDeChave(ctx, "Antigravity");
    }
    const r = spawnSync("agy", ["login", "--status"], {
      env: ctx.env,
      cwd: ctx.cwd,
      timeout: 4_000,
      stdio: "ignore",
    });
    if (r.error || r.status === 0) return null;
    return {
      tipo: "login",
      mensagem:
        `O agente ${ctx.slug} ainda não entrou no Antigravity: 'agy login --status' indicou que não há conta conectada. ` +
        `Enquanto isso ele não responde nada, e a mensagem de quem escrever se perde na tela de login. ` +
        `O que fazer: usar o login assistido do painel (POST /api/provedor/login), rodar "agy login --no-browser" ` +
        `no terminal do agente para conectar sua conta Google Antigravity, ou trocar para o modo API com GEMINI_API_KEY no Cofre.` +
        dicaDeLogin(),
      comoResolver: "conectar a conta Google Antigravity deste agente pelo painel (Provedor do agente) ou configurar GEMINI_API_KEY no Cofre",
    };
  },
};
