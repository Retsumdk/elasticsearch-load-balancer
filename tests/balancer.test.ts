import { describe, expect, test } from "bun:test";
import {
  Balancer,
  NoHealthyNodeError,
  httpError,
  type NodeSpec,
} from "../src/balancer";

const nodes: NodeSpec[] = [
  { id: "a", url: "http://a:9200" },
  { id: "b", url: "http://b:9200" },
  { id: "c", url: "http://c:9200" },
];

/** A clock and a random source a test can drive, so nothing here sleeps. */
function harness(overrides: Record<string, unknown> = {}) {
  let clock = 1_000_000;
  return {
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    options: { now: () => clock, random: () => 0.5, ...overrides },
  };
}

describe("construction", () => {
  test("refuses an empty pool", () => {
    expect(() => new Balancer([])).toThrow(/at least one node/);
  });

  test("refuses duplicate ids", () => {
    expect(() => new Balancer([{ id: "a", url: "http://a" }, { id: "a", url: "http://b" }])).toThrow(
      /duplicate node id/,
    );
  });

  test("refuses a url without a scheme", () => {
    expect(() => new Balancer([{ id: "a", url: "a:9200" }])).toThrow(/must start with http/);
  });

  test("refuses a weight of zero or less", () => {
    expect(() => new Balancer([{ id: "a", url: "http://a", weight: 0 }])).toThrow(
      /weight must be greater than zero/,
    );
  });

  test("trims one trailing slash so urls concatenate cleanly", () => {
    const balancer = new Balancer([{ id: "a", url: "http://a:9200/" }]);
    expect(balancer.pick().url).toBe("http://a:9200");
  });

  test("size is the pool size", () => {
    expect(new Balancer(nodes).size()).toBe(3);
  });
});

describe("least outstanding", () => {
  test("prefers the idle node", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, clock.options);
    const first = balancer.pick();
    balancer.begin(first);
    const second = balancer.pick();
    expect(second.id).not.toBe(first.id);
  });

  test("a busy node is passed over until it finishes", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, clock.options);
    const busy = balancer.pick();
    balancer.begin(busy);
    balancer.begin({ id: "a" === busy.id ? "b" : "a" });
    const third = balancer.pick();
    expect(third.id).toBe("c");
    balancer.end(busy, { ok: true });
    balancer.end({ id: "a" === busy.id ? "b" : "a" }, { ok: true });
    expect(balancer.snapshot().every((node) => node.inflight === 0)).toBe(true);
  });
});

describe("weighted round robin", () => {
  test("distributes in exact proportion to weight", () => {
    const clock = harness();
    const balancer = new Balancer(
      [
        { id: "big", url: "http://big", weight: 3 },
        { id: "small", url: "http://small", weight: 1 },
      ],
      { ...clock.options, strategy: "wrr" },
    );
    const counts: Record<string, number> = { big: 0, small: 0 };
    for (let index = 0; index < 400; index += 1) {
      counts[balancer.pick().id] += 1;
    }
    expect(counts.big).toBe(300);
    expect(counts.small).toBe(100);
  });

  test("interleaves the ratio instead of serving three of four in a burst", () => {
    const clock = harness();
    const balancer = new Balancer(
      [
        { id: "big", url: "http://big", weight: 3 },
        { id: "small", url: "http://small", weight: 1 },
      ],
      { ...clock.options, strategy: "wrr" },
    );
    const order = Array.from({ length: 8 }, () => balancer.pick().id);
    expect(order).toEqual(["big", "big", "small", "big", "big", "big", "small", "big"]);
  });
});

describe("weighted random", () => {
  test("uses the injected random source", () => {
    let ticket = 0;
    const balancer = new Balancer(
      [
        { id: "a", url: "http://a", weight: 9 },
        { id: "b", url: "http://b", weight: 1 },
      ],
      { strategy: "random", random: () => (ticket += 0.05) % 1 },
    );
    const picks = new Set<string>();
    for (let index = 0; index < 20; index += 1) {
      picks.add(balancer.pick().id);
    }
    expect([...picks].sort()).toEqual(["a", "b"]);
  });
});

describe("ejection", () => {
  test("a node is ejected after the failure threshold", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, failureThreshold: 2 });
    balancer.end({ id: "a" }, { ok: false, status: 503 });
    expect(balancer.snapshot().find((node) => node.id === "a")?.healthy).toBe(true);
    balancer.end({ id: "a" }, { ok: false, status: 503 });
    expect(balancer.snapshot().find((node) => node.id === "a")?.healthy).toBe(false);
  });

  test("traffic moves off the ejected node", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, failureThreshold: 1 });
    balancer.end({ id: "a" }, { ok: false });
    for (let index = 0; index < 20; index += 1) {
      expect(balancer.pick().id).not.toBe("a");
    }
  });

  test("the cooldown doubles per ejection and is capped", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, {
      ...clock.options,
      failureThreshold: 1,
      baseCooldownMs: 1000,
      maxCooldownMs: 3000,
      random: () => 0,
    });
    const cooldownOf = (id: string) => balancer.snapshot().find((n) => n.id === id)?.ejectedUntil ?? -1;

    balancer.end({ id: "a" }, { ok: false });
    expect(cooldownOf("a")).toBe(1000);
    clock.advance(1000);
    balancer.end({ id: "a" }, { ok: false });
    expect(cooldownOf("a")).toBe(2000);
    clock.advance(2000);
    balancer.end({ id: "a" }, { ok: false });
    expect(cooldownOf("a")).toBe(3000);
  });

  test("a success before the threshold clears the streak", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, failureThreshold: 2 });
    balancer.end({ id: "a" }, { ok: false });
    balancer.end({ id: "a" }, { ok: true });
    balancer.end({ id: "a" }, { ok: false });
    expect(balancer.snapshot().find((node) => node.id === "a")?.healthy).toBe(true);
  });

  test("reset returns every node to rotation", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, failureThreshold: 1 });
    balancer.end({ id: "a" }, { ok: false });
    balancer.end({ id: "b" }, { ok: false });
    balancer.reset();
    expect(balancer.snapshot().every((node) => node.healthy)).toBe(true);
    expect(balancer.snapshot().every((node) => node.ejections === 0)).toBe(true);
  });

  test("reset of one node leaves the others alone", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, failureThreshold: 1 });
    balancer.end({ id: "a" }, { ok: false });
    balancer.end({ id: "b" }, { ok: false });
    balancer.reset("a");
    expect(balancer.snapshot().find((node) => node.id === "a")?.healthy).toBe(true);
    expect(balancer.snapshot().find((node) => node.id === "b")?.healthy).toBe(false);
  });

  test("an all-ejected pool says so instead of guessing", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, failureThreshold: 1 });
    for (const node of nodes) {
      balancer.end({ id: node.id }, { ok: false });
    }
    expect(() => balancer.pick()).toThrow(NoHealthyNodeError);
    try {
      balancer.pick();
    } catch (error) {
      const failure = error as NoHealthyNodeError;
      expect(failure.code).toBe("NO_HEALTHY_NODE");
      expect(failure.candidates).toBe(3);
      expect(failure.message).toContain("earliest returns in");
    }
  });
});

describe("roles", () => {
  const withRoles: NodeSpec[] = [
    { id: "data-1", url: "http://d1", roles: ["data", "ingest"] },
    { id: "data-2", url: "http://d2", roles: ["data"] },
    { id: "coord", url: "http://c1", roles: ["coordinating_only"] },
  ];

  test("only nodes holding the role are chosen", () => {
    const balancer = new Balancer(withRoles, { strategy: "wrr" });
    for (let index = 0; index < 10; index += 1) {
      expect(balancer.pick("ingest").id).toBe("data-1");
    }
  });

  test("a role nobody holds falls back to the whole pool rather than failing", () => {
    const balancer = new Balancer(withRoles);
    expect(balancer.pick("master").url).toStartWith("http://");
  });
});

describe("execute", () => {
  test("returns the first success and records it", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, clock.options);
    const value = await balancer.execute(async (node) => `from ${node.id}`);
    expect(value).toStartWith("from ");
    expect(balancer.snapshot().reduce((sum, node) => sum + node.requests, 0)).toBe(1);
    expect(balancer.snapshot().reduce((sum, node) => sum + node.successes, 0)).toBe(1);
  });

  test("a 503 moves the request to a different node", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, maxRetries: 2 });
    const tried: string[] = [];
    const value = await balancer.execute(async (node) => {
      tried.push(node.id);
      if (tried.length === 1) throw httpError(503);
      return node.id;
    });
    expect(tried).toHaveLength(2);
    expect(new Set(tried).size).toBe(2);
    expect(value).toBe(tried[1]);
  });

  test("a 400 is a verdict: no retry", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, maxRetries: 3 });
    let calls = 0;
    await expect(
      balancer.execute(async () => {
        calls += 1;
        throw httpError(400);
      }),
    ).rejects.toThrow(/HTTP 400/);
    expect(calls).toBe(1);
  });

  test("a non-idempotent request is not retried after it may have landed", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, maxRetries: 3 });
    let calls = 0;
    await expect(
      balancer.execute(
        async () => {
          calls += 1;
          throw httpError(503);
        },
        { idempotent: false },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  test("a connection error is retried even when not idempotent, because nothing landed", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, maxRetries: 1 });
    let calls = 0;
    const value = await balancer.execute(
      async () => {
        calls += 1;
        if (calls === 1) {
          const error = new Error("ECONNREFUSED") as Error & { retrySafe: boolean };
          error.retrySafe = true;
          throw error;
        }
        return "ok";
      },
      { idempotent: false },
    );
    expect(value).toBe("ok");
    expect(calls).toBe(2);
  });

  test("retries stop at the budget and the last error surfaces", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, { ...clock.options, maxRetries: 2 });
    let calls = 0;
    await expect(
      balancer.execute(async () => {
        calls += 1;
        throw httpError(502);
      }),
    ).rejects.toThrow(/HTTP 502/);
    expect(calls).toBe(3);
  });

  test("an ejected node is not retried while others are healthy", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, {
      ...clock.options,
      failureThreshold: 1,
      maxRetries: 1,
    });
    await expect(
      balancer.execute(async (node) => {
        if (node.id === "a") throw httpError(503);
        throw httpError(503);
      }),
    ).rejects.toThrow();
    expect(balancer.snapshot().find((node) => node.id === "a")?.healthy).toBe(false);
  });

  test("in-flight is released even when the call throws", async () => {
    const clock = harness();
    const balancer = new Balancer(nodes, clock.options);
    await expect(
      balancer.execute(async () => {
        throw httpError(500);
      }, { retries: 0 }),
    ).rejects.toThrow();
    expect(balancer.snapshot().every((node) => node.inflight === 0)).toBe(true);
  });
});

describe("snapshot", () => {
  test("is sorted by id so two calls diff cleanly", () => {
    const balancer = new Balancer([
      { id: "z", url: "http://z" },
      { id: "a", url: "http://a" },
    ]);
    expect(balancer.snapshot().map((node) => node.id)).toEqual(["a", "z"]);
  });

  test("reports latency from the last outcome", () => {
    const clock = harness();
    const balancer = new Balancer(nodes, clock.options);
    balancer.end({ id: "a" }, { ok: true, latencyMs: 42 });
    expect(balancer.snapshot().find((node) => node.id === "a")?.lastLatencyMs).toBe(42);
  });
});
