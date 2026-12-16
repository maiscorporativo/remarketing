const env = process.env;
const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export const config = {
  mautic: {
    url: (env.MAUTIC_URL || '').replace(/\/+$/, '').replace(/\/api$/, ''),
    user: env.MAUTIC_USER || '',
    pass: env.MAUTIC_PASS || '',
    tag: env.MAUTIC_TAG ?? 'abradilan-remarketing-whatsapp',
  },
  emailNamePattern: new RegExp(env.EMAIL_NAME_PATTERN || '^\\s*\\[ABRADILAN\\]', 'i'),
  // valor inicial do filtro de e-mails (depois é escolhido no painel)
  emailsDesde: /^\d{4}-\d{2}-\d{2}$/.test(env.EMAILS_DESDE || '') ? env.EMAILS_DESDE : '',
  siteUrlPattern: env.SITE_URL_PATTERN || 'abradilan.mais.tur.br',
  formIds: (env.FORM_IDS || '31').split(',').map((x) => Number(x.trim())).filter(Boolean),
  delayMin: num(env.DELAY_MINUTOS, 120),
  janelaDias: num(env.JANELA_DIAS, 30),
  intervaloMin: Math.max(2, num(env.INTERVALO_MINUTOS, 15)),
  maxPorCiclo: num(env.MAX_POR_CICLO, 30),
  pausaSeg: num(env.PAUSA_ENTRE_ENVIOS, 8),
  // freio de segurança: acima disto de uma vez (WhatsApp automático ou aviso do dia seguinte), nada sai sozinho — segura e avisa
  freioMax: Math.max(1, num(env.FREIO_MAX, 15)),
  // horário em que o WhatsApp automático pode sair (hora de Brasília); fora dele o lead espera na fila
  horarioEnvio: {
    inicio: Math.min(23, Math.max(0, num(env.ENVIO_HORA_INICIO, 8))),
    fim: Math.min(24, Math.max(1, num(env.ENVIO_HORA_FIM, 20))), // até 19:59
    // 0 = domingo … 6 = sábado
    dias: String(env.ENVIO_DIAS ?? '1,2,3,4,5,6').split(',').map((x) => Number(x.trim())).filter((x) => x >= 0 && x <= 6),
  },
  dryRun: /^(1|true|sim)$/i.test(env.DRY_RUN ?? '1'),
  botconversa: {
    apiKey: env.BOTCONVERSA_API_KEY || '',
    flowId: env.BOTCONVERSA_FLOW_ID || '',
    tagId: env.BOTCONVERSA_TAG_ID || '',
    webhookUrl: env.BOTCONVERSA_WEBHOOK_URL || '',
  },
  crmWebhookUrl: env.CRM_WEBHOOK_URL || '',
  // link do lead na Caixa de Entrada do CRM: {deal} = id do negócio, {contact} = id do contato (devolvidos pelo webhook)
  crmNegocioUrl: env.CRM_NEGOCIO_URL ?? 'https://crm.maiscorporativo.tur.br/inbox?lead={contact}',
  // aviso do dia seguinte para a equipe comercial (src/equipe.js)
  acompanhamento: {
    ativo: !/^(0|false|nao|não)$/i.test(env.ACOMPANHAMENTO_ATIVO ?? '1'),
    hora: Math.min(23, Math.max(0, num(env.ACOMPANHAMENTO_HORA, 9))),
    diasMax: Math.max(1, num(env.ACOMPANHAMENTO_DIAS_MAX, 3)),
    // telefones da equipe ficam só nas variáveis de ambiente (nunca no código/GitHub)
    vendedoras: equipe(env.ACOMPANHAMENTO_VENDEDORAS),
    copia: equipe(env.ACOMPANHAMENTO_COPIA),
    // leads que já tinham recebido o WhatsApp antes do recurso: um resumo único, uma vez, só para esta pessoa
    cargaInicialPara: equipe(env.CARGA_INICIAL_PARA),
  },
};

/** "Nome:5511999999999, Outro:55..." → [{ nome, phone }] */
function equipe(s) {
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [nome, tel] = x.split(':').map((y) => y.trim());
    return { nome, phone: String(tel || '').replace(/\D/g, '') };
  }).filter((x) => x.nome && x.phone.length >= 12);
}

export function checkConfig({ needSenders }) {
  const errs = [];
  if (!config.mautic.url || !config.mautic.user || !config.mautic.pass) errs.push('Preencha MAUTIC_URL, MAUTIC_USER e MAUTIC_PASS no .env');
  if (needSenders) {
    const b = config.botconversa;
    if (!b.webhookUrl && !b.apiKey) errs.push('Botconversa: preencha BOTCONVERSA_API_KEY (ou BOTCONVERSA_WEBHOOK_URL)');
    if (!config.crmWebhookUrl) errs.push('Preencha CRM_WEBHOOK_URL');
  }
  return errs;
}
