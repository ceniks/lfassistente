import { anexosDePedidos } from "./src/data/shopify.js";
import { lerAnexo } from "./src/data/comprovantes.js";
import { transcreverPdf } from "./src/agent/redacao.js";
import { entradasPix } from "./src/data/openfinance.js";
for (const a of (await anexosDePedidos(["#149913"])).get("#149913") ?? []) {
  const buf = Buffer.from(await (await fetch(a.url)).arrayBuffer());
  console.log("transcrição:", (await transcreverPdf(buf)).replace(/\s+/g, " ").slice(0, 500));
  console.log("\nlido:", JSON.stringify(await lerAnexo(a.arquivo, a.url, "2026-12-01")));
}
console.log("\nPix no extrato 30/11–02/12 perto de R$ 405,74 ou da Regina:");
for (const e of await entradasPix("2026-11-30", "2026-12-02"))
  if (Math.abs(e.valor - 405.74) < 1 || /regina|goulart/i.test(e.quem)) console.log("  ", e.quando, e.valor, e.quem);
