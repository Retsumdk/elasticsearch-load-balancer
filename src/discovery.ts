/**
 * Turning a cluster's own opinion of itself into a node list.
 *
 * Elasticsearch already publishes exactly what a client needs to choose a node:
 * `GET _nodes/http` (or the same block inside `_cluster/health`) carries each
 * node's id, its roles, and the HTTP address to reach it. Reading that instead
 * of hand-maintaining a list is the difference between a load balancer and a
 * hard-coded `hosts` array that goes stale when the cluster resizes.
 *
 * Only `_nodes/http` shapes are understood here. Anything unrecognised is
 * skipped rather than guessed at, and the skip is reported — a balancer that
 * silently loses all but one node is worse than one that refuses to start.
 */

import type { NodeSpec } from "./balancer";

export interface DiscoveryResult {
  nodes: NodeSpec[];
  /** Nodes present in the payload but unusable, with the reason. */
  skipped: Array<{ id: string; reason: string }>;
}

interface RawNode {
  name?: unknown;
  transport_address?: unknown;
  host?: unknown;
  ip?: unknown;
  roles?: unknown;
  http?: { publish_address?: unknown; bound_address?: unknown } | null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * `publish_address` looks like `10.0.0.7:9200` or `es-node-1.example:9200`, and
 * on a node that is not serving HTTP it is a bare `-`.
 */
function addressOf(raw: RawNode): string {
  const published = asString(raw.http?.publish_address).trim();
  if (!published || published === "-" || published.includes(" ")) {
    return "";
  }
  return published;
}

function rolesOf(raw: RawNode): string[] {
  if (!Array.isArray(raw.roles)) {
    return [];
  }
  return raw.roles.filter((role): role is string => typeof role === "string");
}

/**
 * Build node specs from a `_nodes/http` payload.
 *
 * `scheme` is not in the payload — Elasticsearch describes where it listens, not
 * how you reach it — so it is supplied once. `weightFor` lets a caller prefer
 * bigger nodes; by default every node is equal, because Elasticsearch does its
 * own shard-level balancing and second-guessing it usually hurts.
 */
export function nodesFromInfo(
  payload: unknown,
  options: { scheme?: string; weightFor?: (node: NodeSpec) => number } = {},
): DiscoveryResult {
  const scheme = options.scheme ?? "http";
  const root = payload as { nodes?: Record<string, RawNode> } | null;
  const raw = root?.nodes;
  if (!raw || typeof raw !== "object") {
    throw new Error("expected a _nodes/http payload with a `nodes` object");
  }

  const nodes: NodeSpec[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const [id, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== "object") {
      skipped.push({ id, reason: "node entry is not an object" });
      continue;
    }
    const address = addressOf(entry);
    if (!address) {
      skipped.push({ id, reason: "no HTTP publish_address (node is not serving HTTP)" });
      continue;
    }
    const spec: NodeSpec = {
      id,
      url: `${scheme}://${address}`,
      roles: rolesOf(entry),
    };
    if (options.weightFor) {
      spec.weight = options.weightFor(spec);
    }
    nodes.push(spec);
  }

  if (nodes.length === 0) {
    throw new Error("no usable node in the payload: every node was skipped");
  }
  return { nodes, skipped };
}

/** The roles worth routing to when the caller wants a specific kind of work. */
export const ROLES = {
  /** Can hold shards: the only nodes that should serve a search that reads data. */
  data: "data",
  /** Can run an ingest pipeline before indexing. */
  ingest: "ingest",
  /** Has no data role; only proxies requests. */
  coordinating: "coordinating_only",
} as const;
