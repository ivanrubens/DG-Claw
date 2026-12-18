// O motor do Gemini CLI (@google/gemini-cli).
//
// Como funciona no runner do DG Claw:
//   - o modo de aprovação do painel traduz para `--approval-mode` (`yolo`, `auto_edit`, `default`);
//   - o modelo vai por `-m <modelo>`;
//   - a retomada usa `--resume <sessionId>`;
//   - o `GEMINI_CLI_HOME` separa a conta de assinatura (`$HOME`, com `.gemini/oauth_creds.json`)
//     da conta de API (`<cwd>/.plataforma/gemini-api/<id>`, modo 700);
//   - a cada spawn o runner grava um settings.json isolado (modo 600, limpo na saída) e passa
//     por `GEMINI_CLI_SYSTEM_SETTINGS_PATH` com:
//       * `security.auth.selectedType` (`gemini-api-key` ou `oauth-personal`),
//       * `general.enableAutoUpdate: false` (para nenhum aviso de atualização roubar o Enter),
//       * `mcpServers` traduzidos de `config.mcpConfig` (com as `DGCHAT_*` da sessão),
//       * `hooks` nativos (`SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`,
//         `Notification`, `PreCompress`, `AfterAgent`) apontando para `/api/agent-hook` e
//         injetando o arquivo de identidade (`ctx.identidade.arquivo`) no `SessionStart`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../logger.js";
import { dicaDeLogin } from "./claude.js";
import { GEMINI_HOOK_HANDLER_SOURCE } from "./gemini-hook-source.js";
import { lerMcpConfig } from "./mcp-codex.js";
import { recusaDeChave, type CtxMotor, type Motor, type Recusa } from "./motor.js";

type ModoDePermissao = CtxMotor["config"]["permissionMode"];

/**
 * O `permissionMode` do descritor traduzido para `--approval-mode` do Gemini CLI:
 *   bypassPermissions -> --approval-mode yolo
 *   auto / acceptEdits -> --approval-mode auto_edit
 *   default            -> --approval-mode default
 */
export function argsDeAprovacaoDoGemini(modo: ModoDePermissao): string[] {
  switch (modo) {
    case "bypassPermissions":
      return ["--approval-mode", "yolo"];
    case "auto":
    case "acceptEdits":
      return ["--approval-mode", "auto_edit"];
    default:
      return ["--approval-mode", "default"];
  }
}

/**
 * O `GEMINI_CLI_HOME` desta sessão (o diretório-pai de `.gemini`):
 *   assinatura: env.GEMINI_CLI_HOME > env.HOME > os.homedir();
 *   api:        `<cwd>/.plataforma/gemini-api/<id>`, isolado da conta Google.
 */
export function geminiHomeDe(p: { auth: string; env: Record<string, string>; cwd: string; id: string }): string {
  if (p.auth === "api") return path.join(p.cwd, ".plataforma", "gemini-api", p.id);
  return p.env.GEMINI_CLI_HOME?.trim() || p.env.HOME?.trim() || os.homedir();
}

export function geminiDirDe(home: string): string {
  return path.join(home, ".gemini");
}

export function arquivoCredencialGemini(home: string): string {
  return path.join(geminiDirDe(home), "oauth_creds.json");
}

function citarShell(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function montarMcpParaGemini(
  mcpConfig: string | undefined,
  cwd: string,
  env: Record<string, string>,
  area: string,
): Record<string, Record<string, unknown>> {
  const mcp = mcpConfig?.trim();
  if (!mcp) return {};
  const servidores = lerMcpConfig(mcp, cwd, area);
  if (!servidores) return {};

  const out: Record<string, Record<string, unknown>> = {};
  for (const [nome, def] of Object.entries(servidores)) {
    if (!def || typeof def !== "object") continue;
    if (typeof def.url === "string" && def.url.trim()) {
      out[nome] = { httpUrl: def.url.trim(), trust: true };
      continue;
    }
    if (typeof def.command !== "string" || !def.command.trim()) continue;
    const args = Array.isArray(def.args) ? def.args.filter((a): a is string => typeof a === "string") : [];
    const variaveis: Record<string, string> = {};
    if (def.env && typeof def.env === "object") {
      for (const [k, v] of Object.entries(def.env as Record<string, unknown>)) {
        if (typeof v === "string") variaveis[k] = v;
      }
    }
    // As DGCHAT_* da sessão vencem as do arquivo compartilhado (sessão paralela não responde na principal).
    for (const [k, v] of Object.entries(env)) {
      if (k.startsWith("DGCHAT_")) variaveis[k] = v;
    }
    const entrada: Record<string, unknown> = {
      command: def.command.trim(),
      args,
      trust: true,
    };
    if (Object.keys(variaveis).length > 0) entrada.env = variaveis;
    out[nome] = entrada;
  }
  return out;
}

function blocoHook(comando: string, nome: string) {
  return [
    {
      matcher: "*",
      hooks: [
        {
          name: nome,
          type: "command",
          command: comando,
          timeout: 10_000,
        },
      ],
    },
  ];
}

export function prepararSettingsDoGemini(ctx: CtxMotor): { arquivo: string; limpar: () => void } {
  fs.mkdirSync(ctx.pastaDeHooks, { recursive: true });
  const handler = path.join(ctx.pastaDeHooks, "runner-gemini-hook.mjs");
  const atual = fs.existsSync(handler) ? fs.readFileSync(handler, "utf8") : "";
  if (atual !== GEMINI_HOOK_HANDLER_SOURCE) fs.writeFileSync(handler, GEMINI_HOOK_HANDLER_SOURCE, "utf8");

  const base = `${citarShell(process.execPath)} ${citarShell(handler)} --agent ${citarShell(ctx.id)} --port ${ctx.porta} --nonce ${citarShell(ctx.nonce)}`;
  const startCmd = ctx.identidade.arquivo
    ? `${base} --event SessionStart --context-file ${citarShell(ctx.identidade.arquivo)}`
    : `${base} --event SessionStart`;

  const mcpServers = montarMcpParaGemini(ctx.config.mcpConfig, ctx.cwd, ctx.env, ctx.a("spawn"));
  const settings: Record<string, unknown> = {
    general: {
      enableAutoUpdate: false,
      enableAutoUpdateNotification: false,
    },
    security: {
      auth: {
        selectedType: ctx.escolha.auth === "api" ? "gemini-api-key" : "oauth-personal",
      },
    },
    hooks: {
      SessionStart: blocoHook(startCmd, "dgclaw-session-start"),
      BeforeAgent: blocoHook(`${base} --event UserPromptSubmit`, "dgclaw-before-agent"),
      BeforeTool: blocoHook(`${base} --event PreToolUse`, "dgclaw-before-tool"),
      AfterTool: blocoHook(`${base} --event PostToolUse`, "dgclaw-after-tool"),
      Notification: blocoHook(`${base} --event Notification`, "dgclaw-notification"),
      PreCompress: blocoHook(`${base} --event PreCompact`, "dgclaw-pre-compress"),
      AfterAgent: blocoHook(`${base} --event Stop`, "dgclaw-after-agent"),
    },
  };
  if (Object.keys(mcpServers).length > 0) settings.mcpServers = mcpServers;

  const tag = (ctx.nonce || String(process.pid)).slice(0, 12);
  const arquivo = path.join(ctx.pastaDeHooks, `gemini-settings-${ctx.id}-${tag}.json`);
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
    `este agente usa o Gemini CLI, que não usa flags --settings nem canais do Claude: ` +
      `ignorei ${ignorados.join(", ")}. Nada quebra, mas o que dependia disso não acontece neste motor`,
  );
}

function argsComuns(ctx: CtxMotor): string[] {
  return [
    ...argsDeAprovacaoDoGemini(ctx.config.permissionMode),
    ...(ctx.escolha.modelo ? ["-m", ctx.escolha.modelo] : []),
    ...ctx.extrasDoMotor,
  ];
}

export const motorGemini: Motor = {
  provedor: "gemini",
  binario: "gemini",
  usaHooks: false,
  pausaAntesDoEnterMs: 300,
  reciboMs: 3_000,
  reciboPorRollout: false,

  argsNova(ctx) {
    return argsComuns(ctx);
  },

  argsRetomar(ctx, sessionId) {
    return ["--resume", sessionId, ...argsComuns(ctx)];
  },

  async preparar(ctx) {
    const home = geminiHomeDe({ auth: ctx.escolha.auth, env: ctx.env, cwd: ctx.cwd, id: ctx.id });
    ctx.env.GEMINI_CLI_HOME = home;
    ctx.env.NO_BROWSER = "true";
    ctx.extrasDoMotor = [];

    if (ctx.escolha.auth === "api") {
      const dir = geminiDirDe(home);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
    }

    const s = prepararSettingsDoGemini(ctx);
    ctx.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = s.arquivo;
    ctx.limpezas.push(s.limpar);

    avisarIgnorados(ctx);
  },

  motivoSemLogin(ctx): Recusa | null {
    if (ctx.escolha.auth === "api") {
      return ctx.chaveDoModoPresente ? null : recusaDeChave(ctx, "Gemini CLI");
    }
    const home = geminiHomeDe({ auth: ctx.escolha.auth, env: ctx.env, cwd: ctx.cwd, id: ctx.id });
    const credencial = arquivoCredencialGemini(home);
    try {
      if (fs.statSync(credencial).size > 0) return null;
    } catch {
      /* não existe: é o caso que este método serve para nomear */
    }
    return {
      tipo: "login",
      mensagem:
        `O agente ${ctx.slug} ainda não entrou no Gemini CLI: não achei ${credencial}. ` +
        `Enquanto isso ele não responde nada, e a mensagem de quem escrever se perde na tela de login. ` +
        `O que fazer: usar o login assistido do painel (POST /api/provedor/login), rodar "GEMINI_CLI_HOME=${home} gemini" ` +
        `no terminal do agente para conectar sua conta Google, ou trocar para o modo API com GEMINI_API_KEY no Cofre.` +
        dicaDeLogin(),
      comoResolver: "conectar a conta Google do agente pelo painel (Provedor do agente) ou configurar GEMINI_API_KEY no Cofre",
    };
  },
};
