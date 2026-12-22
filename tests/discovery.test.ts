import { describe, expect, test } from "bun:test";
import { nodesFromInfo, ROLES } from "../src/discovery";

const payload = {
  nodes: {
    n1: { name: "es-1", roles: ["master", "data", "ingest"], http: { publish_address: "10.0.0.7:9200" } },
    n2: { name: "es-2", roles: ["data_hot"], http: { publish_address: "es-2.internal:9200" } },
    n3: { name: "es-3", roles: ["master"], http: { publish_address: "10.0.0.9:9200" } },
  },
};

describe("nodesFromInfo", () => {
  test("reads the address and roles the cluster publishes", () => {
    const { nodes, skipped } = nodesFromInfo(payload);
    expect(skipped).toEqual([]);
    expect(nodes.map((node) => node.id)).toEqual(["n1", "n2", "n3"]);
    expect(nodes[0].url).toBe("http://10.0.0.7:9200");
    expect(nodes[1].url).toBe("http://es-2.internal:9200");
    expect(nodes[0].roles).toContain("data");
  });

  test("a node that is not serving HTTP is skipped with a reason, not guessed at", () => {
    const { nodes, skipped } = nodesFromInfo({
      nodes: {
        ok: { roles: [], http: { publish_address: "10.0.0.1:9200" } },
        down: { roles: [], http: { publish_address: "-" } },
        bare: { roles: [] },
      },
    });
    expect(nodes.map((node) => node.id)).toEqual(["ok"]);
    expect(skipped).toHaveLength(2);
    expect(skipped[0].reason).toContain("not serving HTTP");
  });

  test("a v6 publish_address keeps its brackets", () => {
    const { nodes } = nodesFromInfo({
      nodes: { v6: { roles: [], http: { publish_address: "[::1]:9200" } } },
    });
    expect(nodes[0].url).toBe("http://[::1]:9200");
  });

  test("scheme and weight are supplied by the caller, once", () => {
    const { nodes } = nodesFromInfo(payload, {
      scheme: "https",
      weightFor: (node) => (node.roles.includes("data") ? 4 : 1),
    });
    expect(nodes[0].url.startsWith("https://")).toBe(true);
    expect(nodes[0].weight).toBe(4);
    expect(nodes[2].weight).toBe(1);
  });

  test("a payload with no usable node is an error, not an empty pool", () => {
    expect(() => nodesFromInfo({ nodes: { a: { http: { publish_address: "-" } } } })).toThrow(
      "every node was skipped",
    );
  });

  test("something that is not a _nodes/http answer is refused", () => {
    expect(() => nodesFromInfo(null)).toThrow("expected a _nodes/http payload");
    expect(() => nodesFromInfo({ cluster_name: "x" })).toThrow("expected a _nodes/http payload");
  });

  test("the role constants are the ones Elasticsearch publishes", () => {
    expect(ROLES.data).toBe("data");
    expect(ROLES.ingest).toBe("ingest");
    expect(ROLES.coordinating).toBe("coordinating_only");
  });
});
