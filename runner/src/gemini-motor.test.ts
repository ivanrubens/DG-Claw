import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { montarAmbiente } from "./provedores/ambiente.js";
import { carregar } from "./provedores/catalogo.js";
import { interpretarStatusDoGemini } from "./provedores/conferido.js";
import { provedorDoVocabulario, providerDoRunner } from "./provedores/escolha.js";
import { GEMINI_HOOK_HANDLER_SOURCE } from "./provedores/gemini-hook-source.js";
import { inspecionarSessaoDoGemini, mensagensDaSessaoGemini } from "./provedores/gemini-sessoes.js";
import {
  arquivoCredencialGemini,
  argsDeAprovacaoDoGemini,
  geminiHomeDe,
  motorGemini,
} from "./provedores/gemini.js";
import { motorDe } from "./provedores/motores.js";
import type { CtxMotor } from "./provedores/motor.js";
import { caixaIdentificada, caixaVaziaNaTela, estadoDaCaixa } from "./sessao/telas.js";

function temp(prefixo: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dgclaw-gemini-${prefixo}-`));
}

function criarCtx(base: string, overrides: Partial<CtxMotor> = {}): CtxMotor {
  const cwd = path.join(base, "casa");
  const hooks = path.join(base, "hooks");
  const estado = path.join(base, "estado");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(hooks, { recursive: true });
  fs.mkdirSync(estado, { recursive: true });
  const cat = carregar();
  return {
    id: "ana",
    slug: "ana",
    papel: "principal",
    doAdmin: false,
    porta: 4300,
    cwd,
    config: {
      name: "Ana",
      cwd,
      initialPrompt: "",
      provider: "gemini-cli",
      permissionMode: "bypassPermissions",
    },
    escolha: { provedor: "gemini", auth: "api", modelo: "gemini-2.5-pro" },
    catalogo: cat,
    env: { HOME: path.join(base, "home"), GEMINI_API_KEY: "AIzaSyTestKey1234567890" },
    chaveDoModoPresente: true,
    variavelDoModo: "GEMINI_API_KEY",
    pastaDeHooks: hooks,
    pastaDeEstado: estado,
    identidade: { arquivo: null, texto: null },
    settings: null,
    nonce: "abcdef1234567890abcdef1234567890",
    canalTelegram: false,
    novoId: null,
    extrasDoMotor: [],
    limpezas: [],
    a: (area) => area,
    ...overrides,
  };
}

test("registro e vocabulário reconhecem gemini e gemini-cli", () => {
  assert.equal(provedorDoVocabulario("gemini"), "gemini");
  assert.equal(provedorDoVocabulario("gemini-cli"), "gemini");
  assert.equal(providerDoRunner("gemini"), "gemini-cli");
  assert.equal(motorDe("gemini"), motorGemini);
  assert.equal(motorGemini.binario, "gemini");
});

test("argsDeAprovacaoDoGemini traduz permissionMode para --approval-mode", () => {
  assert.deepEqual(argsDeAprovacaoDoGemini("bypassPermissions"), ["--approval-mode", "yolo"]);
  assert.deepEqual(argsDeAprovacaoDoGemini("auto"), ["--approval-mode", "auto_edit"]);
  assert.deepEqual(argsDeAprovacaoDoGemini("acceptEdits"), ["--approval-mode", "auto_edit"]);
  assert.deepEqual(argsDeAprovacaoDoGemini("default"), ["--approval-mode", "default"]);
  assert.deepEqual(argsDeAprovacaoDoGemini(undefined), ["--approval-mode", "default"]);
});

test("argsNova e argsRetomar montam flags de aprovação, modelo e --resume", () => {
  const ctx = criarCtx(temp("args"));
  assert.deepEqual(motorGemini.argsNova(ctx), ["--approval-mode", "yolo", "-m", "gemini-2.5-pro"]);
  assert.deepEqual(motorGemini.argsRetomar(ctx, "sess-123"), ["--resume", "sess-123", "--approval-mode", "yolo", "-m", "gemini-2.5-pro"]);
});

test("ambiente do Gemini limpa variáveis concorrentes por modo", () => {
  const cat = carregar();
  const base = {
    PATH: "/usr/bin",
    GEMINI_API_KEY: "AIzaSySecretKey1234567890",
    GOOGLE_API_KEY: "AIzaSyOtherKey1234567890",
    GOOGLE_GENAI_USE_VERTEXAI: "true",
  };
  const ass = montarAmbiente({ base, provedor: "gemini", auth: "assinatura", catalogo: cat, cofre: new Set(["GEMINI_API_KEY"]) });
  assert.equal(ass.env.GEMINI_API_KEY, undefined);
  assert.equal(ass.env.GOOGLE_API_KEY, undefined);
  assert.equal(ass.env.GOOGLE_GENAI_USE_VERTEXAI, undefined);

  const api = montarAmbiente({ base, provedor: "gemini", auth: "api", catalogo: cat, cofre: new Set(["GEMINI_API_KEY"]) });
  assert.equal(api.env.GEMINI_API_KEY, "AIzaSySecretKey1234567890");
  assert.equal(api.chaveDoModoPresente, true);
  assert.equal(api.env.GOOGLE_API_KEY, undefined);
  assert.equal(api.env.GOOGLE_GENAI_USE_VERTEXAI, undefined);
});

test("preparar grava settings isolado com auth, MCP e hooks e limpa na saída", async () => {
  const base = temp("prep");
  const mcpPath = path.join(base, "dgchat.mcp.json");
  fs.writeFileSync(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        dgchat: {
          command: "node",
          args: ["/opt/dgclaw/app/scripts/dgchat-mcp/server.mjs"],
          env: { DGCHAT_AGENT: "principal", OUTRA: "1" },
        },
        remoto: { url: "http://127.0.0.1:9000/mcp" },
      },
    }),
  );
  const idPath = path.join(base, "identidade.md");
  fs.writeFileSync(idPath, "Você é a Ana.");

  const ctx = criarCtx(base, {
    config: {
      name: "Ana",
      cwd: path.join(base, "casa"),
      initialPrompt: "",
      provider: "gemini-cli",
      permissionMode: "bypassPermissions",
      mcpConfig: mcpPath,
    },
    env: {
      HOME: path.join(base, "home"),
      GEMINI_API_KEY: "AIzaSyTestKey1234567890",
      DGCHAT_AGENT: "ana-paralela",
      DGCHAT_OUTBOUND: "/tmp/out.jsonl",
    },
    identidade: { arquivo: idPath, texto: "Você é a Ana." },
  });

  await motorGemini.preparar(ctx);
  assert.equal(ctx.env.GEMINI_CLI_HOME, path.join(ctx.cwd, ".plataforma", "gemini-api", "ana"));
  assert.equal(ctx.env.NO_BROWSER, "true");
  const settingsPath = ctx.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
  assert.ok(settingsPath && fs.existsSync(settingsPath));

  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, any>;
  assert.equal(settings.security.auth.selectedType, "gemini-api-key");
  assert.equal(settings.general.enableAutoUpdate, false);
  assert.equal(settings.mcpServers.dgchat.command, "node");
  assert.equal(settings.mcpServers.dgchat.env.DGCHAT_AGENT, "ana-paralela");
  assert.equal(settings.mcpServers.dgchat.env.OUTRA, "1");
  assert.equal(settings.mcpServers.remoto.httpUrl, "http://127.0.0.1:9000/mcp");
  assert.ok(settings.hooks.SessionStart[0].hooks[0].command.includes("--context-file"));
  assert.ok(settings.hooks.BeforeAgent[0].hooks[0].command.includes("--event UserPromptSubmit"));
  assert.ok(settings.hooks.AfterAgent[0].hooks[0].command.includes("--event Stop"));

  for (const limpar of ctx.limpezas) limpar();
  assert.equal(fs.existsSync(settingsPath), false);
});

test("motivoSemLogin e interpretarStatusDoGemini cobrem api e assinatura", () => {
  const base = temp("login");
  const home = path.join(base, "home");
  fs.mkdirSync(home, { recursive: true });

  const ctxApiSemChave = criarCtx(base, {
    escolha: { provedor: "gemini", auth: "api", modelo: "" },
    chaveDoModoPresente: false,
    env: { HOME: home },
  });
  assert.equal(motorGemini.motivoSemLogin(ctxApiSemChave)?.tipo, "chave");
  assert.equal(interpretarStatusDoGemini({ auth: "api", env: { HOME: home } }).ok, false);

  const ctxApiOk = criarCtx(base, {
    escolha: { provedor: "gemini", auth: "api", modelo: "" },
    chaveDoModoPresente: true,
    env: { HOME: home, GEMINI_API_KEY: "AIzaSyKey1234567890" },
  });
  assert.equal(motorGemini.motivoSemLogin(ctxApiOk), null);
  assert.equal(interpretarStatusDoGemini({ auth: "api", env: ctxApiOk.env }).ok, true);

  const ctxAssSem = criarCtx(base, {
    escolha: { provedor: "gemini", auth: "assinatura", modelo: "" },
    env: { HOME: home },
  });
  assert.equal(motorGemini.motivoSemLogin(ctxAssSem)?.tipo, "login");
  assert.equal(interpretarStatusDoGemini({ auth: "assinatura", env: { HOME: home } }).motivo, "sem_credencial");

  const cred = arquivoCredencialGemini(geminiHomeDe({ auth: "assinatura", env: { HOME: home }, cwd: ctxAssSem.cwd, id: "ana" }));
  fs.mkdirSync(path.dirname(cred), { recursive: true });
  fs.writeFileSync(cred, JSON.stringify({ access_token: "tok" }));
  assert.equal(motorGemini.motivoSemLogin(ctxAssSem), null);
  assert.equal(interpretarStatusDoGemini({ auth: "assinatura", env: { HOME: home } }).ok, true);
});

test("inspecionarSessaoDoGemini e mensagensDaSessaoGemini lêem e mascaram sessões", () => {
  const home = temp("sessoes");
  assert.equal(inspecionarSessaoDoGemini("inexistente", home).estado, "nao-existe");

  const chats = path.join(home, ".gemini", "tmp", "proj-hash", "chats");
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(
    path.join(chats, "session-2026-12-18-abc.json"),
    JSON.stringify({
      sessionId: "gem-sess-42",
      messages: [
        { type: "user", content: "Oi Gemini, minha chave é AIzaSegredoSuperSecreto123456" },
        { type: "gemini", content: [{ text: "Olá! Recebi." }] },
      ],
    }),
  );

  const insp = inspecionarSessaoDoGemini("gem-sess-42", home);
  assert.equal(insp.estado, "achou");
  const msgs = mensagensDaSessaoGemini("gem-sess-42", home, 10, ["AIzaSegredoSuperSecreto123456"]);
  assert.deepEqual(msgs, [
    { role: "user", text: "Oi Gemini, minha chave é [segredo oculto]" },
    { role: "assistant", text: "Olá! Recebi." },
  ]);
});

test("telas.ts reconhece a caixa de composição com marcador '>' do Gemini CLI", () => {
  const bordaCima = "╭" + "─".repeat(60) + "╮";
  const bordaBaixo = "╰" + "─".repeat(60) + "╯";
  const vazia = [bordaCima, "│ >                                                          │", bordaBaixo, "  ~/casa  gemini-2.5-pro"].join("\n");
  assert.equal(caixaIdentificada(vazia, { provedor: "gemini" }), true);
  assert.equal(caixaVaziaNaTela(vazia, { provedor: "gemini" }), true);
  assert.equal(caixaIdentificada(vazia, { provedor: "claude" }), false, "Claude continua exigindo ❯");

  const preenchida = [bordaCima, "│ > teste do gemini                                          │", bordaBaixo, "  ~/casa"].join("\n");
  assert.equal(estadoDaCaixa(preenchida, "teste do gemini", { provedor: "gemini" }), "mesmo-texto");
});

test("runner-gemini-hook.mjs posta no /api/agent-hook e imprime JSON válido no stdout", async () => {
  const base = temp("hook");
  const script = path.join(base, "runner-gemini-hook.mjs");
  const idFile = path.join(base, "identidade.md");
  fs.writeFileSync(script, GEMINI_HOOK_HANDLER_SOURCE, "utf8");
  fs.writeFileSync(idFile, "Regras da Ana", "utf8");

  const recebidos: Array<Record<string, unknown>> = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      recebidos.push(JSON.parse(body));
      res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const porta = (srv.address() as { port: number }).port;

  try {
    const r = await new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [script, "--agent", "ana", "--port", String(porta), "--nonce", "n1", "--event", "SessionStart", "--context-file", idFile],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => { stdout += c; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout }));
      child.stdin.end(JSON.stringify({ session_id: "gem-99", cwd: "/tmp", source: "startup" }));
    });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart");
    assert.equal(out.hookSpecificOutput.additionalContext, "Regras da Ana");
    assert.equal(recebidos.length, 1);
    assert.equal(recebidos[0].sessionId, "gem-99");
    assert.equal(recebidos[0].event, "SessionStart");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
