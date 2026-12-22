import { describe, expect, test } from "bun:test";
import { Balancer } from "../src/balancer";
import { formatPlan, plan } from "../src/plan";

function pool(strategy: "least" | "wrr" | "random" = "wrr") {
  return new Balancer(
    [
      { id: "a", url: "http://a:9200", weight: 2 },
      { id: "b", url: "http://b:9200", weight: 1 },
      { id: "c", url: "http://c:9200", weight: 1 },
    ],
    { strategy, now: () => 0, random: () => 0.5 },
  );
}

describe("plan", () => {
  test("spends exactly the requests it was asked for", () => {
    const entries = plan(pool(), { requests: 40 });
    expect(entries.reduce((sum, entry) => sum + entry.picks, 0)).toBe(40);
    expect(entries.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  });

  test("reports the weight ratio it actually served", () => {
    const entries = plan(pool(), { requests: 400 });
    const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry.share]));
    expect(byId.a).toBeCloseTo(0.5, 1);
    expect(byId.b).toBeCloseTo(0.25, 1);
    expect(byId.c).toBeCloseTo(0.25, 1);
  });

  test("an ejected node appears with zero picks rather than vanishing", () => {
    const balancer = pool("least");
    for (let index = 0; index < 2; index += 1) {
      balancer.end({ id: "b" }, { ok: false, status: 503 });
    }
    const entries = plan(balancer, { requests: 10 });
    const b = entries.find((entry) => entry.id === "b");
    expect(b?.healthy).toBe(false);
    expect(b?.picks).toBe(0);
  });

  test("respects a role filter", () => {
    const balancer = new Balancer(
      [
        { id: "data", url: "http://d:9200", roles: ["data"] },
        { id: "coord", url: "http://c:9200", roles: ["coordinating_only"] },
      ],
      { strategy: "wrr", now: () => 0 },
    );
    const entries = plan(balancer, { requests: 6, role: "data" });
    expect(entries.find((entry) => entry.id === "coord")?.picks).toBe(0);
    expect(entries.find((entry) => entry.id === "data")?.picks).toBe(6);
  });

  test("the table names the strategy and marks an ejected node", () => {
    const balancer = pool("least");
    balancer.end({ id: "c" }, { ok: false, status: 502 });
    balancer.end({ id: "c" }, { ok: false, status: 502 });
    const table = formatPlan(plan(balancer, { requests: 8 }), "least");
    expect(table.split("\n")[0]).toBe("strategy: least");
    expect(table).toContain("ejected");
    expect(table).toContain("http://a:9200");
  });

  test("an empty list formats without throwing", () => {
    expect(formatPlan([])).toBe("no nodes");
  });
});
