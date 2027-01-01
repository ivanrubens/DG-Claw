'use strict';
// A conversa de um agente que roda com o motor Antigravity CLI (`agy`).
//
// O Antigravity grava cada conversa em:
//   <dataDir>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
//   (e o resumo rolante em transcript.jsonl), uma linha JSON por passo com `type`,
//   `source`, `status`, `created_at`, `content` e `tool_calls`.
//
// Este módulo localiza esse arquivo dentro das raízes permitidas (confinado por realpath)
// e o traduz para as MESMAS mensagens que os leitores de Claude (thread.js) e Codex
// (rollout.js) entregam ao DG Claw Web.
//
// Regra de duplicata por turno (igual à do Codex):
//   - fala do dono: passo `USER_INPUT` com `<dgchat ...>` ou `<canal-externo ...>`;
//   - fala do agente: chamada de tool MCP `dgchat` (`reply` / `send_file`) ou WhatsApp
//     (`whatsapp_reply` / `whatsapp_send_file`) em `PLANNER_RESPONSE.tool_calls`;
//   - se o turno do dono não chamou nenhuma tool de envio, vale o texto final (`content`)
//     de `PLANNER_RESPONSE` sem `tool_calls` pendentes.

const fs = require('node:fs');
const path = require('node:path');
const { criarMontagem, lerIncremental, parseDgchat, parseCanalExterno, paraHost } = require('./thread');
const { confinar } = require('./rollout');
const { descreveUso } = require('./trilha');

const RX_SESSAO = /^[A-Za-z0-9_-]{8,80}$/;
const POKE = /\/tmp\/dgclaw-poke-([a-zA-Z0-9_.-]+?)-\d{8}-\d{6}\.txt/;
const ARQUIVOS_TRANSCRIPT = ['transcript_full.jsonl', 'transcript.jsonl'];
const NOMES_SHELL = new Set(['run_command', 'exec_command', 'shell', 'shell_command', 'bash', 'Bash']);
const RE_TOOL_DGCHAT_TEXTO = /(?:^|__|_|[:.])dgchat(?:__|_)reply$/i;
const RE_TOOL_DGCHAT_ARQUIVO = /(?:^|__|_|[:.])dgchat(?:__|_)send_file$/i;
const RE_TOOL_WA_TEXTO = /(?:^|__|_|[:.])whatsapp_reply$/i;
const RE_TOOL_WA_ARQUIVO = /(?:^|__|_|[:.])whatsapp_send_file$/i;

function realOuNull(p) { try { return fs.realpathSync.native(p); } catch (_) { return null; } }

/** Reconhece um arquivo de transcript do Antigravity pelo nome e subcaminho fixo `.system_generated/logs/`. */
function ehTranscriptAntigravity(caminho) {
  const s = String(caminho || '');
  const base = path.basename(s);
  if (base !== 'transcript_full.jsonl' && base !== 'transcript.jsonl') return false;
  const norm = s.split(path.sep).join('/');
  return norm.includes('/brain/') && norm.includes('/.system_generated/logs/');
}

/**
 * As raízes (caminhos do host) onde um transcript do Antigravity pode ser lido:
 * a casa do agente e, só no Admin, `antigravity_dir_host` (ou a pasta-pai de `transcripts_dir`
 * quando aponta para `.../antigravity-cli/brain`). Agente de container nunca ganha raiz extra.
 */
function raizesDoAntigravity(agente) {
  const raizes = [];
  const add = (p) => { if (typeof p === 'string' && path.isAbsolute(p) && !raizes.includes(p)) raizes.push(p); };
  if (agente && agente.home_host) add(agente.home_host);
  if (agente && agente.tipo === 'admin') {
    if (agente.antigravity_dir_host) add(agente.antigravity_dir_host);
    if (typeof agente.transcripts_dir === 'string' && path.isAbsolute(agente.transcripts_dir)) {
      const norm = agente.transcripts_dir.split(path.sep).join('/').replace(/\/+$/, '');
      if (norm.endsWith('/antigravity-cli/brain')) add(path.dirname(agente.transcripts_dir));
      else add(agente.transcripts_dir);
    }
  }
  return raizes;
}

function antigravityDirNoHost(agente, dataDir) {
  const raizes = raizesDoAntigravity(agente);
  if (!raizes.length) {
    return { erro: `O runner informou o diretório do Antigravity ${dataDir}, mas o registro de ${agente.nome} não tem home_host para traduzir esse caminho.` };
  }
  const dir = path.resolve(paraHost(dataDir, agente));
  const raiz = raizes.find((r) => { const b = path.resolve(r); return dir === b || dir.startsWith(b + path.sep); });
  if (!raiz) {
    return { erro: `O diretório do Antigravity que o runner informou (${dataDir}) cai fora da casa do agente (${path.resolve(raizes[0])}). Recusei por segurança e não li nada dali.` };
  }
  if (!realOuNull(dir)) return { dir, raiz };
  const c = confinar(dir, raiz, 'a pasta de dados do Antigravity');
  if (c.erro) return { erro: c.erro };
  return { dir: c.real, raiz };
}

function dirsCandidatos(agente, antigravityDataDir) {
  const dirs = [];
  if (typeof antigravityDataDir === 'string' && antigravityDataDir.trim()) {
    const t = antigravityDirNoHost(agente, antigravityDataDir.trim());
    if (t.erro) return { dirs: [], erro: t.erro };
    dirs.push({ dir: t.dir, raiz: t.raiz });
    return { dirs, erro: null };
  }
  if (agente && agente.home_host) {
    dirs.push({ dir: path.join(path.resolve(agente.home_host), '.gemini', 'antigravity-cli'), raiz: agente.home_host });
  }
  for (const r of raizesDoAntigravity(agente)) {
    if (agente && r === agente.home_host) continue;
    dirs.push({ dir: r, raiz: r });
  }
  if (!dirs.length) return { dirs: [], erro: `O registro de ${agente ? agente.nome : 'agente'} não tem home_host, então não sei onde ficam as conversas do Antigravity.` };
  return { dirs, erro: null };
}

/**
 * Localiza `transcript_full.jsonl` (ou `transcript.jsonl`) da sessão `sessionId`.
 * Devolve `{ arquivo, procurados, erro }`, sempre confinado via `realpath`.
 */
function acharTranscriptAntigravity(agente, sessionId, antigravityDataDir) {
  const procurados = [];
  const recusados = [];
  if (!RX_SESSAO.test(String(sessionId || ''))) {
    return { arquivo: null, procurados, erro: `O id da sessão (${String(sessionId || '').slice(0, 40)}) não parece um id do Antigravity.` };
  }
  const { dirs, erro } = dirsCandidatos(agente, antigravityDataDir);
  if (erro) return { arquivo: null, procurados, erro };

  const reais = new Map();
  for (const d of dirs) {
    if (!reais.has(d.raiz)) reais.set(d.raiz, realOuNull(d.raiz));
    const raizReal = reais.get(d.raiz);
    if (!raizReal) {
      if (agente && d.raiz === agente.home_host) {
        return { arquivo: null, procurados, erro: `Não consegui resolver (realpath) a casa do agente ${agente.nome} (${agente.home_host}). Nada foi lido.` };
      }
      continue;
    }
    const logsDir = path.join(d.dir, 'brain', sessionId, '.system_generated', 'logs');
    procurados.push(logsDir);
    for (const nome of ARQUIVOS_TRANSCRIPT) {
      const cand = path.join(logsDir, nome);
      if (!fs.existsSync(cand)) continue;
      const c = confinar(cand, raizReal, 'o transcript do Antigravity');
      if (c.erro) { recusados.push(c.erro); continue; }
      return { arquivo: c.real, procurados };
    }
  }
  if (recusados.length) return { arquivo: null, procurados, erro: recusados.join(' ') };
  return { arquivo: null, procurados };
}

/** Acha o transcript do Antigravity mais recente por mtime, dentro das raízes permitidas. */
function maisRecenteAntigravity(agente) {
  const { dirs, erro } = dirsCandidatos(agente, null);
  if (erro) return null;
  let melhor = null;
  let mt = -1;
  for (const d of dirs) {
    const raizReal = realOuNull(d.raiz);
    if (!raizReal) continue;
    const brainDir = path.join(d.dir, 'brain');
    let sessoes = [];
    try { sessoes = fs.readdirSync(brainDir, { withFileTypes: true }); } catch (_) { continue; }
    for (const s of sessoes) {
      if (!s.isDirectory() || !RX_SESSAO.test(s.name)) continue;
      const logsDir = path.join(brainDir, s.name, '.system_generated', 'logs');
      for (const nome of ARQUIVOS_TRANSCRIPT) {
        const cand = path.join(logsDir, nome);
        if (!fs.existsSync(cand)) continue;
        const c = confinar(cand, raizReal, 'o transcript do Antigravity');
        if (c.erro) break;
        try {
          const st = fs.statSync(c.real);
          if (st.mtimeMs > mt) { mt = st.mtimeMs; melhor = c.real; }
        } catch (_) { /* sumiu entre existsSync e statSync */ }
        break; // se achou transcript_full.jsonl nesta sessão, não olha transcript.jsonl dela
      }
    }
  }
  return melhor;
}

// ── leitura incremental do transcript ──────────────────────────────────────

function argumentosDe(a) {
  if (a && typeof a === 'object' && !Array.isArray(a)) return a;
  if (typeof a === 'string') { try { const o = JSON.parse(a); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (_) { return {}; } }
  return {};
}

function extrairConteudo(v) {
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) {
    return v
      .map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' && typeof x.text === 'string' ? x.text : ''))
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

function desembrulharUserRequest(texto) {
  const t = String(texto || '').trim();
  if (!t.startsWith('<USER_REQUEST>')) return t;
  const fim = t.indexOf('</USER_REQUEST>');
  if (fim >= 0) return t.slice('<USER_REQUEST>'.length, fim).trim();
  return t
    .replace(/^<USER_REQUEST>\s*/, '')
    .replace(/\n<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*$/, '')
    .trim();
}

function criarLeitorAntigravity({ log, tz, midia }) {
  const estados = new Map();
  const m = criarMontagem({ tz, midia, log });

  function novoEstado() {
    return {
      trilhaPend: null, // { ep, uso } do último comando em execução
      offset: 0, ino: null, eventos: [], versao: 0, ultimoEp: 0, msgsVistas: new Set(), restoParcial: Buffer.alloc(0),
      turno: null, // { dono, origin, temChamada, final: { ep, text } | null }
      chatCorrente: '',
    };
  }

  function soltaFinal(estado, agente) {
    const t = estado.turno;
    if (!t || !t.final) return;
    const f = t.final;
    t.final = null;
    if (!t.dono || t.temChamada) return;
    m.empurra(estado, agente, { ep: f.ep, origin: 'agente', text: f.text, caminhos: [], via: 'plataforma', quem: 'agente' });
  }

  function abreTurno(estado, agente, dono, origin) {
    soltaFinal(estado, agente);
    estado.turno = { dono, origin, temChamada: false, final: null };
  }

  function classificaToolEnvio(nome) {
    if (RE_TOOL_DGCHAT_TEXTO.test(nome)) return { whatsapp: false, arquivo: false };
    if (RE_TOOL_DGCHAT_ARQUIVO.test(nome)) return { whatsapp: false, arquivo: true };
    if (RE_TOOL_WA_TEXTO.test(nome)) return { whatsapp: true, arquivo: false };
    if (RE_TOOL_WA_ARQUIVO.test(nome)) return { whatsapp: true, arquivo: true };
    return null;
  }

  function resolverChamadaEnvio(nome, inp) {
    if (nome === 'call_mcp_tool') {
      const server = String(inp.ServerName || inp.serverName || '').trim().toLowerCase();
      const tool = String(inp.ToolName || inp.toolName || '').trim().toLowerCase();
      if (server === 'dgchat' || (tool.startsWith('whatsapp_') && (server === 'dgchat' || server === 'whatsapp'))) {
        const args = argumentosDe(inp.Arguments !== undefined ? inp.Arguments : inp.arguments);
        if (tool === 'reply') return { whatsapp: false, arquivo: false, args };
        if (tool === 'send_file') return { whatsapp: false, arquivo: true, args };
        if (tool === 'whatsapp_reply') return { whatsapp: true, arquivo: false, args };
        if (tool === 'whatsapp_send_file') return { whatsapp: true, arquivo: true, args };
      }
      return null;
    }
    const direta = classificaToolEnvio(nome);
    return direta ? { ...direta, args: inp } : null;
  }

  function processaLinha(estado, agente, linha) {
    if (!linha.trim()) return;
    let o;
    try { o = JSON.parse(linha); } catch (_) { return; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return;

    const tipo = String(o.type || o.role || '').toUpperCase();
    const ep = m.epDe(o.created_at || o.timestamp, estado);

    if (tipo === 'GENERIC') {
      estado.trilhaPend = null;
      return;
    }

    if (tipo === 'USER_INPUT' || tipo === 'USER' || tipo === 'HUMAN') {
      estado.trilhaPend = null;
      const txt = desembrulharUserRequest(extrairConteudo(o.content !== undefined ? o.content : o.text !== undefined ? o.text : o.message));
      if (!txt) return;
      const dg = parseDgchat(txt);
      if (dg) {
        estado.chatCorrente = dg.attrs.chat;
        abreTurno(estado, agente, dg.attrs.chat === agente.chat_id, 'dono');
        if (dg.attrs.chat !== agente.chat_id) return;
        if (dg.attrs.msg) {
          if (estado.msgsVistas.has(dg.attrs.msg)) return;
          estado.msgsVistas.add(dg.attrs.msg);
        }
        m.empurraDono(estado, agente, dg, ep);
        return;
      }
      const ce = parseCanalExterno(txt);
      if (ce) {
        abreTurno(estado, agente, true, 'dono');
        if (ce.attrs.msg) {
          const k = 'wa:' + ce.attrs.msg;
          if (estado.msgsVistas.has(k)) return;
          estado.msgsVistas.add(k);
        }
        m.empurraDonoWhatsapp(estado, agente, ce, ep);
        return;
      }
      if (txt.startsWith('<plataforma ') || POKE.test(txt)) {
        abreTurno(estado, agente, false, 'rotina');
      }
      return;
    }

    if (tipo === 'PLANNER_RESPONSE' || tipo === 'ASSISTANT' || tipo === 'MODEL') {
      const calls = Array.isArray(o.tool_calls) ? o.tool_calls : [];
      for (const tc of calls) {
        if (!tc || typeof tc !== 'object') continue;
        const nome = String(tc.name || '');
        const inp = argumentosDe(tc.args !== undefined ? tc.args : tc.arguments);
        if (NOMES_SHELL.has(nome)) {
          const cmd = String(inp.CommandLine || inp.command || inp.cmd || '');
          const uso = descreveUso('Bash', { command: cmd });
          if (uso) estado.trilhaPend = { ep, uso };
          continue;
        }
        const envio = resolverChamadaEnvio(nome, inp);
        if (!envio) continue;
        if (estado.turno) estado.turno.temChamada = true;
        const origin = estado.turno && estado.turno.origin === 'rotina' ? 'rotina' : 'agente';
        if (envio.whatsapp) {
          m.empurraAgenteWhatsapp(estado, agente, { ep, origin, arquivo: envio.arquivo, inp: envio.args });
          continue;
        }
        const chat = envio.args.chat || estado.chatCorrente || agente.chat_id;
        if (chat !== agente.chat_id) continue;
        m.empurraAgente(estado, agente, { ep, origin, arquivo: envio.arquivo, inp: envio.args });
      }
      if (calls.length === 0) {
        estado.trilhaPend = null;
        const txt = extrairConteudo(o.content !== undefined ? o.content : o.text !== undefined ? o.text : o.message);
        if (txt && estado.turno && estado.turno.dono && !estado.turno.temChamada) {
          estado.turno.final = { ep, text: txt };
          if (!o.status || String(o.status).toUpperCase() === 'DONE') soltaFinal(estado, agente);
        }
      }
    }
  }

  function ler(caminho, agente) {
    return lerIncremental({
      estados, caminho, agente, novoEstado,
      processaLinha: (estado, linha) => processaLinha(estado, agente, linha),
      aoFimDaLeitura: (estado) => soltaFinal(estado, agente),
    });
  }

  function pendente(caminho, slug) {
    const estado = estados.get(`${slug}|${caminho}`);
    if (!estado || !estado.trilhaPend) return null;
    const { uso } = estado.trilhaPend;
    return { ferramenta: uso.ferramenta, titulo: uso.titulo, comando: uso.comando };
  }

  return { ler, pendente, esquece(caminho, slug) { estados.delete(`${slug}|${caminho}`); } };
}

module.exports = {
  acharTranscriptAntigravity,
  ehTranscriptAntigravity,
  maisRecenteAntigravity,
  raizesDoAntigravity,
  criarLeitorAntigravity,
};
