// ---- Vigia do CRM: roda uma vez por dia e manda a avaliação do time por e-mail ----
// 1. Lê o CRM Q5 (conversas, negócios, etapas, histórico, ligações).
// 2. Aplica as regras de src/vigia.js.
// 3. Monta um e-mail em HTML e entrega ao Apps Script (VIGIA_URL), que envia pela conta Google do Emerson.
// Uso local:  node scripts/vigia.js --arquivo vigia.html   (grava o e-mail num arquivo e não envia)
// No GitHub:  .github/workflows/vigia.yml
// O registro do GitHub é público: aqui só se imprimem contagens, nunca nomes.
const path = require("path");
const fs = require("fs");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { createQ5Client } = require("../src/q5");
const { avaliar, TIME, PIPELINE_VENDAS, diasUteisAte, ultimoDiaUtil, LIMITES } = require("../src/vigia");

const CALLS_CACHE = path.join(__dirname, "..", ".cache", "q5-ligacoes.json");

async function lerLigacoes(q5, users, dias) {
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CALLS_CACHE, "utf8")); } catch {}
  const out = {};
  for (const p of TIME.filter((x) => x.papel === "SDR")) {
    const u = users.find((x) => (x.name || "").trim() === p.usuario);
    if (!u) continue;
    out[p.usuario] = {};
    for (const dia of dias) {
      const ck = u.id + "|" + dia;
      // Dia fechado no cache vale; o último dia útil é sempre relido (pode ter sido gravado no meio do dia)
      if (cache[ck] && dia !== dias[0]) { out[p.usuario][dia] = cache[ck]; continue; }
      const s = await q5.callsSummary({ from: `${dia}T00:00:00-03:00`, to: `${dia}T23:59:59.999-03:00`, agentUserId: u.id });
      out[p.usuario][dia] = cache[ck] = { total: s.total || 0, answered: s.answered || 0 };
    }
  }
  fs.mkdirSync(path.dirname(CALLS_CACHE), { recursive: true });
  fs.writeFileSync(CALLS_CACHE, JSON.stringify(cache));
  return out;
}

async function coletar(env) {
  const q5 = createQ5Client({ apiKey: env.Q5_API_KEY, email: env.Q5_EMAIL, password: env.Q5_PASSWORD });
  if (!q5.hasLogin) throw new Error("O vigia precisa de Q5_EMAIL e Q5_PASSWORD (etapas, histórico e ligações).");
  const [users, convs, statuses] = await Promise.all([q5.users(), q5.listAllConversations(), q5.chatStatuses()]);
  const vendas = new Set(statuses.filter((s) => s.pipelineId === PIPELINE_VENDAS).map((s) => s.key));
  const doFunil = convs.filter((c) => vendas.has(c.status));
  const { deals } = await q5.dealsFor(doFunil);
  // Histórico só de quem pode entrar numa regra: mexido nos últimos 60 dias e fora de Aberto/Em atendimento antigos
  const ordem = Object.fromEntries(statuses.map((s) => [s.key, s.order]));
  const limite = Date.now() - LIMITES.camposJanelaDias * 864e5;
  const relevantes = doFunil.filter((c) => deals[c.id] && Date.parse(c.updatedAt) >= limite && (ordem[c.status] >= 30 || Date.parse(c.createdAt) >= limite));
  const histories = await q5.stageHistories(relevantes);
  const calls = await lerLigacoes(q5, users, diasUteisAte(ultimoDiaUtil(Date.now()), 6));
  return { convs: doFunil, deals, users, statuses, histories, calls, lidos: { conversas: doFunil.length, historicos: relevantes.length } };
}

// ---- E-mail ----
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const COR = { vermelho: "#B42318", amarelo: "#B54708", verde: "#067647" };
const ROTULO = { vermelho: "Atenção", amarelo: "Pendências", verde: "Em dia" };
const REGRAS_ORDEM = ["Lead sem resposta", "Etapa desatualizada", "Follow-up atrasado", "Follow-up do closer atrasado", "No-show sem reagendar", "Lead novo parado", "Ligações abaixo da meta", "Campos vazios"];
const fmtDia = (iso) => iso.split("-").reverse().slice(0, 2).join("/");

function montarEmail(R) {
  const td = "padding:8px 10px;border-bottom:1px solid #E4E4E1;font-size:13px;vertical-align:top";
  const th = td + ";text-align:left;font-weight:600;color:#5B5B5B;font-size:11px;text-transform:uppercase;letter-spacing:.04em";
  const num = td + ";text-align:right;font-variant-numeric:tabular-nums";

  const prod = (p) => p.papel === "SDR"
    ? `${p.producao.agendamentos || 0} agend. · ${p.ligacoes ? p.ligacoes.total : "?"} lig. (${p.ligacoes ? p.ligacoes.atendidas : "?"} atend.)`
    : `${p.producao.vendas || 0} venda${p.producao.vendas === 1 ? "" : "s"}`;
  const resumo = R.pessoas.map((p) => `<tr>
      <td style="${td}"><b>${esc(p.nome)}</b><br><span style="color:#5B5B5B;font-size:12px">${p.papel}</span></td>
      <td style="${td}"><span style="color:${COR[p.semaforo]};font-weight:600">● ${ROTULO[p.semaforo]}</span></td>
      <td style="${td}">${prod(p)}</td>
      <td style="${num}">${p.altas}</td>
      <td style="${num}">${p.medias}</td>
      <td style="${num};color:#5B5B5B">${p.acumulo}${p.etapasAntigas ? ` + ${p.etapasAntigas}⚠` : ""}</td>
    </tr>`).join("");

  const blocos = R.pessoas.map((p) => {
    if (!p.itens.length) return `<h3 style="margin:28px 0 6px;font-size:16px">${esc(p.nome)} <span style="color:${COR.verde};font-weight:400;font-size:13px">· nada pendente</span></h3>`;
    const grupos = REGRAS_ORDEM.filter((g) => p.porRegra[g]).map((g) => {
      const itens = p.itens.filter((i) => i.regra === g);
      const mostrar = itens.slice(0, LIMITES.maxItensPorRegra);
      const resto = itens.length - mostrar.length;
      const li = mostrar.map((i) => `<li style="margin:3px 0;font-size:13px">${i.gravidade === "alta" ? `<b style="color:${COR.vermelho}">!</b> ` : ""}${i.nome ? `<b>${esc(i.nome)}</b> <span style="color:#8A8A8A">${esc(i.fim)}</span> · ${esc(i.etapa)} · ` : ""}${esc(i.detalhe)}</li>`).join("");
      return `<p style="margin:12px 0 2px;font-size:13px;font-weight:600">${esc(g)} (${itens.length})</p><ul style="margin:0;padding-left:18px">${li}${resto > 0 ? `<li style="font-size:13px;color:#5B5B5B">e mais ${resto}</li>` : ""}</ul>`;
    }).join("");
    const lig = p.ligacoes ? `<p style="margin:4px 0;font-size:12px;color:#5B5B5B">Ligações nos últimos ${p.ligacoes.diasSemana} dias úteis: ${p.ligacoes.semana.total} (${p.ligacoes.semana.answered} atendidas) de uma meta de ${p.ligacoes.semana.meta}</p>` : "";
    return `<h3 style="margin:28px 0 4px;font-size:16px">${esc(p.nome)} <span style="color:${COR[p.semaforo]};font-weight:400;font-size:13px">· ${p.altas} graves, ${p.medias} outras</span></h3>${lig}${grupos}`;
  }).join("");

  const L = R.limites;
  const regras = `<ul style="margin:6px 0 0;padding-left:18px;font-size:12px;color:#5B5B5B;line-height:1.6">
    <li><b>Lead sem resposta</b>: última mensagem é do lead (nos últimos ${L.semResposta.olharDias} dias) e ninguém respondeu há ${L.semResposta.horasUteis}h úteis; grave a partir de ${L.semResposta.horasUteisGrave}h. Expediente: seg a sex 8h–18h, sáb 8h–12h.</li>
    <li><b>Etapa desatualizada</b>: a data da experiência passou e o negócio continua em agendada/reagendada.</li>
    <li><b>Follow-up atrasado</b> (SDR): etapas de Follow-Up sem ação há ${L.followUpSdr.dias} dias; grave a partir de ${L.followUpSdr.diasGrave}.</li>
    <li><b>Follow-up do closer atrasado</b>: de Participou da experiência a Contrato enviado, sem ação há ${L.followUpCloser.dias} dias; grave a partir de ${L.followUpCloser.diasGrave}.</li>
    <li><b>No-show sem reagendar</b>: no-show sem ação há ${L.noShow.dias} dias. <b>Lead novo parado</b>: Aberto/Em atendimento, criado há até ${L.leadNovoParado.criadoHaDias} dias, sem ação há ${L.leadNovoParado.dias}.</li>
    <li><b>Ligações</b>: meta provisória de ${L.ligacoes.total} ligações e ${L.ligacoes.atendidas} atendidas por dia útil (sábado vale metade); grave abaixo da metade.</li>
    <li><b>Campos vazios</b>: de Experiência agendada em diante: porta, SDR, data da experiência, closer; nos ganhos também valor, produto, data do contrato e condição de pagamento (grave). Só negócios mexidos nos últimos ${L.camposJanelaDias} dias.</li>
    <li>"Ação" = mensagem ou ligação do time, ou mudança de etapa. Contato feito fora do CRM não aparece.
      <b>Acúmulo</b> = negócios abertos sem nenhuma atividade há mais de ${L.acumuloDias} dias (só contagem); ⚠ = negócios em etapas antigas para migrar.
      Responsável: antes da experiência, o dono do WhatsApp (ou o SDR do campo); depois, o closer do campo.</li>
  </ul>`;

  const totalAltas = R.pessoas.reduce((a, p) => a + p.altas, 0);
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#F6F6F4">
  <div style="max-width:720px;margin:0 auto;padding:24px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#222">
    <p style="margin:0;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#5B5B5B">Carbone · Vigia do CRM</p>
    <h1 style="margin:6px 0 4px;font-size:24px;font-weight:600">Avaliação do time · ${fmtDia(R.ontem)}</h1>
    <p style="margin:0 0 18px;font-size:13px;color:#5B5B5B">Produção do último dia útil e pendências abertas no CRM às ${new Date(R.geradoEm).toLocaleTimeString("pt-BR", { timeZone: "America/Fortaleza", hour: "2-digit", minute: "2-digit" })}.</p>
    <table cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #E4E4E1">
      <tr><th style="${th}">Pessoa</th><th style="${th}">Situação</th><th style="${th}">Produção ${fmtDia(R.ontem)}</th><th style="${th};text-align:right">Graves</th><th style="${th};text-align:right">Outras</th><th style="${th};text-align:right">Acúmulo</th></tr>
      ${resumo}
    </table>
    ${R.semDono ? `<p style="margin:8px 0 0;font-size:12px;color:#5B5B5B">${R.semDono} pendência(s) sem responsável no time (com Emerson ou sem SDR/closer preenchido) ficaram de fora.</p>` : ""}
    <div style="background:#fff;border:1px solid #E4E4E1;padding:4px 18px 20px;margin-top:18px">${blocos}</div>
    <div style="margin-top:18px"><p style="margin:0;font-size:12px;font-weight:600;color:#5B5B5B">Como o vigia avalia</p>${regras}</div>
  </div></body></html>`;
  const assunto = `Vigia do CRM · ${fmtDia(R.ontem)} · ${totalAltas} pendência${totalAltas === 1 ? "" : "s"} grave${totalAltas === 1 ? "" : "s"}`;
  return { assunto, html };
}

async function enviar({ assunto, html }, env) {
  if (!env.VIGIA_URL || !env.VIGIA_TOKEN) throw new Error("Defina VIGIA_URL e VIGIA_TOKEN para enviar o e-mail.");
  const r = await fetch(env.VIGIA_URL, {
    method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ acao: "vigia", token: env.VIGIA_TOKEN, assunto, html })
  });
  const txt = await r.text();
  let j = {};
  try { j = JSON.parse(txt); } catch {}
  if (j.resultado !== "enviado") throw new Error("O Apps Script não confirmou o envio: " + (j.resultado || ("HTTP " + r.status)));
}

(async () => {
  const t0 = Date.now();
  const i = process.argv.indexOf("--arquivo");
  const arquivo = i > 0 ? process.argv[i + 1] : null;
  const dados = await coletar(process.env);
  const R = avaliar({ ...dados, agora: Date.now() });
  const email = montarEmail(R);
  if (arquivo) {
    fs.writeFileSync(arquivo, email.html);
    fs.writeFileSync(arquivo.replace(/\.html?$/, "") + ".json", JSON.stringify(R, null, 1));
  } else {
    await enviar(email, process.env);
  }
  // Só contagens no registro (o repositório é público)
  console.log(`Vigia ${R.ontem}: ${dados.lidos.conversas} conversas, ${dados.lidos.historicos} históricos, ` +
    R.pessoas.map((p) => `${p.papel} ${p.altas}/${p.medias}`).join(", ") + ` · ${arquivo ? "gravado em arquivo" : "e-mail enviado"} em ${((Date.now() - t0) / 1000).toFixed(0)} s`);
})().catch((e) => { console.error("ERRO:", e.message); process.exit(1); });
