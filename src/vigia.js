// ---- Vigia do CRM: avalia se o time comercial fez o que precisava ----
// Recebe o retrato do CRM (conversas, negócios, etapas, histórico, ligações) e devolve, por pessoa,
// a produção do último dia útil e a lista de pendências. Não lê nem grava nada: quem busca e envia é scripts/vigia.js.
// Os limites ficam todos em LIMITES: mude aqui e o e-mail do dia seguinte já sai com a régua nova.

const TZ_OFFSET_H = -3; // Fortaleza, sem horário de verão
const PIPELINE_VENDAS = "55cbe115-ea71-419a-84aa-75162cd5f57a";

const LIMITES = {
  // Expediente usado para contar "horas úteis" de espera
  expediente: { 1: [8, 18], 2: [8, 18], 3: [8, 18], 4: [8, 18], 5: [8, 18], 6: [8, 12] }, // 1 = seg ... 6 = sáb
  semResposta: { olharDias: 7, horasUteis: 2, horasUteisGrave: 8 },
  followUpSdr: { dias: 3, diasGrave: 7 },       // etapas 1º a 6º Follow-Up
  leadNovoParado: { dias: 3, criadoHaDias: 30 }, // Aberto / Em atendimento criados nos últimos 30 dias
  noShow: { dias: 2 },                           // No-show sem nova tentativa
  followUpCloser: { dias: 2, diasGrave: 5 },     // depois da experiência, com o closer
  acumuloDias: 30,                               // sem atividade há mais que isso = acúmulo (só contagem)
  camposJanelaDias: 60,                          // só cobra campos de negócios mexidos nesse período
  // Ligações por SDR num dia útil (sábado vale metade). Provisório: o POP da daily ainda está "a definir".
  ligacoes: { total: 40, atendidas: 8 },
  maxItensPorRegra: 12                           // no e-mail, por pessoa; o resto vira "e mais N"
};

// Pessoas avaliadas. usuario = nome do usuário no CRM; campo = como aparece nos campos SDR/Closer do negócio.
const TIME = [
  { nome: "Matheus", papel: "SDR", usuario: "Matheus Araujo", campo: "Matheus Araujo" },
  { nome: "Weslley", papel: "SDR", usuario: "Weslley Nascimento", campo: "Weslley Nascimento" },
  { nome: "Josué", papel: "Closer", usuario: "Josue Josadak", campo: "Josue Oliveira" },
  { nome: "Thaiana", papel: "Closer", usuario: "Thaiana Dias", campo: "Thaiana Dias" }
];

// Faixas de etapa pela ordem oficial do funil Vendas
const ORDEM = { followUp: [30, 80], agendada: [82, 86], noShow: [84, 110], closer: [90, 170], venda: 180, perdido: 200 };
const ETAPA = {
  agendada: "custom_experiencia_agendada", reagendada: "custom_experiencia_reagendada",
  noShowExp: "custom_noshow_experiencia", ganhoAntigo: "custom_negocio_ganho"
};

const H = 36e5, DIA = 864e5;
const local = (ms) => new Date(ms + TZ_OFFSET_H * H); // ler com getUTC*
const diaLocal = (ms) => local(ms).toISOString().slice(0, 10);
const t = (iso) => (iso ? Date.parse(iso) : NaN);

// Horas de expediente entre dois instantes
function horasUteis(deMs, ateMs) {
  if (!(ateMs > deMs)) return 0;
  let total = 0;
  const inicioDia = (ms) => { const d = local(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - TZ_OFFSET_H * H; };
  for (let dia = inicioDia(deMs); dia < ateMs; dia += DIA) {
    const sem = local(dia + 12 * H).getUTCDay();
    const jan = LIMITES.expediente[sem];
    if (!jan) continue;
    const a = Math.max(deMs, dia + jan[0] * H), b = Math.min(ateMs, dia + jan[1] * H);
    if (b > a) total += (b - a) / H;
  }
  return total;
}

// Último dia de expediente antes de hoje (segunda → sábado)
function ultimoDiaUtil(agoraMs) {
  let d = Date.parse(diaLocal(agoraMs) + "T12:00:00Z") - DIA;
  while (!LIMITES.expediente[new Date(d).getUTCDay()]) d -= DIA;
  return new Date(d).toISOString().slice(0, 10);
}
function diasUteisAte(dia, n) {
  const out = [];
  for (let d = Date.parse(dia + "T12:00:00Z"); out.length < n; d -= DIA) if (LIMITES.expediente[new Date(d).getUTCDay()]) out.push(new Date(d).toISOString().slice(0, 10));
  return out;
}

/**
 * @param {object} p
 * @param p.convs     conversas do CRM
 * @param p.deals     { [conversationId]: deal }
 * @param p.users     usuários do CRM
 * @param p.statuses  etapas [{key,label,order,pipelineId}]
 * @param p.histories { [conversationId]: [{from,to,at}] }
 * @param p.calls     { [nomeUsuario]: { [AAAA-MM-DD]: {total, answered} } } (opcional)
 * @param p.agora     instante da avaliação (ms)
 */
function avaliar({ convs, deals, users, statuses, histories = {}, calls = null, agora = Date.now() }) {
  const nomeUsuario = Object.fromEntries(users.map((u) => [u.id, (u.name || "").trim()]));
  const etapa = Object.fromEntries(statuses.map((s) => [s.key, s]));
  const porUsuario = Object.fromEntries(TIME.map((p) => [p.usuario, p]));
  const porCampo = Object.fromEntries(TIME.map((p) => [p.campo, p]));
  const ontem = ultimoDiaUtil(agora);

  const pessoas = Object.fromEntries(TIME.map((p) => [p.nome, {
    ...p, itens: [], acumulo: 0, etapasAntigas: 0, producao: {}, ligacoes: null
  }]));
  const semDono = { itens: 0 };

  const linhas = convs
    .filter((c) => deals[c.id] && etapa[c.status] && etapa[c.status].pipelineId === PIPELINE_VENDAS)
    .map((c) => {
      const d = deals[c.id], e = etapa[c.status], f = d.field_values || {};
      const hist = (histories[c.id] || []).slice().sort((a, b) => a.at.localeCompare(b.at));
      // Última ação do time: resposta, mensagem/ligação que o time mandou, ou mudança de etapa
      const prev = c.lastMessagePreview || {};
      const acoes = [t(c.lastReplyOutboundAt), prev.direction === "outbound" ? t(prev.createdAt) : NaN, ...hist.map((x) => t(x.at))].filter((x) => !isNaN(x));
      const ultimaAcao = acoes.length ? Math.max(...acoes) : NaN;
      const ultimaQualquer = Math.max(...[ultimaAcao, t(c.lastMessageAt), t(c.createdAt)].filter((x) => !isNaN(x)));
      return { c, d, e, f, hist, ultimaAcao, ultimaQualquer, ordem: e.order };
    });

  // Quem responde pelo negócio: antes da experiência, o dono do WhatsApp (ou o SDR do campo);
  // da experiência em diante, o closer do campo.
  function responsavel(r) {
    const doAgente = porUsuario[nomeUsuario[r.c.assignedAgentUserId]] || porUsuario[nomeUsuario[r.d.owner_user_id]];
    if (r.ordem >= ORDEM.closer[0]) return porCampo[r.f.closer] || (doAgente && doAgente.papel === "Closer" ? doAgente : null);
    if (r.ordem >= ORDEM.agendada[0]) return porCampo[r.f.sdr] || doAgente;
    return doAgente || porCampo[r.f.sdr];
  }
  const contato = (r) => {
    const ct = r.c.contact || {};
    const fone = String(ct.phoneE164 || "").replace(/\D/g, "");
    return { nome: (ct.name || r.f["nome-lead"] || "Sem nome").trim(), fim: fone ? "…" + fone.slice(-4) : "" };
  };
  const diasDesde = (ms) => (agora - ms) / DIA;
  function add(r, regra, gravidade, detalhe, ordenar) {
    const p = responsavel(r);
    if (!p) { semDono.itens++; return; }
    pessoas[p.nome].itens.push({ regra, gravidade, detalhe, ordenar, ...contato(r), etapa: r.e.label, conversa: r.c.id });
  }

  const sinalizados = new Set();
  for (const r of linhas) {
    const aberto = r.d.status === "open" && r.ordem < ORDEM.perdido;
    const p = responsavel(r);

    // Etapas antigas (⚠ ... antigo) ainda abertas: só contagem
    if (r.ordem > ORDEM.perdido && r.d.status === "open") { if (p) pessoas[p.nome].etapasAntigas++; continue; }

    // 1. Lead sem resposta: a última mensagem é do lead e ninguém respondeu
    const prev = r.c.lastMessagePreview || {};
    const inbound = t(r.c.lastInboundAt);
    if (aberto && prev.direction === "inbound" && !isNaN(inbound) && diasDesde(inbound) <= LIMITES.semResposta.olharDias &&
        !(t(r.c.lastReplyOutboundAt) > inbound)) {
      const h = horasUteis(inbound, agora);
      if (h >= LIMITES.semResposta.horasUteis) {
        add(r, "Lead sem resposta", h >= LIMITES.semResposta.horasUteisGrave ? "alta" : "media", `esperando há ${fmtHoras(h)} úteis`, h);
        sinalizados.add(r.c.id);
        continue;
      }
    }
    if (!aberto) continue;

    const parado = isNaN(r.ultimaAcao) ? diasDesde(t(r.c.createdAt)) : diasDesde(r.ultimaAcao);
    const semNada = diasDesde(r.ultimaQualquer);

    // Acúmulo: nada acontece há mais de 30 dias. Não lista, só conta.
    if (semNada > LIMITES.acumuloDias && parado > LIMITES.acumuloDias) { if (p) pessoas[p.nome].acumulo++; continue; }

    // 2a. Experiência passou e a etapa continua "agendada"
    if (r.c.status === ETAPA.agendada || r.c.status === ETAPA.reagendada) {
      const data = (r.f["data-da-experiencia-reagendada"] || r.f["data-da-experiencia"] || "").slice(0, 10);
      if (data && data < diaLocal(agora)) { add(r, "Etapa desatualizada", "alta", `experiência era ${fmtData(data)}; não marcou presença nem no-show`, -Date.parse(data)); continue; }
    }
    // 2b. No-show sem nova tentativa
    if (r.ordem === 84 || r.ordem === 110) {
      if (parado >= LIMITES.noShow.dias) add(r, "No-show sem reagendar", "media", `sem ação há ${fmtDias(parado)}`, parado);
      continue;
    }
    // 2c. Follow-up do SDR atrasado
    if (r.ordem >= ORDEM.followUp[0] && r.ordem <= ORDEM.followUp[1]) {
      if (parado >= LIMITES.followUpSdr.dias) add(r, "Follow-up atrasado", parado >= LIMITES.followUpSdr.diasGrave ? "alta" : "media", `sem ação há ${fmtDias(parado)}`, parado);
      continue;
    }
    // 2d. Lead novo largado em Aberto / Em atendimento
    if (r.ordem < ORDEM.followUp[0]) {
      if (diasDesde(t(r.c.createdAt)) <= LIMITES.leadNovoParado.criadoHaDias && parado >= LIMITES.leadNovoParado.dias)
        add(r, "Lead novo parado", "media", `sem ação há ${fmtDias(parado)}`, parado);
      continue;
    }
    // 2e. Follow-up do closer depois da experiência
    if (r.ordem >= ORDEM.closer[0] && r.ordem <= ORDEM.closer[1]) {
      if (parado >= LIMITES.followUpCloser.dias) add(r, "Follow-up do closer atrasado", parado >= LIMITES.followUpCloser.diasGrave ? "alta" : "media", `sem ação há ${fmtDias(parado)}`, parado);
    }
  }

  // 4. Campos obrigatórios (negócios mexidos nos últimos 60 dias)
  for (const r of linhas) {
    if (r.ordem < ORDEM.agendada[0] || r.ordem > ORDEM.perdido) continue;
    if (diasDesde(r.ultimaQualquer) > LIMITES.camposJanelaDias) continue;
    const ganho = r.d.status === "won" || r.c.status === ETAPA.ganhoAntigo;
    const perdido = r.d.status === "lost";
    const falta = [];
    if (perdido) {
      if (!r.d.loss_reason_id && !r.d.loss_reason_label && !r.f["motivo-da-recusa"]) falta.push("motivo da perda");
    } else {
      if (!r.f["porta-de-entrada"] && !r.f["utm-source"] && !r.f["utm-campaign"] && r.f["tipo-lead"] !== "Ads") falta.push("porta de entrada");
      if (!r.f.sdr) falta.push("SDR");
      if (r.ordem <= ORDEM.agendada[1] && !r.f["data-da-experiencia"] && !r.f["data-da-experiencia-reagendada"]) falta.push("data da experiência");
      if (r.ordem >= ORDEM.closer[0] && !r.f.closer) falta.push("closer");
      if (ganho) {
        if (!r.f["valor-total"] && !r.d.value_cents) falta.push("valor");
        if (!r.f.produto && !(r.d.products && r.d.products.length)) falta.push("produto");
        if (!r.f["data-do-contrato"]) falta.push("data do contrato");
        if (!r.f["condicao-de-pagamento"]) falta.push("condição de pagamento");
      }
    }
    if (falta.length) add(r, "Campos vazios", ganho ? "alta" : "media", "falta " + falta.join(", "), falta.length);
  }

  // Produção do último dia útil
  const ehDia = (iso) => iso && diaLocal(t(iso)) === ontem;
  for (const r of linhas) {
    const p = responsavel(r);
    // Agendamento: primeira entrada em Experiência agendada ou depois, naquele dia
    const primeira = r.hist.find((x) => etapa[x.to] && etapa[x.to].order >= ORDEM.agendada[0] && etapa[x.to].order < ORDEM.perdido);
    if (primeira && ehDia(primeira.at)) {
      const sdr = porCampo[r.f.sdr] || porUsuario[nomeUsuario[r.c.assignedAgentUserId]];
      if (sdr) inc(pessoas[sdr.nome].producao, "agendamentos");
    }
    if (r.d.status === "won" && ehDia(r.d.won_at)) {
      const cl = porCampo[r.f.closer];
      if (cl) inc(pessoas[cl.nome].producao, "vendas");
    }
    // Leads que receberam resposta do time naquele dia
    if (ehDia(r.c.lastReplyOutboundAt) && p) inc(pessoas[p.nome].producao, "respostas");
  }

  // 3. Ligações dos SDRs
  if (calls) {
    const semana = diasUteisAte(ontem, 6);
    for (const p of Object.values(pessoas)) {
      if (p.papel !== "SDR" || !calls[p.usuario]) continue;
      const dia = (d) => calls[p.usuario][d] || { total: 0, answered: 0 };
      const fator = (d) => (new Date(d + "T12:00:00Z").getUTCDay() === 6 ? 0.5 : 1);
      const meta = (d) => ({ total: Math.round(LIMITES.ligacoes.total * fator(d)), atendidas: Math.round(LIMITES.ligacoes.atendidas * fator(d)) });
      const o = dia(ontem), m = meta(ontem);
      const s = semana.reduce((a, d) => ({ total: a.total + dia(d).total, answered: a.answered + dia(d).answered, meta: a.meta + meta(d).total }), { total: 0, answered: 0, meta: 0 });
      p.ligacoes = { dia: ontem, total: o.total, atendidas: o.answered, meta: m.total, metaAtendidas: m.atendidas, semana: s, diasSemana: semana.length };
      if (o.total < m.total || o.answered < m.atendidas)
        p.itens.push({ regra: "Ligações abaixo da meta", gravidade: o.total < m.total / 2 ? "alta" : "media", detalhe: `${o.total} ligações (${o.answered} atendidas) em ${fmtData(ontem)}; meta ${m.total} (${m.atendidas})`, ordenar: 0, nome: "", fim: "", etapa: "" });
    }
  }

  for (const p of Object.values(pessoas)) {
    p.itens.sort((a, b) => (a.gravidade === b.gravidade ? b.ordenar - a.ordenar : a.gravidade === "alta" ? -1 : 1));
    const altas = p.itens.filter((i) => i.gravidade === "alta").length;
    p.altas = altas;
    p.medias = p.itens.length - altas;
    p.semaforo = altas >= 3 ? "vermelho" : p.itens.length ? "amarelo" : "verde";
    p.porRegra = {};
    p.itens.forEach((i) => inc(p.porRegra, i.regra));
  }
  return { geradoEm: new Date(agora).toISOString(), ontem, pessoas: Object.values(pessoas), semDono: semDono.itens, limites: LIMITES };
}

function inc(o, k) { o[k] = (o[k] || 0) + 1; }
function fmtHoras(h) { return h < 10 ? `${Math.floor(h)}h${String(Math.round((h % 1) * 60)).padStart(2, "0")}` : `${Math.round(h)}h`; }
function fmtDias(d) { return d < 1 ? `${Math.round(d * 24)}h` : `${Math.floor(d)} dia${Math.floor(d) === 1 ? "" : "s"}`; }
function fmtData(iso) { const [a, m, d] = iso.split("-"); return `${d}/${m}`; }

module.exports = { avaliar, LIMITES, TIME, PIPELINE_VENDAS, horasUteis, ultimoDiaUtil, diasUteisAte };
