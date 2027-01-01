'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { normaliza } = require('../lib/registro');
const {
  acharTranscriptAntigravity,
  ehTranscriptAntigravity,
  maisRecenteAntigravity,
  criarLeitorAntigravity,
} = require('../lib/antigravity');
const { criarLeitor } = require('../lib/thread');
const { criarLeitorRollout } = require('../lib/rollout');
const { criarConversa } = require('../lib/conversa');

function temp(prefixo) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dgclaw-agy-web-${prefixo}-`));
}

function gravarSessao(dataDir, sid, linhas, arquivo = 'transcript_full.jsonl') {
  const dir = path.join(dataDir, 'brain', sid, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const alvo = path.join(dir, arquivo);
  fs.writeFileSync(alvo, linhas.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return alvo;
}

test('registro: antigravity_dir_host só vale no Admin e com caminho absoluto', () => {
  const base = { runner: 'http://127.0.0.1:4300', agente_id: 'a' };
  const avisos = [];
  const av = (m) => avisos.push(m);
  assert.equal(normaliza({ ...base, slug: 'admin', antigravity_dir_host: '/root/.gemini/antigravity-cli' }, 0, av).agente.antigravity_dir_host, '/root/.gemini/antigravity-cli');
  assert.equal(normaliza({ ...base, slug: 'ana', antigravity_dir_host: '/root/.gemini/antigravity-cli' }, 0, av).agente.antigravity_dir_host, null);
  assert.equal(normaliza({ ...base, slug: 'admin', antigravity_dir_host: 'root/.gemini/antigravity-cli' }, 0, av).agente.antigravity_dir_host, null);
  assert.equal(avisos.length, 2);
});

test('acharTranscriptAntigravity: prefere transcript_full.jsonl, barra atalho para fora e respeita raiz do Admin', () => {
  const base = temp('find');
  const home = path.join(base, 'casa');
  const dataDir = path.join(home, '.gemini', 'antigravity-cli');
  const sid = 'c67dce4d-edfb-4b95-9044-d87b199e5407';
  const curto = gravarSessao(dataDir, sid, [{ type: 'USER_INPUT', content: 'x' }], 'transcript.jsonl');
  const agente = { slug: 'ana', nome: 'Ana', tipo: 'agente', chat_id: 'c_ana', home_host: home, home_container: '/home/agente' };

  const r1 = acharTranscriptAntigravity(agente, sid, '/home/agente/.gemini/antigravity-cli');
  assert.equal(r1.arquivo, fs.realpathSync(curto));
  assert.equal(ehTranscriptAntigravity(r1.arquivo), true);

  const cheio = gravarSessao(dataDir, sid, [{ type: 'USER_INPUT', content: 'completo' }], 'transcript_full.jsonl');
  const r2 = acharTranscriptAntigravity(agente, sid, '/home/agente/.gemini/antigravity-cli');
  assert.equal(r2.arquivo, fs.realpathSync(cheio), 'prefere transcript_full.jsonl');

  // Symlink para fora da casa é recusado
  const fora = path.join(base, 'segredo.jsonl');
  fs.writeFileSync(fora, '{"type":"USER_INPUT","content":"segredo"}\n');
  const sidLink = '11111111-2222-3333-4444-555555555555';
  const logsLink = path.join(dataDir, 'brain', sidLink, '.system_generated', 'logs');
  fs.mkdirSync(logsLink, { recursive: true });
  fs.symlinkSync(fora, path.join(logsLink, 'transcript_full.jsonl'));
  const rLink = acharTranscriptAntigravity(agente, sidLink, null);
  assert.equal(rLink.arquivo, null);
  assert.match(rLink.erro, /aponta, por atalho/);

  // Id inválido (path traversal) é recusado
  assert.equal(acharTranscriptAntigravity(agente, '../fora', null).arquivo, null);

  // Admin com antigravity_dir_host fora da casa funciona; agente comum com o mesmo campo é recusado
  const agyAdmin = path.join(base, 'root-agy');
  const sidAdmin = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const arqAdmin = gravarSessao(agyAdmin, sidAdmin, [{ type: 'USER_INPUT', content: 'oi' }]);
  const admin = { slug: 'admin', nome: 'Admin', tipo: 'admin', chat_id: 'c_admin', home_host: home, home_container: home, antigravity_dir_host: agyAdmin };
  assert.equal(acharTranscriptAntigravity(admin, sidAdmin, agyAdmin).arquivo, fs.realpathSync(arqAdmin));

  const agenteForjado = { ...agente, antigravity_dir_host: agyAdmin };
  const rForj = acharTranscriptAntigravity(agenteForjado, sidAdmin, agyAdmin);
  assert.equal(rForj.arquivo, null);
  assert.match(rForj.erro, /cai fora da casa/);
});

test('criarLeitorAntigravity: lê USER_INPUT, dgchat__reply sem duplicar, fallback de texto final, rotina e incremental', () => {
  const base = temp('leitor');
  const dataDir = path.join(base, '.gemini', 'antigravity-cli');
  const sid = '22222222-3333-4444-5555-666666666666';
  const agente = { slug: 'ana', nome: 'Ana', tipo: 'agente', chat_id: 'c_ana', home_host: base, home_container: '/home/agente' };

  const arq = gravarSessao(dataDir, sid, [
    {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2027-01-01T12:00:00Z',
      content: '<dgchat from="Ivan" chat="c_ana" msg="m1" ts="2027-01-01T12:00:00Z">Oi Ana</dgchat>',
    },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T12:00:02Z',
      content: 'Vou rodar um comando primeiro.',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la' } }],
    },
    {
      step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T12:00:03Z',
      tool_calls: [{ name: 'mcp_dgchat_reply', args: { chat: 'c_ana', text: 'Olá Ivan!' } }],
    },
    {
      step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T12:00:04Z',
      content: 'Respondi ao dono pelo dgchat.',
    },
    // Turno 2: sem tool dgchat -> vale o texto final
    {
      step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2027-01-01T12:01:00Z',
      content: '<dgchat from="Ivan" chat="c_ana" msg="m2" ts="2027-01-01T12:01:00Z">Tudo certo?</dgchat>',
    },
    {
      step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T12:01:02Z',
      content: 'Tudo ótimo por aqui!',
    },
    // Turno 3: rotina (<plataforma>) -> texto solto não aparece, só dgchat_reply
    {
      step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2027-01-01T12:02:00Z',
      content: '<plataforma recado="rotina">Verifique a fila</plataforma>',
    },
    {
      step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T12:02:02Z',
      content: 'Nada a avisar.',
    },
  ]);

  const registrados = [];
  const leitor = criarLeitorAntigravity({
    log: () => {},
    tz: 'America/Sao_Paulo',
    midia: { registrar: (slug, arq) => { registrados.push({ slug, arq }); return 'm1'; } },
  });
  const r1 = leitor.ler(arq, agente);
  assert.deepEqual(
    r1.eventos.map((e) => [e.origin, e.quem, e.text]),
    [
      ['dono', 'Ivan', 'Oi Ana'],
      ['agente', 'agente', 'Olá Ivan!'],
      ['dono', 'Ivan', 'Tudo certo?'],
      ['agente', 'agente', 'Tudo ótimo por aqui!'],
    ],
  );

  // Leitura incremental com nova linha e tool em andamento
  fs.appendFileSync(arq, JSON.stringify({
    step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2027-01-01T12:03:00Z',
    tool_calls: [{ name: 'run_command', args: { CommandLine: 'git status' } }],
  }) + '\n');
  leitor.ler(arq, agente);
  const pend = leitor.pendente(arq, agente.slug);
  assert.ok(pend && pend.comando.includes('git status'));

  fs.appendFileSync(arq, JSON.stringify({
    step_index: 9, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2027-01-01T12:03:01Z', content: 'ok',
  }) + '\n');
  leitor.ler(arq, agente);
  assert.equal(leitor.pendente(arq, agente.slug), null);
});

test('conversa.thread() integra com Antigravity para Admin e fallback maisRecenteAntigravity', async () => {
  const base = temp('conv');
  const home = path.join(base, 'admin');
  const agyDir = path.join(base, 'root-agy');
  fs.mkdirSync(home, { recursive: true });
  const sid = '33333333-4444-5555-6666-777777777777';
  gravarSessao(agyDir, sid, [
    {
      step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2027-01-01T12:10:00Z',
      content: '<dgchat from="Ivan" chat="c_admin" msg="m10" ts="2027-01-01T12:10:00Z">Criar agente</dgchat>',
    },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2027-01-01T12:10:02Z',
      tool_calls: [{ name: 'mcp__dgchat__reply', args: { chat: 'c_admin', text: 'Bora criar!' } }],
    },
  ]);

  const admin = {
    slug: 'admin', nome: 'Admin', tipo: 'admin', provedor: 'antigravity', chat_id: 'c_admin',
    home_host: home, home_container: home, antigravity_dir_host: agyDir,
    transcripts_dir: path.join(agyDir, 'brain'),
  };
  const runner = {
    estado: async () => ({
      ok: true,
      estado: { status: 'idle', sessionId: sid, antigravityDataDir: agyDir, emUso: { provedor: 'antigravity', auth: 'assinatura' } },
    }),
  };
  const conversa = criarConversa({
    config: { tz: 'America/Sao_Paulo' },
    runner,
    leitor: criarLeitor({ log: () => {}, tz: 'America/Sao_Paulo' }),
    leitorRollout: criarLeitorRollout({ log: () => {}, tz: 'America/Sao_Paulo' }),
    log: () => {},
  });

  const t = await conversa.thread(admin);
  assert.equal(t.avisos.length, 0);
  assert.deepEqual(t.msgs.map((m) => [m.origin, m.quem, m.text]), [['dono', 'Ivan', 'Criar agente'], ['agente', 'agente', 'Bora criar!']]);
  assert.ok(maisRecenteAntigravity(admin));
});

test('criarLeitorAntigravity: desembrulha <USER_REQUEST> e lê call_mcp_tool (dgchat reply/send_file e whatsapp_reply)', () => {
  const base = temp('call-mcp');
  const dataDir = path.join(base, '.gemini', 'antigravity-cli');
  const sid = '44444444-5555-6666-7777-888888888888';
  const upload = path.join(base, 'uploads', 'relatorio.html');
  fs.mkdirSync(path.dirname(upload), { recursive: true });
  fs.writeFileSync(upload, '<h1>Relatório</h1>');

  const agente = { slug: 'ana', nome: 'Ana', tipo: 'agente', chat_id: 'c_ana', home_host: base, home_container: '/home/agente' };
  const arq = gravarSessao(dataDir, sid, [
    {
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2027-01-01T13:00:00Z',
      content: '<USER_REQUEST>\n<dgchat from="Ivan" chat="c_ana" msg="m10" ts="2027-01-01T13:00:00Z">Gera o relatório</dgchat>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nfoo\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T13:00:03Z',
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: { ServerName: 'dgchat', ToolName: 'reply', Arguments: { chat: 'c_ana', text: 'Aqui está a resposta via call_mcp_tool!' } },
        },
        {
          name: 'call_mcp_tool',
          args: { ServerName: 'dgchat', ToolName: 'send_file', Arguments: { chat: 'c_ana', path: '/home/agente/uploads/relatorio.html', caption: 'Segue arquivo' } },
        },
      ],
    },
    {
      step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2027-01-01T13:01:00Z',
      content: '<USER_REQUEST>\n<plataforma recado="ronda">Checar fila</plataforma>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nbar\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T13:01:02Z',
      content: 'Texto interno da ronda que não deve vazar.',
    },
    {
      step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: '2027-01-01T13:02:00Z',
      content: '<USER_REQUEST>\n<canal-externo origem="whatsapp" de="+5511999990000" msg="wa1" ts="2027-01-01T13:02:00Z">Oi no zap</canal-externo>\n</USER_REQUEST>',
    },
    {
      step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2027-01-01T13:02:02Z',
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: { ServerName: 'dgchat', ToolName: 'whatsapp_reply', Arguments: { to: '+5511999990000', texto: 'Oi de volta no zap!' } },
        },
      ],
    },
  ]);

  const registrados = [];
  const leitor = criarLeitorAntigravity({
    log: () => {},
    tz: 'America/Sao_Paulo',
    midia: { registrar: (slug, arq) => { registrados.push({ slug, arq }); return 'm1'; } },
  });
  const r = leitor.ler(arq, agente);
  assert.deepEqual(
    r.eventos.map((e) => [e.origin, e.via || 'plataforma', e.text]),
    [
      ['dono', 'plataforma', 'Gera o relatório'],
      ['agente', 'plataforma', 'Aqui está a resposta via call_mcp_tool!'],
      ['agente', 'plataforma', 'Segue arquivo'],
      ['dono', 'whatsapp', 'Oi no zap'],
      ['agente', 'whatsapp', 'Oi de volta no zap!'],
    ],
  );
});
