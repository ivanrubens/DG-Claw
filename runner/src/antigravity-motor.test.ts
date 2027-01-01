import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { montarAmbiente } from "./provedores/ambiente.js";
import { ANTIGRAVITY_HOOK_HANDLER_SOURCE } from "./provedores/antigravity-hook-source.js";
import {
  caminhoTranscriptAntigravity,
  caminhoTranscriptCompletoAntigravity,
  inspecionarSessaoDoAntigravity,
  mensagensDaSessaoAntigravity,
  respostaNoFimDoTranscriptAntigravity,
} from "./provedores/antigravity-sessoes.js";
import {
  antigravityDataDirDe,
  argsDePermissaoDoAntigravity,
  garantirOnboardingDoAntigravity,
  motorAntigravity,
} from "./provedores/antigravity.js";
import { carregar } from "./provedores/catalogo.js";
import { conferirProvedor, interpretarStatusDoAntigravity } from "./provedores/conferido.js";
import { provedorDoVocabulario, providerDoRunner } from "./provedores/escolha.js";
import { motorDe } from "./provedores/motores.js";
import type { CtxMotor } from "./provedores/motor.js";
import { caixaIdentificada, caixaVaziaNaTela, estadoDaCaixa } from "./sessao/telas.js";

function temp(prefixo: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dgclaw-agy-${prefixo}-`));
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
      provider: "antigravity-cli",
      permissionMode: "bypassPermissions",
    },
    escolha: { provedor: "antigravity", auth: "assinatura", modelo: "gemini-4-neon" },
    catalogo: cat,
    env: { HOME: path.join(base, "home"), PATH: process.env.PATH ?? "/usr/bin" },
    chaveDoModoPresente: true,
    variavelDoModo: null,
    pastaDeHooks: hooks,
    pastaDeEstado: estado,
    identidade: { arquivo: null, texto: null },
    settings: null,
    nonce: "fedcba0987654321fedcba0987654321",
    canalTelegram: false,
    novoId: null,
    extrasDoMotor: [],
    limpezas: [],
    a: (area) => area,
    ...overrides,
  };
}

test("registro e vocabulário reconhecem antigravity, antigravity-cli e agy", () => {
  assert.equal(provedorDoVocabulario("antigravity"), "antigravity");
  assert.equal(provedorDoVocabulario("antigravity-cli"), "antigravity");
  assert.equal(provedorDoVocabulario("agy"), "antigravity");
  assert.equal(providerDoRunner("antigravity"), "antigravity-cli");
  assert.equal(motorDe("antigravity"), motorAntigravity);
  assert.equal(motorAntigravity.binario, "agy");
});

test("argsDePermissaoDoAntigravity traduz permissionMode para flags do agy", () => {
  assert.deepEqual(argsDePermissaoDoAntigravity("bypassPermissions"), ["--dangerously-skip-permissions"]);
  assert.deepEqual(argsDePermissaoDoAntigravity("auto"), ["--mode", "auto"]);
  assert.deepEqual(argsDePermissaoDoAntigravity("acceptEdits"), ["--mode", "accept-edits"]);
  assert.deepEqual(argsDePermissaoDoAntigravity("default"), []);
  assert.deepEqual(argsDePermissaoDoAntigravity(undefined), []);
});

test("argsNova e argsRetomar montam --no-server, --model e --conversation", () => {
  const ctx = criarCtx(temp("args"));
  assert.deepEqual(motorAntigravity.argsNova(ctx), ["--no-server", "--dangerously-skip-permissions", "--model", "gemini-4-neon"]);
  assert.deepEqual(motorAntigravity.argsRetomar(ctx, "conv-77"), [
    "--conversation",
    "conv-77",
    "--no-server",
    "--dangerously-skip-permissions",
    "--model",
    "gemini-4-neon",
  ]);
});

test("ambiente do Antigravity limpa GEMINI_API_KEY na assinatura e mantém no modo api", () => {
  const cat = carregar();
  const base = {
    PATH: "/usr/bin",
    GEMINI_API_KEY: "AIzaSySecretKey1234567890",
    GOOGLE_API_KEY: "AIzaSyOtherKey1234567890",
  };
  const ass = montarAmbiente({ base, provedor: "antigravity", auth: "assinatura", catalogo: cat, cofre: new Set(["GEMINI_API_KEY"]) });
  assert.equal(ass.env.GEMINI_API_KEY, undefined);
  assert.equal(ass.env.GOOGLE_API_KEY, undefined);

  const api = montarAmbiente({ base, provedor: "antigravity", auth: "api", catalogo: cat, cofre: new Set(["GEMINI_API_KEY"]) });
  assert.equal(api.env.GEMINI_API_KEY, "AIzaSySecretKey1234567890");
  assert.equal(api.chaveDoModoPresente, true);
  assert.equal(api.env.GOOGLE_API_KEY, undefined);
});

test("preparar grava hooks.json, mcp_config.json preservando existentes e --settings isolado", async () => {
  const base = temp("prep");
  const cwd = path.join(base, "casa");
  fs.mkdirSync(path.join(cwd, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".agents", "hooks.json"), JSON.stringify({ "user-hook": { enabled: true } }));
  fs.writeFileSync(path.join(cwd, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { existente: { command: "echo" } } }));

  const mcpPath = path.join(base, "dgchat.mcp.json");
  fs.writeFileSync(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        dgchat: {
          command: "node",
          args: ["/opt/dgclaw/app/scripts/dgchat-mcp/server.mjs"],
          env: { DGCHAT_AGENT: "principal", EXTRA: "ok" },
        },
        remoto: { url: "http://127.0.0.1:9000/mcp" },
      },
    }),
  );
  const idPath = path.join(base, "identidade.md");
  fs.writeFileSync(idPath, "Você é a Ana no Antigravity.");

  const ctx = criarCtx(base, {
    escolha: { provedor: "antigravity", auth: "api", modelo: "gemini-4-carbon" },
    config: {
      name: "Ana",
      cwd,
      initialPrompt: "",
      provider: "antigravity-cli",
      permissionMode: "bypassPermissions",
      mcpConfig: mcpPath,
    },
    env: {
      HOME: path.join(base, "home"),
      GEMINI_API_KEY: "AIzaSyKey1234567890",
      DGCHAT_AGENT: "ana-card",
      DGCHAT_OUTBOUND: "/tmp/out.jsonl",
    },
    identidade: { arquivo: idPath, texto: "Você é a Ana no Antigravity." },
  });

  await motorAntigravity.preparar(ctx);

  const hooksRaw = fs.readFileSync(path.join(cwd, ".agents", "hooks.json"), "utf8");
  assert.equal(hooksRaw.includes(ctx.nonce), false, "nonce não vaza para .agents/hooks.json");
  const hooksJson = JSON.parse(hooksRaw) as Record<string, any>;
  assert.ok(hooksJson["user-hook"], "preserva hook existente do usuário");
  assert.equal(hooksJson["dgclaw-runner"].enabled, true);
  assert.ok(hooksJson["dgclaw-runner"].SessionStart[0].command.includes("--event SessionStart"));
  assert.ok(hooksJson["dgclaw-runner"].PreInvocation[0].command.includes("--event PreInvocation"));
  assert.equal(hooksJson["dgclaw-runner"].UserPromptSubmit, undefined, "usa PreInvocation nativo em vez de UserPromptSubmit");
  assert.equal(hooksJson["dgclaw-runner"].PreInvocation[0].matcher, undefined);
  assert.ok(hooksJson["dgclaw-runner"].Stop[0].command.includes("--event Stop"));
  assert.equal(ctx.env.DGCLAW_HOOK_AGENT, ctx.id);
  assert.equal(ctx.env.DGCLAW_HOOK_NONCE, ctx.nonce);
  assert.equal(ctx.env.DGCLAW_HOOK_CONTEXT_FILE, idPath);

  const mcpJson = JSON.parse(fs.readFileSync(path.join(cwd, ".agents", "mcp_config.json"), "utf8")) as Record<string, any>;
  assert.ok(mcpJson.mcpServers.existente, "preserva servidor MCP existente");
  assert.equal(mcpJson.mcpServers.dgchat.command, "node");
  assert.equal(mcpJson.mcpServers.dgchat.env.DGCHAT_AGENT, undefined, "DGCHAT_* vem do env do spawn, não fixado no arquivo");
  assert.equal(mcpJson.mcpServers.dgchat.env.EXTRA, "ok");
  assert.equal(mcpJson.mcpServers.remoto.serverUrl, "http://127.0.0.1:9000/mcp");

  const idx = ctx.extrasDoMotor.indexOf("--settings");
  assert.ok(idx >= 0);
  const settingsPath = ctx.extrasDoMotor[idx + 1];
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, any>;
  assert.equal(settings.colorScheme, "terminal");
  assert.deepEqual(settings.trustedWorkspaces, [cwd]);
  assert.equal(settings.modelProvider, "gemini");
  const userSettings = JSON.parse(fs.readFileSync(path.join(base, "home", ".gemini", "antigravity-cli", "settings.json"), "utf8")) as Record<string, any>;
  assert.equal(userSettings.colorScheme, "terminal");
  const onboarding = JSON.parse(fs.readFileSync(path.join(base, "home", ".gemini", "antigravity-cli", "cache", "onboarding.json"), "utf8")) as Record<string, any>;
  assert.equal(onboarding.onboardingComplete, true);
  assert.equal(onboarding.consumerOnboardingComplete, true);

  for (const limpar of ctx.limpezas) limpar();
  assert.equal(fs.existsSync(settingsPath), false);
});

test("garantirOnboardingDoAntigravity preserva campos alheios existentes em cache/onboarding.json", () => {
  const base = temp("onb");
  const ctx = criarCtx(base);
  const cacheDir = path.join(base, "home", ".gemini", "antigravity-cli", "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const onboardingFile = path.join(cacheDir, "onboarding.json");
  fs.writeFileSync(onboardingFile, JSON.stringify({ onboardingComplete: false, campoDoUsuario: "ok" }));

  garantirOnboardingDoAntigravity(ctx);
  const salvo = JSON.parse(fs.readFileSync(onboardingFile, "utf8")) as Record<string, any>;
  assert.equal(salvo.onboardingComplete, true);
  assert.equal(salvo.consumerOnboardingComplete, true);
  assert.equal(salvo.campoDoUsuario, "ok");
});

test("motivoSemLogin e conferirProvedor verificam agy login --status e modo api", async () => {
  const base = temp("status");
  const binDir = path.join(base, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeAgy = path.join(binDir, "agy");
  fs.writeFileSync(
    fakeAgy,
    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 1.5.25; exit 0; fi\nexit \"${FAKE_AGY_EXIT:-0}\"\n",
    { mode: 0o755 },
  );

  const envBase = { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: path.join(base, "home") };

  const okAss = await conferirProvedor({ provedor: "antigravity", auth: "assinatura", env: { ...envBase, FAKE_AGY_EXIT: "0" } });
  assert.equal(okAss.ok, true);
  assert.equal(okAss.metodo, "assinatura");

  const semAss = await conferirProvedor({ provedor: "antigravity", auth: "assinatura", env: { ...envBase, FAKE_AGY_EXIT: "1" } });
  assert.equal(semAss.ok, false);
  assert.equal(semAss.motivo, "sem_credencial");

  const ctxLogado = criarCtx(base, { env: { ...envBase, FAKE_AGY_EXIT: "0" } });
  assert.equal(motorAntigravity.motivoSemLogin(ctxLogado), null);

  const ctxDeslogado = criarCtx(base, { env: { ...envBase, FAKE_AGY_EXIT: "1" } });
  assert.equal(motorAntigravity.motivoSemLogin(ctxDeslogado)?.tipo, "login");

  const okApi = await conferirProvedor({
    provedor: "antigravity",
    auth: "api",
    env: { ...envBase, GEMINI_API_KEY: "AIzaSyKey1234567890" },
  });
  assert.equal(okApi.ok, true);
  assert.equal(interpretarStatusDoAntigravity(null, "api", false).motivo, "sem_credencial");
});

test("inspecionarSessaoDoAntigravity e mensagensDaSessaoAntigravity lêem e mascaram transcript.jsonl", () => {
  const home = temp("brain");
  const dataDir = antigravityDataDirDe({ HOME: home });
  assert.equal(inspecionarSessaoDoAntigravity("sem-id", dataDir).estado, "nao-existe");

  const arq = caminhoTranscriptAntigravity("conv-42", dataDir);
  fs.mkdirSync(path.dirname(arq), { recursive: true });
  fs.writeFileSync(
    arq,
    [
      JSON.stringify({ role: "user", content: "Oi Neon, segredo AIzaSuperSegredo123456" }),
      JSON.stringify({ role: "assistant", content: [{ text: "Olá! Tudo pronto." }] }),
    ].join("\n") + "\n",
  );

  assert.equal(inspecionarSessaoDoAntigravity("conv-42", dataDir).estado, "achou");
  assert.deepEqual(mensagensDaSessaoAntigravity("conv-42", dataDir, 10, ["AIzaSuperSegredo123456"]), [
    { role: "user", text: "Oi Neon, segredo [segredo oculto]" },
    { role: "assistant", text: "Olá! Tudo pronto." },
  ]);

  // Preferência por transcript_full.jsonl e extração de tool_calls do dgchat (direto e call_mcp_tool) + <USER_REQUEST>
  const arqFull = caminhoTranscriptCompletoAntigravity("conv-42", dataDir);
  fs.writeFileSync(
    arqFull,
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2027-01-01T12:00:00Z",
        content: "<USER_REQUEST>\nQual o status?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n{\"ts\":1}\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T12:00:05Z",
        tool_calls: [
          {
            name: "call_mcp_tool",
            args: { ServerName: "dgchat", ToolName: "reply", Arguments: { chat: "c_ana", text: "Tudo verde no servidor." } },
          },
        ],
      }),
    ].join("\n") + "\n",
  );
  const insp = inspecionarSessaoDoAntigravity("conv-42", dataDir);
  assert.equal(insp.estado, "achou");
  if (insp.estado === "achou") assert.equal(insp.arquivo, arqFull);
  assert.deepEqual(mensagensDaSessaoAntigravity("conv-42", dataDir, 10), [
    { role: "user", text: "Qual o status?" },
    { role: "assistant", text: "Tudo verde no servidor." },
  ]);

  const t0 = Date.parse("2027-01-01T11:59:59Z");
  const respTool = respostaNoFimDoTranscriptAntigravity("conv-42", dataDir, t0);
  assert.equal(respTool.estado, "respondeu");

  const tDepois = Date.parse("2027-01-01T12:01:00Z");
  assert.equal(respostaNoFimDoTranscriptAntigravity("conv-42", dataDir, tDepois).estado, "inconclusivo");

  const arqTexto = caminhoTranscriptCompletoAntigravity("conv-43", dataDir);
  fs.mkdirSync(path.dirname(arqTexto), { recursive: true });
  fs.writeFileSync(
    arqTexto,
    [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2027-01-01T12:00:00Z", content: "Oi" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2027-01-01T12:00:02Z", content: "Pronto!" }),
    ].join("\n") + "\n",
  );
  assert.equal(respostaNoFimDoTranscriptAntigravity("conv-43", dataDir, t0).estado, "respondeu");

  const arqErro = caminhoTranscriptCompletoAntigravity("conv-44", dataDir);
  fs.mkdirSync(path.dirname(arqErro), { recursive: true });
  fs.writeFileSync(
    arqErro,
    [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2027-01-01T12:00:00Z", content: "Oi" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "ERROR", created_at: "2027-01-01T12:00:02Z", content: "rate limit 429" }),
    ].join("\n") + "\n",
  );
  const respErro = respostaNoFimDoTranscriptAntigravity("conv-44", dataDir, t0);
  assert.equal(respErro.estado, "erro");
});

test("catálogo do Antigravity inclui Gemini Helium (apelido helium)", () => {
  const cat = carregar();
  const ids = (cat.provedores.antigravity.modelos ?? []).map((m) => m.id);
  assert.ok(ids.includes("gemini-helium"), "gemini-helium presente no catálogo");
});

test("telas.ts reconhece caixa de composição do Antigravity com marcador '>' e bandeja de tarefas", () => {
  const bordaCima = "╭" + "─".repeat(60) + "╮";
  const bordaBaixo = "╰" + "─".repeat(60) + "╯";
  const vazia = [bordaCima, "│ >                                                          │", bordaBaixo, "  Gemini 4 Neon (High)"].join("\n");
  assert.equal(caixaIdentificada(vazia, { provedor: "antigravity" }), true);
  assert.equal(caixaVaziaNaTela(vazia, { provedor: "antigravity" }), true);
  const preenchida = [bordaCima, "│ > oi antigravity                                           │", bordaBaixo, "  Gemini 4 Neon (High)"].join("\n");
  assert.equal(estadoDaCaixa(preenchida, "oi antigravity", { provedor: "antigravity" }), "mesmo-texto");

  // Tela real do agy 1.6.7 com bandeja de tarefas/timer em segundo plano
  const borda = "─".repeat(80);
  const comBandeja = [
    borda,
    ">",
    borda,
    "  ● [19:23:57] 1m timer running",
    borda,
    "? for shortcutsGemini Neon · high · 1 task(s) · /tasks",
  ].join("\n");
  assert.equal(caixaIdentificada(comBandeja, { provedor: "antigravity", linhaDoCursor: 1 }), true);
  assert.equal(caixaVaziaNaTela(comBandeja, { provedor: "antigravity", linhaDoCursor: 1 }), true);

  // Fail-safe: texto livre entre duas bordas continua bloqueando
  const textoLivreEntreBordas = [
    borda,
    ">",
    borda,
    "texto livre do usuario",
    borda,
    "? for shortcutsGemini Neon · high",
  ].join("\n");
  assert.equal(caixaIdentificada(textoLivreEntreBordas, { provedor: "antigravity", linhaDoCursor: 1 }), false);

  // Ocupado ("esc to cancel" no rodapé) continua bloqueando
  const ocupado = [
    borda,
    ">",
    borda,
    "  ● [19:23:57] 1m timer running",
    borda,
    "esc to cancelGemini Neon · high · 1 task(s) · /tasks",
  ].join("\n");
  assert.equal(caixaIdentificada(ocupado, { provedor: "antigravity", linhaDoCursor: 1 }), false);
});

test("runner-antigravity-hook.mjs envia camelCase, subagentId e injectSteps no SessionStart", async () => {
  const base = temp("hook");
  const script = path.join(base, "runner-antigravity-hook.mjs");
  const idFile = path.join(base, "identidade.md");
  fs.writeFileSync(script, ANTIGRAVITY_HOOK_HANDLER_SOURCE, "utf8");
  fs.writeFileSync(idFile, "Instruções da Ana", "utf8");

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

  const rodarHook = (args: string[], input: Record<string, unknown>) =>
    new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [script, ...args], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => { stdout += c; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout }));
      child.stdin.end(JSON.stringify(input));
    });

  try {
    const r1 = await rodarHook(
      ["--agent", "ana", "--port", String(porta), "--nonce", "n1", "--event", "SessionStart", "--context-file", idFile],
      { conversationId: "conv-1", rootConversationId: "conv-1", cwd: "/tmp" },
    );
    assert.equal(r1.status, 0);
    const out1 = JSON.parse(r1.stdout);
    assert.equal(out1.injectSteps[0].systemMessage.systemMessage, "Instruções da Ana");
    assert.equal(recebidos[0].sessionId, "conv-1");
    assert.equal(recebidos[0].subagentId, null);

    const r2 = await rodarHook(
      ["--agent", "ana", "--port", String(porta), "--nonce", "n1", "--event", "PreToolUse"],
      { conversationId: "sub-9", rootConversationId: "conv-1", cwd: "/tmp", toolCall: { id: "tc-1", name: "run_command" } },
    );
    assert.equal(r2.status, 0);
    assert.deepEqual(JSON.parse(r2.stdout), {});
    assert.equal(recebidos[1].sessionId, "conv-1");
    assert.equal(recebidos[1].subagentId, "sub-9");
    assert.equal(recebidos[1].toolName, "run_command");
    assert.equal(recebidos[1].toolUseId, "tc-1");

    // PreInvocation invocationNum=0 vira UserPromptSubmit; invocationNum=1 é ignorado sem POST
    const r3 = await rodarHook(
      ["--agent", "ana", "--port", String(porta), "--nonce", "n1", "--event", "PreInvocation"],
      { conversationId: "conv-1", invocationNum: 0 },
    );
    assert.equal(r3.status, 0);
    assert.equal(recebidos.length, 3);
    assert.equal(recebidos[2].event, "UserPromptSubmit");

    const r4 = await rodarHook(
      ["--agent", "ana", "--port", String(porta), "--nonce", "n1", "--event", "PreInvocation"],
      { conversationId: "conv-1", invocationNum: 1 },
    );
    assert.equal(r4.status, 0);
    assert.deepEqual(JSON.parse(r4.stdout), {});
    assert.equal(recebidos.length, 3, "invocationNum > 0 não dispara POST");

    // Stop com erro vira StopFailure
    const r5 = await rodarHook(
      ["--agent", "ana", "--port", String(porta), "--nonce", "n1", "--event", "Stop"],
      { conversationId: "conv-1", terminationReason: "ERROR", error: "rate_limit" },
    );
    assert.equal(r5.status, 0);
    assert.equal(recebidos.length, 4);
    assert.equal(recebidos[3].event, "StopFailure");
    assert.equal(recebidos[3].error, "rate_limit");
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
