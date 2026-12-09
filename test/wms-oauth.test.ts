import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const arquivo = join(mkdtempSync(join(tmpdir(), "lf-wms-")), "wms-oauth.json");
process.env.WMS_OAUTH_ARQUIVO = arquivo;
const o = await import("../src/data/wms-oauth.js");

const responde = (corpo: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(corpo), { status, headers: { "Content-Type": "application/json" } }));

describe("autorização única e renovação do WMS", () => {
  it("registra, autoriza com PKCE, troca o código e grava o token de renovação", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    f.mockImplementationOnce(() => responde({ client_id: "cli-1" }));
    const link = new URL(await o.linkDeAutorizacao("https://x/wms/callback"));
    expect(link.pathname).toMatch(/oauth\/authorize$/);
    expect(link.searchParams.get("client_id")).toBe("cli-1");
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");

    f.mockImplementationOnce(() => responde({ access_token: "a1", refresh_token: "r1", expires_in: 3600 }));
    await o.concluirAutorizacao("cod", link.searchParams.get("state")!);
    expect(JSON.parse(readFileSync(arquivo, "utf8")).refresh).toBe("r1");
    expect(o.wmsAutorizado()).toBe(true);
    expect(await o.acessoAoWms()).toBe("a1");
  });

  it("renovação grava o token novo (uso único) e uma só renovação por vez", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    f.mockImplementationOnce(() => responde({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }));
    const [x, y] = await Promise.all([o.acessoAoWms(true), o.acessoAoWms(true)]);
    expect([x, y]).toEqual(["a2", "a2"]);
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(arquivo, "utf8")).refresh).toBe("r2");
    f.mockRestore();
  });

  it("state desconhecido é recusado", async () => {
    await expect(o.concluirAutorizacao("c", "nao-existe")).rejects.toThrow(/desconhecido/);
  });
});
