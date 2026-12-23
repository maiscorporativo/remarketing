/**
 * Equipe comercial: UMA fila de rodízio para tudo.
 *
 * Cada lead ganha uma "dona" (vendedora) no momento em que recebe o WhatsApp automático.
 * Daí em diante, tudo sobre aquele lead vai para ela:
 *   - alerta de lead interessado (o lead tocou no botão do fluxo → n8n → POST /api/alerta-lead);
 *   - aviso do dia seguinte (todo dia, a partir de ACOMPANHAMENTO_HORA, para quem recebeu o WhatsApp antes de hoje).
 * Quem está em ACOMPANHAMENTO_COPIA (Marcelo e Paulo) recebe cópia de tudo.
 * Se a mensagem não chegar para a dona, vai para a próxima vendedora, que passa a ser a dona do lead.
 */
import { config } from './config.js';
import { db, getState, setState } from './db.js';
import { enviarTextoEquipe } from './senders.js';
import { registrar } from './eventos.js';
import { toWhatsapp, phoneKey } from './phone.js';
import { registrarFormulario, utmsDaUrl } from './diretoria.js';

for (const sql of [
  'ALTER TABLE contatos ADD COLUMN vendedora TEXT',
  'ALTER TABLE contatos ADD COLUMN vendedora_em TEXT',
  'ALTER TABLE contatos ADD COLUMN alerta_em TEXT',
  'ALTER TABLE contatos ADD COLUMN acompanhamento_em TEXT',
  'ALTER TABLE contatos ADD COLUMN acompanhamento_tentativas INTEGER DEFAULT 0',
  'ALTER TABLE contatos ADD COLUMN crm_deal_id TEXT',
  'ALTER TABLE contatos ADD COLUMN crm_contact_id TEXT',
]) { try { db.exec(sql); } catch { /* já existe */ } }

// ids do negócio e do contato no CRM: grava no disparo; para os leads antigos, recupera o do negócio do relatório ("Negócio criado · id ...")
export const salvarDealId = (leadId, dealId, contactId) => {
  if (!leadId) return;
  if (dealId) db.prepare('UPDATE contatos SET crm_deal_id = ? WHERE lead_id = ?').run(String(dealId), leadId);
  if (contactId) db.prepare('UPDATE contatos SET crm_contact_id = ? WHERE lead_id = ?').run(String(contactId), leadId);
};
try {
  const evs = db.prepare(`SELECT e.lead_id, e.mensagem FROM eventos e JOIN contatos c ON c.lead_id = e.lead_id
    WHERE c.crm_deal_id IS NULL AND e.servico = 'crm' AND e.nivel = 'ok' AND e.mensagem LIKE '%· id %' ORDER BY e.em`).all();
  for (const e of evs) { const m = /· id ([\w-]+)\s*$/.exec(e.mensagem); if (m) salvarDealId(e.lead_id, m[1]); }
} catch { /* tabela de eventos ainda não existe */ }

// Dona dos leads de FORA do remarketing (formulários do portal, botão de atendimento), guardada pelo telefone:
// a mesma pessoa enviando de novo cai sempre com a mesma vendedora. formulario_em = último formulário recebido.
db.exec(`CREATE TABLE IF NOT EXISTS donas_telefone (tel TEXT PRIMARY KEY, vendedora TEXT NOT NULL, em TEXT NOT NULL, formulario_em TEXT)`);
const donaPorTelefone = db.prepare('SELECT * FROM donas_telefone WHERE tel = ?');
const gravarDonaTelefone = db.prepare(`INSERT INTO donas_telefone (tel, vendedora, em) VALUES (?, ?, ?)
  ON CONFLICT(tel) DO UPDATE SET vendedora = excluded.vendedora`);
const gravarFormulario = db.prepare('UPDATE donas_telefone SET formulario_em = ? WHERE tel = ?');
try { // alertas que já saíram antes desta tabela existir: vale a PRIMEIRA vendedora que recebeu
  if (!db.prepare('SELECT 1 FROM donas_telefone LIMIT 1').get()) {
    const evs = db.prepare(`SELECT em, acao, telefone, mensagem FROM eventos WHERE nivel = 'ok' AND servico = 'botconversa'
      AND acao IN ('Alerta de formulário do portal', 'Alerta de lead interessado') ORDER BY em`).all();
    const ins = db.prepare('INSERT OR IGNORE INTO donas_telefone (tel, vendedora, em) VALUES (?, ?, ?)');
    for (const e of evs) {
      const k = phoneKey(e.telefone);
      const m = /(?:→|Enviado para) (\S+) \(/.exec(e.mensagem || '');
      if (!k || !m) continue;
      ins.run(k, m[1], e.em);
      if (e.acao === 'Alerta de formulário do portal') gravarFormulario.run(e.em, k);
    }
  }
} catch { /* tabela de eventos ainda não existe */ }

const MAX_TENTATIVAS = 3;
const BRT = -3 * 36e5; // Brasília, sem horário de verão
const now = () => new Date().toISOString();
const vendedoras = () => config.acompanhamento.vendedoras;

const fmt = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', ' às');
};

// ---------------------------------------------------------------- a fila (rodízio)
const salvarDona = db.prepare('UPDATE contatos SET vendedora = ?, vendedora_em = ? WHERE lead_id = ?');

/** Próxima vendedora da fila (e avança a fila) */
function proximaDaFila() {
  const v = vendedoras();
  const pos = getState('rodizioPos', 0) % v.length;
  setState('rodizioPos', (pos + 1) % v.length);
  return v[pos];
}

/** Dona do lead; se ainda não tem (ou a dona saiu da lista), sorteia pela fila e grava. Síncrono: sem corrida entre envios. */
export function donaDoLead(p) {
  if (!vendedoras().length) return null;
  const atual = vendedoras().find((v) => v.nome === p.vendedora);
  if (atual) return atual;
  const v = proximaDaFila();
  if (p.lead_id) salvarDona.run(v.nome, now(), p.lead_id);
  p.vendedora = v.nome;
  return v;
}

/**
 * Envia `montar(vendedora)` para a dona; se não chegar, tenta as outras na ordem da fila.
 * Quem recebeu vira a dona. Devolve a vendedora que recebeu, ou null.
 */
async function enviarParaDona(p, montar, acao, origem) {
  const v = vendedoras();
  const dona = donaDoLead(p);
  if (!dona) return null;
  const i = v.indexOf(dona);
  for (let k = 0; k < v.length; k++) {
    const vend = v[(i + k) % v.length];
    try {
      await enviarTextoEquipe(vend.phone, montar(vend));
      if (vend !== dona && p.lead_id) { salvarDona.run(vend.nome, now(), p.lead_id); p.vendedora = vend.nome; }
      return vend;
    } catch (e) {
      registrar({ nivel: 'erro', servico: e.servico || 'botconversa', acao, p,
        mensagem: `Não chegou para ${vend.nome}: ${e.motivo || e.message}${k < v.length - 1 ? ' — passando para a próxima vendedora' : ''}`, detalhe: e.detalhe, origem });
    }
  }
  return null;
}

/** Cópias (Marcelo e Paulo). Devolve os nomes de quem recebeu. */
async function enviarCopias(p, texto, acao, vend, origem) {
  const ok = [];
  for (const c of config.acompanhamento.copia.filter((c) => c.phone !== vend.phone)) {
    try { await enviarTextoEquipe(c.phone, texto); ok.push(c.nome); }
    catch (e) { registrar({ nivel: 'aviso', servico: e.servico || 'botconversa', acao: `Cópia — ${acao}`, p, mensagem: `Cópia não chegou para ${c.nome}: ${e.motivo || e.message}`, detalhe: e.detalhe, origem }); }
  }
  return ok;
}

function dadosLead(p, comEmail = true) {
  const nome = `${p.nome || ''} ${p.sobrenome || ''}`.trim() || 'Sem nome';
  return [
    `👤 *Nome:* ${nome}`,
    p.empresa ? `🏢 *Empresa:* ${p.empresa}` : null,
    `📞 *WhatsApp:* ${p.telefone ? '+' + String(p.telefone).replace(/^\+/, '') : 'Não informado'}`,
    p.email ? `✉️ *E-mail:* ${p.email}` : null,
    comEmail && p.email_origem ? `📧 *Clicou no e-mail:* ${p.email_origem}` : null,
  ].filter(Boolean).join('\n');
}

/** De onde veio o lead do remarketing: mesmo padrão do bloco de origem dos formulários do portal */
const utc = (s) => (s && !/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? String(s).replace(' ', 'T') + 'Z' : s);
function origemRemarketing(p) {
  return [
    ['📣 Origem', 'Remarketing · E-mail marketing (Mautic)'],
    ['📧 E-mail clicado', p.email_origem],
    ['🕒 Clicou em', p.ultimo_clique ? fmt(utc(p.ultimo_clique)) : ''],
    ['💬 WhatsApp automático', p.enviado_em ? fmt(p.enviado_em) : ''],
  ].filter(([, v]) => v).map(([k, v]) => `*${k}:* ${v}`).join('\n');
}

/** Links clicáveis no WhatsApp: o negócio no CRM e a conversa direta com o lead */
export function linksLead(p) {
  const tel = String(p.telefone || '').replace(/\D/g, '');
  // CRM_NEGOCIO_URL usa {deal} (id do negócio) ou {contact} (id do contato); {id} = {deal}
  const modelo = config.crmNegocioUrl || '';
  const precisa = /\{contact\}/.test(modelo) ? p.crm_contact_id : p.crm_deal_id;
  const crm = modelo && precisa ? modelo.replace(/\{(id|deal)\}/g, encodeURIComponent(p.crm_deal_id || ''))
    .replace(/\{contact\}/g, encodeURIComponent(p.crm_contact_id || '')) : null;
  return [
    crm ? `🔗 *Abrir no CRM:* ${crm}` : null,
    tel.length >= 12 ? `💬 *Chamar no WhatsApp:* https://wa.me/${tel}` : null,
  ].filter(Boolean).join('\n');
}
const comLinks = (p) => { const l = linksLead(p); return l ? `\n\n${l}` : ''; };

// ---------------------------------------------------------------- 1. alerta de lead interessado (vindo do n8n)
export function mensagemAlerta(p, vend) {
  return `🚨 *NOVO LEAD VINDO DE: CLIQUES EMAIL ABRADILAN* 🚨\n\n${vend.nome}, este atendimento é *seu* (rodízio).\n\n`
    + `O lead pediu atendimento sobre os *Pacotes de Hospedagem Conexão Farma - Abradilan 2027*.\n\n${dadosLead(p)}${comLinks(p)}`;
}
export const mensagemAlertaCopia = (p, vend) =>
  `📋 *Cópia do alerta — Cliques Email ABRADILAN*\n\nAtendimento direcionado para *${vend.nome}* (rodízio).\n\n${dadosLead(p)}${comLinks(p)}`;

/** Acha o contato do remarketing pelo telefone que o Botconversa mandou */
function contatoPorTelefone(tel) {
  const k = phoneKey(tel);
  if (!k) return null;
  return db.prepare(`SELECT * FROM contatos WHERE telefone LIKE ? ORDER BY enviado_em DESC LIMIT 1`).get('%' + k) || null;
}

// o mesmo lead tocando no botão duas vezes (ou o n8n repetindo a chamada) não gera alerta em dobro
const ultimosAlertas = new Map(); // telefone → horário
const JANELA_REPETIDO = 10 * 6e4;

/** O lead tocou no botão de atendimento: avisa a dona dele (e as cópias) */
export async function alertaLead({ nome = '', sobrenome = '', telefone = '' } = {}, origem = 'n8n') {
  if (!vendedoras().length) throw new Error('nenhuma vendedora configurada');
  const chave = phoneKey(telefone) || String(telefone);
  const antes = ultimosAlertas.get(chave);
  if (antes && Date.now() - antes < JANELA_REPETIDO) return { ok: true, repetido: true, mensagem: 'alerta repetido em menos de 10 minutos — ignorado' };
  ultimosAlertas.set(chave, Date.now());
  for (const [k, t] of ultimosAlertas) if (Date.now() - t > JANELA_REPETIDO) ultimosAlertas.delete(k);
  const c = contatoPorTelefone(telefone);
  // lead que não veio do remarketing (ex.: outro número no fluxo): a dona fica guardada pelo telefone
  const p = c ? { ...c } : { lead_id: null, nome, sobrenome, telefone: toWhatsapp(telefone) || String(telefone).replace(/\D/g, '') };
  if (!p.nome && nome) { p.nome = nome; p.sobrenome = sobrenome; }
  const k = phoneKey(telefone);
  const reg = !c && k ? donaPorTelefone.get(k) : null;
  if (reg) p.vendedora = reg.vendedora;
  const acao = 'Alerta de lead interessado';
  const vend = await enviarParaDona(p, (v) => mensagemAlerta(p, v), acao, origem);
  if (!vend) {
    registrar({ nivel: 'erro', servico: 'botconversa', acao, p, mensagem: 'Nenhuma vendedora recebeu o alerta', origem });
    return { ok: false, erro: 'nenhuma vendedora recebeu o alerta' };
  }
  if (c) db.prepare('UPDATE contatos SET alerta_em = ? WHERE lead_id = ?').run(now(), c.lead_id);
  if (k) gravarDonaTelefone.run(k, vend.nome, now());
  const copias = await enviarCopias(p, mensagemAlertaCopia(p, vend), acao, vend, origem);
  registrar({ nivel: 'ok', servico: 'botconversa', acao, p,
    mensagem: `Enviado para ${vend.nome} (${c || reg ? 'dona do lead' : 'lead fora do remarketing, pela fila'})${copias.length ? ` · cópia para ${copias.join(' e ')}` : ''}`, origem });
  return { ok: true, vendedora: vend.nome, leadDoRemarketing: !!c, copias };
}

// ---------------------------------------------------------------- 2. aviso do dia seguinte
export function mensagemVendedora(p, vend) {
  return `📌 *ACOMPANHAMENTO — REMARKETING ABRADILAN*\n\n${vend.nome}, este lead é *seu* (rodízio).\n\n`
    + `Ele clicou no e-mail das hospedagens da *ABRADILAN Conexão Farma 2027* e ainda não fez a reserva.\n\n`
    + `${origemRemarketing(p)}\n\n${dadosLead(p, false)}\n\n`
    + (p.alerta_em ? `🙋 Ele já pediu atendimento em ${fmt(p.alerta_em)}.\n` : '')
    + `⏰ *Entre em contato para não esfriar o lead!*\n`
    + `O negócio já está no CRM.${comLinks(p)}`;
}
export function mensagemCopia(p, vend) {
  return `📋 *Cópia — acompanhamento Remarketing ABRADILAN*\n\nLead direcionado para *${vend.nome}* (rodízio).\n\n${origemRemarketing(p)}\n\n${dadosLead(p, false)}\n\n`
    + (p.alerta_em ? `🙋 Ele já pediu atendimento em ${fmt(p.alerta_em)}.\n` : '')
    + `${comLinks(p).replace(/^\n+/, '')}`;
}

/** Leads que devem receber o aviso agora (antes da hora do dia, nenhum) */
export function pendentesAcompanhamento({ ignorarHora = false } = {}) {
  const a = config.acompanhamento;
  if (!a.ativo || !a.vendedoras.length) return [];
  const b = new Date(Date.now() + BRT);
  const inicioHoje = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate()) - BRT);
  if (!ignorarHora && b.getUTCHours() < a.hora) return [];
  // recebeu o WhatsApp ANTES de hoje, até N dias atrás (se o sistema ficou fora do ar, recupera os atrasados sem mandar coisa antiga)
  const desde = new Date(inicioHoje.getTime() - a.diasMax * 864e5).toISOString();
  return db.prepare(`
    SELECT * FROM contatos
    WHERE status = 'enviado' AND enviado_em IS NOT NULL AND enviado_em < ? AND enviado_em >= ?
      AND acompanhamento_em IS NULL AND COALESCE(acompanhamento_tentativas, 0) < ?
      AND (ultimo_erro IS NULL OR ultimo_erro NOT LIKE 'mesmo WhatsApp do contato%')
    ORDER BY enviado_em`).all(inicioHoje.toISOString(), desde, MAX_TENTATIVAS);
}

// ---------------------------------------------------------------- 3. carga inicial (uma vez só)
/**
 * Leads que já tinham recebido o WhatsApp antes deste recurso existir ("represados"): vão num ÚNICO
 * resumo para CARGA_INICIAL_PARA (padrão: Paulo), sem passar pelas vendedoras, e ficam marcados como avisados.
 * Roda uma vez (state cargaInicialFeita); enquanto não der certo, o aviso do dia seguinte espera.
 */
export function mensagemCargaInicial(leads) {
  const linhas = leads.map((p, i) => {
    const nome = `${p.nome || ''} ${p.sobrenome || ''}`.trim() || 'Sem nome';
    return `${i + 1}. *${nome}*${p.empresa ? ` — ${p.empresa}` : ''}\n    📞 +${p.telefone} · ⏰ ${fmt(p.enviado_em)}`;
  });
  return `📋 *LEADS REPRESADOS — REMARKETING ABRADILAN*\n\n`
    + `${leads.length} lead(s) receberam a mensagem automática via WhatsApp e ainda não tiveram acompanhamento da equipe `
    + `(clicaram no e-mail das hospedagens e não fizeram a reserva).\n\n${linhas.join('\n')}\n\n`
    + `Os negócios já estão no CRM. A partir de agora, cada lead novo vai para a vendedora da vez (rodízio).`;
}

export async function cargaInicial({ origem = 'sistema' } = {}) {
  if (getState('cargaInicialFeita', false)) return { feita: false };
  const para = equipeUnica(config.acompanhamento.cargaInicialPara);
  // sem destinatário configurado (variáveis ainda não cadastradas): espera, sem marcar ninguém como avisado
  if (!para || !config.acompanhamento.vendedoras.length) return { feita: false, erro: 'CARGA_INICIAL_PARA / ACOMPANHAMENTO_VENDEDORAS não configurados' };
  const todos = db.prepare(`SELECT * FROM contatos WHERE status = 'enviado' AND enviado_em IS NOT NULL AND acompanhamento_em IS NULL
    AND (ultimo_erro IS NULL OR ultimo_erro NOT LIKE 'mesmo WhatsApp do contato%') ORDER BY enviado_em`).all();
  const leads = todos.filter((p) => !p.convertido_em);
  const acao = 'Carga inicial (leads represados)';
  if (leads.length && para) {
    try { await enviarTextoEquipe(para.phone, mensagemCargaInicial(leads)); }
    catch (e) {
      registrar({ nivel: 'erro', servico: e.servico || 'botconversa', acao, mensagem: `Resumo não chegou para ${para.nome}: ${e.motivo || e.message} (tenta de novo na próxima verificação)`, detalhe: e.detalhe, origem });
      return { feita: false, erro: e.message };
    }
  }
  const marcar = db.prepare('UPDATE contatos SET acompanhamento_em = ? WHERE lead_id = ?');
  const t = now();
  for (const p of todos) marcar.run(t, p.lead_id);
  setState('cargaInicialFeita', t);
  registrar({ nivel: 'ok', servico: 'botconversa', acao,
    mensagem: `${leads.length} lead(s) em um resumo para ${para?.nome || 'ninguém'}${todos.length > leads.length ? ` · ${todos.length - leads.length} já inscrito(s), fora do resumo` : ''}`, origem });
  return { feita: true, leads: leads.length };
}
/**
 * Redistribui pelo rodízio os leads que receberam o WhatsApp entre `desde` e `ate` (ISO), com o mesmo aviso
 * do dia seguinte (para a dona + cópias). Pula inscritos. Quem receber aqui não recebe de novo no aviso das 9h.
 */
export async function redistribuir({ desde, ate = now(), origem = 'manual' } = {}) {
  if (!vendedoras().length) throw new Error('ACOMPANHAMENTO_VENDEDORAS não configurado');
  const leads = db.prepare(`SELECT * FROM contatos WHERE status = 'enviado' AND enviado_em >= ? AND enviado_em < ?
    AND (ultimo_erro IS NULL OR ultimo_erro NOT LIKE 'mesmo WhatsApp do contato%') ORDER BY enviado_em`).all(desde, ate);
  const marcar = db.prepare('UPDATE contatos SET acompanhamento_em = ? WHERE lead_id = ?');
  const acao = 'Redistribuição para as vendedoras';
  const resultado = [];
  for (const p of leads) {
    if (p.convertido_em) { resultado.push({ lead: p.nome, vendedora: null, motivo: 'já inscrito' }); continue; }
    const vend = await enviarParaDona(p, (v) => mensagemVendedora(p, v), acao, origem);
    if (!vend) { resultado.push({ lead: p.nome, vendedora: null, motivo: 'nenhuma vendedora recebeu' }); continue; }
    marcar.run(now(), p.lead_id);
    const copias = await enviarCopias(p, mensagemCopia(p, vend), acao, vend, origem);
    registrar({ nivel: 'ok', servico: 'botconversa', acao, p, mensagem: `Enviado para ${vend.nome} (rodízio)${copias.length ? ` · cópia para ${copias.join(' e ')}` : ''}`, origem });
    resultado.push({ lead: `${p.nome} ${p.sobrenome || ''}`.trim(), vendedora: vend.nome, copias });
  }
  return { ok: true, total: leads.length, resultado };
}

const equipeUnica = (x) => (Array.isArray(x) ? x[0] : x) || null;

/** Envia os avisos do dia seguinte. Devolve quantos leads foram avisados. */
export async function enviarAcompanhamentos({ origem = 'automático' } = {}) {
  if (!getState('cargaInicialFeita', false)) {
    const c = await cargaInicial();
    if (!c.feita) return { avisados: 0 };
  }
  const leads = pendentesAcompanhamento();
  if (!leads.length) return { avisados: 0 };
  // freio de segurança: volume anormal não vai sozinho para o rodízio (os leads esperam; liberar = POST /api/avisos/liberar)
  const hoje = new Date(Date.now() + BRT).toISOString().slice(0, 10);
  if (leads.length > config.freioMax && getState('avisosLiberados', '') !== hoje) {
    if (getState('freioAvisoDia', '') !== hoje) {
      setState('freioAvisoDia', hoje);
      const msg = `${leads.length} leads iriam de uma vez para as vendedoras no aviso do dia seguinte (limite ${config.freioMax}). Nada foi enviado: os avisos estão SEGURADOS até alguém liberar.`;
      registrar({ nivel: 'erro', servico: 'sistema', acao: 'Freio de segurança (aviso do dia seguinte)', mensagem: msg, origem });
      const para = equipeUnica(config.acompanhamento.cargaInicialPara);
      if (para) await enviarTextoEquipe(para.phone, `🛑 *FREIO DE SEGURANÇA — Remarketing ABRADILAN*\n\n${msg}`)
        .catch((e) => registrar({ nivel: 'erro', servico: 'botconversa', acao: 'Aviso do freio de segurança', mensagem: `Não chegou para ${para.nome}: ${e.motivo || e.message}`, origem }));
    }
    return { avisados: 0, segurados: leads.length };
  }
  const marcar = db.prepare('UPDATE contatos SET acompanhamento_em = ? WHERE lead_id = ?');
  const falhou = db.prepare('UPDATE contatos SET acompanhamento_tentativas = COALESCE(acompanhamento_tentativas, 0) + 1 WHERE lead_id = ?');
  const acao = 'Aviso do dia seguinte';
  let avisados = 0;
  for (const p of leads) {
    if (p.convertido_em) { // inscreveu-se depois do WhatsApp: não precisa de acompanhamento
      marcar.run(now(), p.lead_id);
      registrar({ nivel: 'info', servico: 'sistema', acao, p, mensagem: 'Não enviado: o lead já se inscreveu no formulário', origem });
      continue;
    }
    const vend = await enviarParaDona(p, (v) => mensagemVendedora(p, v), acao, origem);
    if (!vend) {
      falhou.run(p.lead_id);
      registrar({ nivel: 'erro', servico: 'botconversa', acao, p, mensagem: 'Nenhuma vendedora recebeu o aviso (tenta de novo na próxima verificação)', origem });
      continue;
    }
    marcar.run(now(), p.lead_id);
    avisados++;
    const copias = await enviarCopias(p, mensagemCopia(p, vend), acao, vend, origem);
    registrar({ nivel: 'ok', servico: 'botconversa', acao, p,
      mensagem: `Enviado para ${vend.nome} (dona do lead)${copias.length ? ` · cópia para ${copias.join(' e ')}` : ''}`, origem });
  }
  return { avisados };
}

// ---------------------------------------------------------------- 4. lead do formulário do portal (vem do n8n)
/**
 * Alguém enviou um formulário do portal abradilan.mais.tur.br (pacote, "não encontrou o hotel" ou /orcamento).
 * O fluxo do n8n já agradeceu o lead (WhatsApp + e-mail); aqui a vendedora da vez é avisada.
 * Se o telefone já é de um contato do remarketing com dona, o alerta vai para ela; senão, para a próxima da fila.
 */
function dadosFormulario(f) {
  const nome = `${f.nome || ''} ${f.sobrenome || ''}`.trim() || 'Sem nome';
  const data = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d.split('-').reverse().join('/') : d);
  return [
    ['👤 Nome', nome],
    ['🏢 Empresa', f.empresa], ['💼 Cargo', f.cargo],
    ['📞 WhatsApp', f.telefone ? '+' + String(f.telefone).replace(/\D/g, '') : 'Não informado'],
    ['✉️ E-mail', f.email],
    ['💬 Aceita orçamento pelo WhatsApp', f.aceitaWhatsapp],
    ['🏨 Hotel', f.hotel], ['🎟️ Participará como', f.participante], ['🛏️ Acomodação', f.acomodacao],
    ['📍 Cidade de origem', f.cidade],
    ['📅 Chegada', data(f.chegada)], ['📅 Saída', data(f.saida)],
    ['👥 Pessoas', f.pessoas], ['🚐 Transfer', f.transfer], ['✈️ Passagem aérea', f.aereo],
  ].filter(([, v]) => v).map(([k, v]) => `*${k}:* ${v}`).join('\n');
}

// ---- de onde veio o lead: formulário/LP, página e UTMs em linguagem de gente
const FONTES = [
  [/^(meta|meta_ads|facebook|fb|instagram|ig)$/i, 'Meta Ads (Facebook/Instagram)'], [/^tiktok/i, 'TikTok Ads'],
  [/^(google|google_ads|adwords|gads)$/i, 'Google Ads'], [/^(email|e-mail|mautic|newsletter)$/i, 'E-mail marketing'],
  [/^(whatsapp|wpp|botconversa)$/i, 'WhatsApp'], [/^linkedin/i, 'LinkedIn'], [/^youtube/i, 'YouTube'],
];
const MEIOS = [[/^(cpc|ppc|paid|pago|paid_social|ads?)$/i, 'anúncio pago'], [/^(organic|organico|orgânico|social)$/i, 'orgânico'],
  [/^(email|e-mail)$/i, 'e-mail'], [/^lista_/i, (m) => 'lista ' + m.replace(/^lista_/i, '').replace(/_/g, ' ').toUpperCase()]];
const traduz = (v, tabela) => { for (const [re, t] of tabela) if (re.test(v)) return typeof t === 'function' ? t(v) : t; return v.replace(/_/g, ' '); };
/** "utm_source=x | utm_campaign=A | B | utm_content=y" → { utm_source: 'x', ... } (o valor pode ter " | ") */
function lerUtms(txt) {
  const u = {};
  for (const par of String(txt || '').split(/\s*\|\s*(?=utm_[a-z]+=)/i)) { const i = par.indexOf('='); if (i > 0) u[par.slice(0, i).trim().toLowerCase()] = par.slice(i + 1).trim(); }
  return u;
}
export function origemDoLead(f) {
  const [form, utmsAntigo] = String(f.origem || '').split(' | UTMs: ');
  const u = lerUtms(f.utms || utmsAntigo || utmsDaUrl(f.url));
  const formulario = (form || '').replace(/^Portal Abradilan\s*·\s*/i, '').trim() || 'Portal ABRADILAN';
  let pagina = '';
  try { if (f.url) { const x = new URL(f.url); pagina = x.host + (x.pathname === '/' ? '' : x.pathname); } } catch { /* url inválida */ }
  let canal;
  if (u.utm_source) canal = traduz(u.utm_source, FONTES) + (u.utm_medium ? ` · ${traduz(u.utm_medium, MEIOS)}` : '');
  else canal = 'Acesso direto ou orgânico (sem UTM)';
  return [
    ['📝 Formulário', formulario], ['🔗 Página', pagina], ['📣 Origem', canal],
    ['🎯 Campanha', u.utm_campaign], ['🖼️ Anúncio', u.utm_content], ['🔑 Termo', u.utm_term && !/^\d+$/.test(u.utm_term) ? u.utm_term : ''],
  ].filter(([, v]) => v).map(([k, v]) => `*${k}:* ${v}`).join('\n');
}

// a mesma pessoa enviou formulário antes: avisa (e o lead continua com a mesma vendedora)
const deNovo = (anterior) => (anterior ? `🔁 Este lead *enviou o formulário de novo* (o anterior foi em ${fmt(anterior)}).\n\n` : '');

export function mensagemFormulario(f, vend, p = {}, anterior = null) {
  return `🚨 *NOVO LEAD — FORMULÁRIO PORTAL ABRADILAN* 🚨\n\n${vend.nome}, este atendimento é *seu* (rodízio).\n\n${deNovo(anterior)}`
    + `${origemDoLead(f)}\n\n${dadosFormulario(f)}\n\n`
    + `O lead já recebeu a confirmação automática. *Entre em contato o quanto antes!* 🤝${comLinks({ ...p, telefone: p.telefone || f.telefone })}`;
}
export const mensagemFormularioCopia = (f, vend, p = {}, anterior = null) =>
  `📋 *Página de Cadastro Hospedagem Abradilan Conexão Farma 2027*\n\nAtendimento direcionado para *${vend.nome}* (rodízio).\n\n${deNovo(anterior)}${origemDoLead(f)}\n\n${dadosFormulario(f)}${comLinks({ ...p, telefone: p.telefone || f.telefone })}`;

/** Modo teste: "teste" no nome, sobrenome ou empresa → o aviso vai só para o responsável, sem rodízio e sem dona */
const ehTesteFormulario = (f) => /\bteste\b/i.test(`${f.nome || ''} ${f.sobrenome || ''} ${f.empresa || ''}`);

export async function alertaFormulario(f = {}, origem = 'n8n') {
  if (ehTesteFormulario(f)) {
    const para = equipeUnica(config.acompanhamento.cargaInicialPara);
    if (!para) return { ok: false, teste: true, erro: 'CARGA_INICIAL_PARA não configurado' };
    const p = { lead_id: null, nome: f.nome, sobrenome: f.sobrenome, telefone: toWhatsapp(f.telefone) || String(f.telefone || '').replace(/\D/g, '') };
    const texto = '🧪 *TESTE — não foi para as vendedoras*\n\n' + mensagemFormulario(f, { nome: '(vendedora da vez)' }, p);
    try { await enviarTextoEquipe(para.phone, texto); }
    catch (e) { registrar({ nivel: 'erro', servico: 'botconversa', acao: 'Teste de formulário', p, mensagem: `Não chegou para ${para.nome}: ${e.motivo || e.message}`, origem }); return { ok: false, teste: true }; }
    registrarFormulario(f, { vendedora: null }); // fica marcado como teste: fora dos números da diretoria
    registrar({ nivel: 'ok', servico: 'botconversa', acao: 'Teste de formulário', p, mensagem: `${f.origem || 'Portal'} → só para ${para.nome} (modo teste: sem rodízio)`, origem });
    return { ok: true, teste: true, para: para.nome };
  }
  if (!vendedoras().length) throw new Error('nenhuma vendedora configurada');
  // o mesmo envio repetido (duplo clique, n8n repetindo a chamada) não gera alerta em dobro
  const chave = 'form:' + (phoneKey(f.telefone) || String(f.email || '').toLowerCase());
  const antes = ultimosAlertas.get(chave);
  if (antes && Date.now() - antes < JANELA_REPETIDO) return { ok: true, repetido: true, mensagem: 'formulário repetido em menos de 10 minutos — ignorado' };
  ultimosAlertas.set(chave, Date.now());
  const c = contatoPorTelefone(f.telefone);
  const p = c ? { ...c } : { lead_id: null, nome: f.nome, sobrenome: f.sobrenome, telefone: toWhatsapp(f.telefone) || String(f.telefone || '').replace(/\D/g, '') };
  const k = phoneKey(f.telefone);
  const reg = k ? donaPorTelefone.get(k) : null;
  if (reg && !c) p.vendedora = reg.vendedora; // fora do remarketing: a mesma dona da vez anterior
  const anterior = reg?.formulario_em || null;
  const acao = 'Alerta de formulário do portal';
  const vend = await enviarParaDona(p, (v) => mensagemFormulario(f, v, p, anterior), acao, origem);
  registrarFormulario(f, { vendedora: vend?.nome || null, leadId: c?.lead_id, repetido: !!anterior }); // painel da diretoria
  if (!vend) {
    registrar({ nivel: 'erro', servico: 'botconversa', acao, p, mensagem: 'Nenhuma vendedora recebeu o alerta do formulário', origem });
    return { ok: false, erro: 'nenhuma vendedora recebeu o alerta' };
  }
  if (k) { gravarDonaTelefone.run(k, vend.nome, now()); gravarFormulario.run(now(), k); }
  const copias = await enviarCopias(p, mensagemFormularioCopia(f, vend, p, anterior), acao, vend, origem);
  registrar({ nivel: 'ok', servico: 'botconversa', acao, p,
    mensagem: `${f.origem || 'Portal'} → ${vend.nome} (${c || reg ? 'dona do lead' : 'pela fila'})${anterior ? ' · enviou o formulário de novo' : ''}${copias.length ? ` · cópia para ${copias.join(' e ')}` : ''}`, origem });
  return { ok: true, vendedora: vend.nome, leadDoRemarketing: !!c, copias };
}
