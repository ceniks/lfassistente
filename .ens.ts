import { cobrarNoGrupo } from "./src/cobranca/index.js";
const vazio = { contrapartida: { divergencias: [], extratoIncompleto: false }, manual: { vendas: [] }, pix: null, comprovantes: null } as never;
console.log(JSON.stringify(await cobrarNoGrupo("2026-12-02", vazio)));
