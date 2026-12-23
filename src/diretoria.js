/**
 * Painel da Diretoria: visão de todos os leads da ABRADILAN e da distribuição entre as vendedoras.
 *
 * Três canais:
 *   - remarketing → clicou no e-mail [ABRADILAN] e recebeu o WhatsApp automático (tabela contatos);
 *   - portal      → formulário de uma página de abradilan.mais.tur.br (pacote de hotel, "não encontrou o hotel");
 *   - orcamento   → formulário de abradilan.mais.tur.br/orcamento.
 * Os formulários chegam pelo n8n (POST /api/lead-formulario) e ficam guardados na tabela `formularios`.
 */
import { db } from './db.js';
import { config } from './config.js';
import { phoneKey } from './phone.js';

db.exec(`CREATE TABLE IF NOT EXISTS formularios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  em TEXT NOT NULL,
  canal TEXT NOT NULL,          -- portal | orcamento
  pagina TEXT,                  -- "Pacote Holiday Inn...", "LP Orçamento"...
  hotel TEXT, utms TEXT,
  nome TEXT, sobrenome TEXT, telefone TEXT, email TEXT, empresa TEXT, cargo TEXT,
  participante TEXT, acomodacao TEXT, cidade TEXT, chegada TEXT, saida TEXT, pessoas TEXT, transfer TEXT, aereo TEXT,
  vendedora TEXT,
  lead_id INTEGER,              -- o mesmo telefone já era um contato do remarketing
  repetido INTEGER DEFAULT 0,   -- a mesma pessoa já tinha enviado formulário antes
  teste INTEGER DEFAULT 0
)`);
db.exec('CREATE INDEX IF NOT EXISTS formularios_em ON formularios(em)');

/** "Portal Abradilan · Pacote Holiday Inn | UTMs: utm_source=email | ..." → partes */
export function lerOrigem(origem = '', hotel = '') {
  const [base, utms = ''] = String(origem).split(/\s*\|\s*UTMs:\s*/);
  const pagina = base.replace(/^Portal Abradilan\s*·\s*/i, '').trim() || 'Portal';
  const canal = /or[çc]amento/i.test(pagina) ? 'orcamento' : 'portal';
  const h = String(hotel || '').trim() || (/^Pacote\s+/i.test(pagina) ? pagina.replace(/^Pacote\s+/i, '') : '');
  return { canal, pagina, hotel: h, utms: utms.trim() };
}

/** UTMs que estão no endereço da página ("https://...?utm_source=x&utm_campaign=y") → "utm_source=x | utm_campaign=y" */
export function utmsDaUrl(url = '') {
  try { return [...new URL(url).searchParams].filter(([k]) => /^utm_/i.test(k)).map(([k, v]) => `${k}=${v}`).join(' | '); } catch { return ''; }
}

/** Mídia de onde o lead veio, pelas UTMs (o valor da UTM pode ter " | ") */
export function midiaDosUtms(utms = '') {
  const u = {};
  for (const par of String(utms).split(/\s*\|\s*(?=utm_[a-z]+=)/i)) { const i = par.indexOf('='); if (i > 0) u[par.slice(0, i).trim().toLowerCase()] = par.slice(i + 1).trim(); }
  const src = (u.utm_source || '').toLowerCase();
  let midia = 'direto';
  if (/^(meta|meta_ads|facebook|fb|instagram|ig)$/.test(src)) midia = 'meta';
  else if (/^tiktok/.test(src)) midia = 'tiktok';
  else if (/^(google|google_ads|adwords|gads)$/.test(src)) midia = 'google';
  else if (/^(email|e-mail|mautic|newsletter)$/.test(src)) midia = 'email';
  else if (/^(whatsapp|wpp|botconversa)$/.test(src)) midia = 'whatsapp';
  else if (src) midia = 'outras';
  return { midia, campanha: u.utm_campaign || '', anuncio: u.utm_content || '' };
}

// correção única: Elza (19/12) e Elivan (21/12) vieram do Meta Ads, mas o portal não mandou as UTMs (estavam no endereço da página, registrado no Mautic)
try {
  const META = 'utm_source=meta_ads | utm_medium=cpc | utm_campaign=LEADS | Abradilan - LP | utm_content=ad card único | utm_id=120254819759720653 | utm_term=120254819759710653';
  const fix = db.prepare("UPDATE formularios SET utms = ? WHERE telefone = ? AND (utms IS NULL OR utms = '')");
  for (const tel of ['5591992477090', '5562991440952']) fix.run(META, tel);
} catch { /* tabela ainda vazia */ }

const telefonesEquipe = () => new Set([...config.acompanhamento.vendedoras, ...config.acompanhamento.copia].map((v) => phoneKey(v.phone)));
/** envios de teste da própria equipe não entram nos números da diretoria */
function ehTeste({ nome = '', sobrenome = '', empresa = '', telefone = '', pagina = '' }) {
  if (/\bteste\b/i.test(`${nome} ${sobrenome} ${empresa} ${pagina}`)) return true;
  if (/mais corporativo/i.test(`${nome} ${sobrenome}`)) return true;
  const k = phoneKey(telefone);
  return !!k && telefonesEquipe().has(k);
}

const ins = db.prepare(`INSERT INTO formularios (em, canal, pagina, hotel, utms, nome, sobrenome, telefone, email, empresa, cargo,
  participante, acomodacao, cidade, chegada, saida, pessoas, transfer, aereo, vendedora, lead_id, repetido, teste)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

/** Chamado a cada formulário recebido do portal (depois do alerta para a vendedora) */
export function registrarFormulario(f, { vendedora = null, leadId = null, repetido = false, em = new Date().toISOString() } = {}) {
  try {
    const o = lerOrigem(f.origem, f.hotel);
    const tel = String(f.telefone || '').replace(/\D/g, '');
    ins.run(em, o.canal, o.pagina, o.hotel || null, o.utms || f.utms || utmsDaUrl(f.url) || null, f.nome || null, f.sobrenome || null, tel || null, f.email || null,
      f.empresa || null, f.cargo || null, f.participante || null, f.acomodacao || null, f.cidade || null, f.chegada || null,
      f.saida || null, f.pessoas || null, f.transfer || null, f.aereo || null, vendedora, leadId ?? null, repetido ? 1 : 0,
      ehTeste({ ...f, telefone: tel, pagina: o.pagina }) ? 1 : 0);
  } catch (e) { console.error('[diretoria] falha ao guardar o formulário:', e.message); }
}

// formulários recebidos antes desta tabela existir: recupera do relatório de atividades
try {
  if (!db.prepare('SELECT 1 FROM formularios LIMIT 1').get()) {
    const evs = db.prepare(`SELECT em, lead_id, contato, telefone, mensagem, nivel FROM eventos
      WHERE acao = 'Alerta de formulário do portal' AND nivel IN ('ok', 'erro') ORDER BY em`).all();
    const vistos = new Set();
    for (const e of evs) {
      const m = /^(.*?)\s*→\s*(\S+)\s*\(/.exec(e.mensagem || '');
      const origem = m ? m[1] : (e.nivel === 'erro' ? '' : e.mensagem);
      const [nome, ...resto] = String(e.contato || '').split(' ');
      const k = phoneKey(e.telefone);
      registrarFormulario({ origem, nome, sobrenome: resto.join(' '), telefone: e.telefone },
        { vendedora: m ? m[2] : null, leadId: e.lead_id, repetido: !!(k && vistos.has(k)) || /de novo/.test(e.mensagem || ''), em: e.em });
      if (k) vistos.add(k);
    }
  }
} catch { /* tabela de eventos ainda não existe */ }

const BRT = 3 * 3600e3;
const iso = (s) => {
  if (!s) return null;
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const linkCrm = (contactId, dealId) => {
  const modelo = config.crmNegocioUrl || '';
  const precisa = /\{contact\}/.test(modelo) ? contactId : dealId;
  return modelo && precisa ? modelo.replace(/\{(id|deal)\}/g, encodeURIComponent(dealId || '')).replace(/\{contact\}/g, encodeURIComponent(contactId || '')) : null;
};

/** Tudo o que o painel da diretoria mostra (os filtros e os gráficos são montados no navegador) */
export function dadosDiretoria() {
  const equipe = new Set(telefonesEquipe());
  const remarketing = db.prepare(`SELECT lead_id, nome, sobrenome, empresa, email, telefone, email_origem, ultimo_clique, enviado_em,
      convertido_em, vendedora, alerta_em, acompanhamento_em, crm_deal_id, crm_contact_id
    FROM contatos WHERE status = 'enviado' AND enviado_em IS NOT NULL`).all()
    .filter((c) => !equipe.has(phoneKey(c.telefone)))
    .map((c) => ({
      id: 'r' + c.lead_id, canal: 'remarketing', em: iso(c.enviado_em),
      nome: `${c.nome || ''} ${c.sobrenome || ''}`.trim() || 'Sem nome', empresa: c.empresa || '', email: c.email || '', telefone: c.telefone || '',
      detalhe: String(c.email_origem || '').replace(/^\s*\[ABRADILAN\]\s*/i, ''), clique: iso(c.ultimo_clique),
      vendedora: c.vendedora || null, pediu: iso(c.alerta_em), convertido: iso(c.convertido_em), aviso: iso(c.acompanhamento_em),
      crm: linkCrm(c.crm_contact_id, c.crm_deal_id), midia: 'email', campanha: '', anuncio: '',
    }));
  const forms = db.prepare('SELECT * FROM formularios WHERE teste = 0 ORDER BY em').all().map((f) => ({
    id: 'f' + f.id, canal: f.canal, em: iso(f.em),
    nome: `${f.nome || ''} ${f.sobrenome || ''}`.trim() || 'Sem nome', empresa: f.empresa || '', email: f.email || '', telefone: f.telefone || '',
    detalhe: f.pagina || '', hotel: f.hotel || '', utms: f.utms || '', cidade: f.cidade || '', pessoas: f.pessoas || '',
    participante: f.participante || '', chegada: f.chegada || '', saida: f.saida || '',
    vendedora: f.vendedora || null, doRemarketing: !!f.lead_id, repetido: !!f.repetido, ...midiaDosUtms(f.utms),
  }));
  // funil do remarketing: todos os que clicaram (para filtrar por período no navegador)
  const funil = db.prepare(`SELECT ultimo_clique, status, enviado_em, alerta_em, convertido_em FROM contatos
    WHERE lead_id IN (SELECT c.lead_id FROM clicks c JOIN emails e ON e.id = c.email_id WHERE e.alvo = 1)`).all()
    .map((c) => [iso(c.ultimo_clique), c.status, iso(c.enviado_em), iso(c.alerta_em), iso(c.convertido_em)]);
  return {
    geradoEm: new Date().toISOString(),
    fuso: -BRT,
    vendedoras: config.acompanhamento.vendedoras.map((v) => v.nome),
    leads: [...remarketing, ...forms].sort((a, b) => String(b.em).localeCompare(String(a.em))),
    funil,
  };
}
