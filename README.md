# Remarketing ABRADILAN (Mautic → WhatsApp + CRM)

Quem **clicou no site** (`abradilan.mais.tur.br`) a partir de qualquer e-mail do Mautic cujo nome começa com
`[ABRADILAN]` e **não enviou o formulário 31** recebe uma mensagem no WhatsApp (Botconversa) e entra no
funil do CRM (`crm.maiscorporativo.tur.br`) por webhook.

- E-mails novos `[ABRADILAN]` entram sozinhos: o sistema descobre o e-mail no primeiro clique.
- Cliques nos links do rodapé (LinkedIn, Instagram, YouTube, Facebook) são ignorados.
- Espera `DELAY_MINUTOS` (padrão: 120) após o clique antes de abordar. Assim a pessoa tem tempo de se inscrever sozinha.
- Antes de cada disparo, o formulário 31 é relido. Quem se inscreveu (por e-mail ou telefone) é descartado.
- Cada contato recebe **uma única vez**. O controle fica em `data/remarketing.db`.
- Só celulares válidos recebem a mensagem. Telefone fixo fica com a situação `sem_whatsapp`.
- Depois do disparo, o contato ganha a etiqueta `abradilan-remarketing-whatsapp` no Mautic.

## Comandos (Node 22.13+)

```bash
npm run previa        # mostra quem receberia, sem disparar nada
npm run once          # executa um ciclo
npm start             # modo contínuo (a cada INTERVALO_MINUTOS)
npm run relatorio     # situação de cada contato e e-mails monitorados
npm run botconversa:check   # lista fluxos e etiquetas da conta Botconversa
```

Os disparos são comandados pelo painel (veja abaixo). `npm run previa` nunca envia nada.

## Mensagem

- Com `BOTCONVERSA_FLOW_ID` preenchido, o sistema dispara esse fluxo do Botconversa. É a opção recomendada:
  o fluxo aceita botões e pode ser editado pela equipe.
- Sem fluxo, envia o texto de `mensagem.txt`. Esse texto aceita `{{nome}}` e `{{empresa}}`.

## CRM

O webhook recebe um JSON com estes campos: `nome_completo`, `email`, `telefone` (+55…), `whatsapp`, `empresa`,
`origem`, `campanha`, `email_clicado`, `data_clique` (horário de Brasília), `mautic_id` e `observacao`.
Para ver um exemplo, rode `node --env-file=.env src/index.js --payload-exemplo`.

## Equipe comercial: uma fila só (rodízio)

O código fica em `src/equipe.js`. Quando um lead recebe o WhatsApp automático, ele ganha uma **dona**: a próxima
vendedora do rodízio. O rodízio segue a ordem de `ACOMPANHAMENTO_VENDEDORAS`. A partir daí, tudo sobre aquele lead
vai para a dona dele:

1. **Alerta de lead interessado.** O lead toca no botão de atendimento do fluxo do Botconversa. O Botconversa
   chama o n8n, que chama `POST /api/alerta-lead` com o cabeçalho `X-Cron-Token`. O sistema envia o alerta para a
   dona do lead. O fluxo do n8n está em `deploy/n8n-alerta-lead-fila-unica.json`, que fica fora do git porque
   contém o token. Se o mesmo telefone pedir atendimento de novo em menos de 10 minutos, o pedido é ignorado.
   Lead que não veio do remarketing também usa a mesma fila, e a dona dele fica guardada pelo telefone.
2. **Aviso do dia seguinte.** Todo dia, a partir das 9h (horário de Brasília), sai um aviso sobre cada lead que
   recebeu o WhatsApp antes de hoje, para a dona dele.
   - Quem se inscreveu no formulário não recebe aviso.
   - Leads com mais de `ACOMPANHAMENTO_DIAS_MAX` dias (padrão 3) não recebem aviso.
   - O aviso não depende do botão de envios automáticos.

Também vale para os dois:

- Quem está em `ACOMPANHAMENTO_COPIA` recebe cópia de tudo, com o nome da vendedora.
- Se a mensagem não chegar para a dona, ela vai para a próxima vendedora, que passa a ser a dona do lead.
- Tudo fica registrado no relatório de atividades.
- As variáveis `ACOMPANHAMENTO_*` estão descritas em `.env.example`.
- Para ver uma prévia, sem enviar nada: `node --env-file=.env src/index.js --acompanhamento-previa`.

3. **Lead dos formulários do portal.** Quem envia um formulário de `abradilan.mais.tur.br` (página de pacote,
   "Não encontrou o hotel" ou `/orcamento`) aciona o fluxo do n8n "Portal Abradilan: Lead". O fluxo manda o WhatsApp
   e o e-mail de agradecimento para o lead e chama `POST /api/lead-formulario` com o cabeçalho `X-Cron-Token`.
   O sistema avisa a vendedora da vez, com os dados do formulário. Se o telefone já é de um contato do remarketing,
   o aviso vai para a dona dele. Envio repetido em menos de 10 minutos é ignorado.
   Quem não veio do remarketing ganha uma dona na primeira vez, guardada pelo telefone (tabela `donas_telefone`).
   Se a mesma pessoa enviar o formulário de novo depois, o alerta vai para a mesma vendedora, com a linha
   "🔁 Este lead enviou o formulário de novo". Na primeira subida, a tabela é montada a partir dos alertas já
   registrados, e vale a primeira vendedora que recebeu cada telefone. O fluxo está em
   `deploy/n8n-portal-abradilan-formularios.json`, fora do git porque contém o token e a chave do Botconversa.

**Carga inicial (uma vez só):** os leads que já tinham recebido o WhatsApp antes deste recurso vão num único
resumo para `CARGA_INICIAL_PARA`, sem passar pelas vendedoras, e ficam marcados como avisados.
Enquanto esse resumo não sai, o aviso do dia seguinte espera.

Os números da equipe precisam estar cadastrados na mesma conta do Botconversa (199342).

## Painel de acompanhamento

O painel sobe junto com `npm start`. Para abrir só o painel, rode `npm run painel`.
O endereço é `http://localhost:3010`. O usuário e a senha ficam em `PAINEL_USUARIO` e `PAINEL_SENHA`, no `.env`.

O painel mostra:
- quantos contatos clicaram, receberam o WhatsApp e se inscreveram depois do WhatsApp (a conversão);
- quantos estão na fila e quantos ficaram de fora (sem celular ou com falha);
- o funil, os envios por dia e os números de cada e-mail;
- a lista de contatos, com filtro, busca e exportação para planilha (CSV).

Ele se atualiza sozinho a cada minuto.

## Painel da Diretoria (`/diretoria`)

Painel para diretores e coordenadores acompanharem os leads e a distribuição entre as vendedoras. Ele só mostra os
dados e não deixa enviar nem mudar nada. O endereço é `https://remarketing.mais.tur.br/diretoria`. O login é próprio,
com `DIRETORIA_USUARIO` (padrão `diretoria`) e `DIRETORIA_SENHA`. Quem está logado no painel técnico também entra.

O painel junta três origens de lead:
- **Remarketing:** quem clicou no e-mail e recebeu o WhatsApp.
- **Portal:** formulários das páginas de `abradilan.mais.tur.br`, como os pacotes de hotel e "não encontrou o hotel".
- **Orçamento:** formulário de `abradilan.mais.tur.br/orcamento`.

Os formulários ficam na tabela `formularios`, que é preenchida a cada `POST /api/lead-formulario`. Na primeira
subida, ela é montada a partir dos alertas já registrados. Envios de teste da equipe não entram nos números: são os
telefones da equipe e nomes com "teste" ou "Mais Corporativo".

O painel tem três abas e todas usam os mesmos filtros: período, origem e vendedora.
- **Visão geral:**
  - total do período, com a comparação com o período anterior;
  - participação de cada origem;
  - leads por dia e distribuição por vendedora;
  - funil do remarketing (clique, WhatsApp, pedido de atendimento e inscrição);
  - hotéis mais procurados;
  - mapa de calor de dia e horário;
  - últimos leads e e-mails que mais geraram leads.
- **Vendedoras:** um cartão por vendedora e uma tabela comparativa. Clicar numa vendedora abre a lista de leads dela.
- **Leads:** lista com busca, filtro por situação, detalhes do lead, links do WhatsApp e do CRM e exportação para planilha.

Cada gráfico tem o botão **Tabela**, que mostra os mesmos números em forma de tabela. A página se atualiza sozinha a
cada minuto e tem tema claro e escuro.

Ainda pendente: a etapa do lead no kanban do CRM e o primeiro contato da vendedora. Isso depende de o CRM enviar esses
dados por webhook ou API.

## Quais e-mails entram no remarketing

A escolha é feita no painel, no quadro **E-mails do remarketing**:
- **"Incluir automaticamente e-mails disparados a partir de [data]":** e-mails [ABRADILAN] cujo primeiro disparo é dessa data em diante entram sozinhos, inclusive os novos.
- **Botão liga/desliga em cada e-mail:** inclui ou exclui aquele e-mail, como exceção à regra da data.

Só recebe o WhatsApp quem clicou em um e-mail incluído. Quem já recebeu não é afetado por mudanças no filtro.
A data inicial vem de `EMAILS_DESDE` no `.env`. Depois de alterada no painel, vale a escolha do painel.

## Disparar pelo painel

No quadro **Envios**, no topo do painel:
- **Enviar agora:** escolha a quantidade (5, 10, 30 ou toda a fila) e clique em **Revisar e enviar**. A lista de quem vai receber aparece para você confirmar. O lote sai em segundo plano, e o andamento aparece na tela.
- **Envios automáticos:** use **Ativar** ou **Pausar**. Quando ativos, a cada `INTERVALO_MINUTOS` o sistema envia para até `MAX_POR_CICLO` contatos da fila, sem pedir confirmação. Só funcionam com `npm start`, não com `npm run painel`.

Ao iniciar, os envios automáticos começam pausados enquanto `DRY_RUN=1`. Depois disso, vale o que foi escolhido no painel.
Antes de cada lote, o sistema relê o formulário 31: quem acabou de se inscrever não recebe.

## Relatório de atividades

O painel registra tudo o que o sistema faz: disparos, negócios no CRM, leituras do Mautic, ações feitas no painel e conversões. Cada falha mostra **em qual serviço aconteceu** (WhatsApp, Botconversa, CRM ou Mautic), a etapa e o motivo, por exemplo "sem conexão", "acesso negado — confira a chave" ou "número recusado (sem WhatsApp)".

No painel dá para filtrar por período, serviço e resultado (só falhas, por exemplo), buscar por contato e exportar a planilha em **⬇ Exportar relatório**.
Falhas de conexão em que o pedido não chegou ao serviço são repetidas sozinhas, até 3 vezes, sem risco de mensagem duplicada.
