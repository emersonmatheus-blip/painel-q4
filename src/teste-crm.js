// Uso: node src/teste-crm.js caminho/planilha.xlsx [inicio AAAA-MM-DD] [fim AAAA-MM-DD] [--force]
// Lê metas e calendário da planilha e os resultados do CRM Q5 (chave no .env).
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const XLSX = require("xlsx");
const { montarPainel } = require("./fonte-crm");

const args = process.argv.slice(2);
const force = args.includes("--force");
const [arquivo, inicio, fim] = args.filter((a) => a !== "--force");
if (!arquivo) { console.error("Informe o caminho do .xlsx"); process.exit(1); }

(async () => {
  const t = Date.now();
  const M = await montarPainel(XLSX, XLSX.readFile(arquivo), { inicio, fim, force });
  const brl = (v) => "R$ " + Math.round(v).toLocaleString("pt-BR");
  console.log(`Lido em ${((Date.now() - t) / 1000).toFixed(1)} s · CRM: ${JSON.stringify(M.fonte.crm)} · ligações: ${M.fonte.ligacoes}`);
  console.log(`Período ${M.start} a ${M.end} · corte ${M.cutoff} · dia útil ${M.workDaysElapsed} de ${M.workDaysTotal}`);
  console.log(`VTV ${brl(M.vtv.real)} de ${brl(M.vtv.metaHoje)} até hoje · projeção ${brl(M.vtv.proj)} · meta do período ${brl(M.metaPeriodo)}`);
  console.log(`Vendas ${M.vendas.real} / ${M.vendas.meta.toFixed(1)} · Verba ${brl(M.verba.real)} / ${brl(M.verba.meta)}`);
  M.funnels.forEach((f) => console.log(`${f.name}: ` + f.stages.map((s) => `${s.label} ${s.real}/${Math.round(s.meta)}`).join(" → ") + ` · VTV ${brl(f.vtv.real)}`));
  M.people.forEach((p) => console.log(`${p.name}: ` + p.lines.map((l) => l.ratio ? `${l.label} ${l.ratio[0]}/${l.ratio[1]}` : `${l.label} ${l.money ? brl(l.real) : l.real}/${l.meta == null ? "-" : l.money ? brl(l.meta) : Math.round(l.meta)}`).join(" · ")));
  M.calls.forEach((c) => console.log(`Ligações ${c.name}: ${c.feitas.real} feitas, ${c.atend.real} atendidas`));
  M.alerts.forEach((a) => console.log(`[${a.level}] ${a.text}`));
})().catch((e) => { console.error("ERRO", e.code || "", e.message); process.exit(1); });
