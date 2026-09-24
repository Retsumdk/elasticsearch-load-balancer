import { describe, test, expect } from "bun:test";
describe("elasticsearch-load-balancer", () => {
  test("module loads", async () => { const m = await import("../src/index"); expect(m).toBeDefined(); });
});
