import { describe, expect, it } from "vitest";
import { createSaveInput, normalizeTag } from "./schemas";

describe("schemas", () => {
  it("normalizes tags", () => {
    expect(normalizeTag("#Incident Response")).toBe("incident-response");
    expect(normalizeTag("  C++ ")).toBe("c++");
    expect(normalizeTag("<script>")).toBe("script");
    expect(normalizeTag("###")).toBe("");
    expect(normalizeTag("..-ops-..")).toBe("ops");
    expect(normalizeTag("a." + "-".repeat(60))).toBe("a");
  });
  it("normalizes long runs of dashes and dots in linear time", () => {
    const start = performance.now();
    expect(normalizeTag("a" + "-.".repeat(50_000) + "b")).toBe("a" + "-.".repeat(23) + "-");
    expect(normalizeTag(".".repeat(100_000) + "x")).toBe("x");
    expect(normalizeTag("x" + ".".repeat(100_000))).toBe("x");
    expect(performance.now() - start).toBeLessThan(500);
  });
  it("rejects javascript: urls", () => {
    expect(createSaveInput.safeParse({ url: "javascript:alert(1)" }).success).toBe(false);
    expect(createSaveInput.safeParse({ url: "https://a.com" }).success).toBe(true);
    expect(createSaveInput.safeParse({}).success).toBe(false);
  });
  it("dedupes tags", () => {
    const r = createSaveInput.parse({ url: "https://a.com", tags: ["AI", "#ai", "ml"] });
    expect(r.tags).toEqual(["ai", "ml"]);
  });
});
