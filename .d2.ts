import { conferirPagosAMao } from "./src/data/conferencia-manual.js";
import { conferirPixDireto } from "./src/data/conferencia-pix.js";
const dia = "2026-12-01";
const manual = await conferirPagosAMao(dia);
for (const v of manual?.vendas ?? []) if (["#149913","#149877","#149826"].includes(v.pedido))
  console.log(`${v.pedido} R$${v.valor} metodo=${v.metodo} situacao=${v.situacao} semRastro=${v.semRastro}`);
const pix = await conferirPixDireto(dia, manual);
console.log("\ncoletadoAte:", pix?.coletadoAte, "| cobreODia:", pix?.cobreODia, "| entradas do dia:", pix?.entradas.quantidade);
for (const l of [...(pix?.casados ?? []), ...(pix?.semContrapartida ?? [])])
  if (["#149913","#149877","#149826"].includes(l.pedido)) console.log(`  ${l.pedido} ${l.situacao} candidatos=${l.candidatos} pix=${JSON.stringify(l.pix ?? null)}`);
