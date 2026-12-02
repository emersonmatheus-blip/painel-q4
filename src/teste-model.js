// Uso: npm i xlsx@0.18.5  &&  node src/teste-model.js caminho/planilha.xlsx [inicio AAAA-MM-DD] [fim AAAA-MM-DD] [hoje AAAA-MM-DD]
// Exporte a planilha do Google Sheets em Arquivo > Fazer download > Microsoft Excel (.xlsx).
const XLSX = require("xlsx");
const { buildModel } = require("./model");

const [arquivo, inicio, fim, hojeArg] = process.argv.slice(2);
if (!arquivo) { console.error("Informe o caminho do .xlsx"); process.exit(1); }

const hoje = hojeArg || new Intl.DateTimeFormat("en-CA", { timeZone: "America/Fortaleza" }).format(new Date());
const wb = XLSX.readFile(arquivo);
const M = buildModel(XLSX, wb, hoje, inicio || null, fim || null);

const brl = v => "R$ " + Math.round(v).toLocaleString("pt-BR");
console.log(`Período ${M.start} a ${M.end} · corte ${M.cutoff} · dia útil ${M.workDaysElapsed} de ${M.workDaysTotal}`);
console.log(`VTV ${brl(M.vtv.real)} de ${brl(M.vtv.metaHoje)} até hoje · projeção ${brl(M.vtv.proj)} · meta do período ${brl(M.metaPeriodo)}`);
console.log(`Vendas ${M.vendas.real} / ${M.vendas.meta.toFixed(1)} · Verba ${brl(M.verba.real)} / ${brl(M.verba.meta)}`);
M.funnels.forEach(f => console.log(`${f.name}: ` + f.stages.map(s => `${s.label} ${s.real}/${Math.round(s.meta)}`).join(" → ")));
M.grid.forEach(g => console.log(`${g.person.name}: ${g.missing} falta(s) de ${g.required} dias úteis · último lançamento ${g.lastFilled || "nenhum"}`));
M.calls.forEach(c => console.log(`Ligações ${c.name}: ${c.feitas.real} feitas, ${c.atend.real} atendidas`));
M.alerts.forEach(a => console.log(`[${a.level}] ${a.text}`));
