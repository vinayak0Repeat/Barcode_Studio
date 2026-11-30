import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("../app/shopify.server", () => ({
  login: vi.fn(),
  authenticate: { admin: vi.fn(async () => ({ session: { shop: "demo.myshopify.com" } })) },
}));

import { loader } from "../app/routes/_index/route";
import { loader as homeLoader } from "../app/routes/app.home";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

describe("app home navigation", () => {
  it("designates /app/home as the only home link", () => {
    const layout = read("../app/routes/app.tsx");
    const links = [...layout.matchAll(/<s-link\b([^>]*)>/g)].map(([, attributes]) => attributes);
    const homeLinks = links.filter((attributes) => /\brel(?::|=)\s*["']home["']/.test(attributes));

    expect(homeLinks).toHaveLength(1);
    expect(homeLinks[0]).toContain('href="/app/home"');
  });

  it("keeps Dashboard visible as a regular /app link", () => {
    const layout = read("../app/routes/app.tsx");
    const dashboard = layout.match(/<s-link\b([^>]*)>Dashboard<\/s-link>/);

    expect(dashboard).not.toBeNull();
    expect(dashboard?.[1]).toContain('href="/app"');
    expect(dashboard?.[1]).not.toMatch(/\brel(?::|=)/);
  });

  it("authenticates the /app/home route and redirects to /app with the full query string", async () => {
    const search = "?shop=demo.myshopify.com&host=encoded-host&embedded=1&id_token=token-value&custom=a%20b";

    try {
      await homeLoader({ request: new Request(`https://app.example/app/home${search}`) } as never);
      throw new Error("Expected loader to throw a redirect response");
    } catch (response) {
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
      expect((response as Response).headers.get("Location")).toBe(`/app${search}`);
    }
  });
});

describe("root route loader", () => {
  it("keeps the recovery form on a bare visit", async () => {
    const result = await loader({ request: new Request("https://app.example/") } as never);

    expect(result).toEqual({ showForm: true });
  });

  it("redirects a shop-context visit to /app with the complete query string", async () => {
    const search = "shop=demo.myshopify.com&host=encoded-host&embedded=1&id_token=token-value&custom=a%20b";

    try {
      await loader({ request: new Request(`https://app.example/?${search}`) } as never);
      throw new Error("Expected loader to throw a redirect response");
    } catch (response) {
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
      expect((response as Response).headers.get("Location")).toBe(`/app?${new URLSearchParams(search).toString()}`);
    }
  });
});
