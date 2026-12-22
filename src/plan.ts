/**
 * The read-only view: what would be chosen, in order, and why.
 *
 * A load balancer is the kind of component people stop trusting quietly. They
 * notice that one node takes twice the traffic, they suspect the algorithm, and
 * there is no way to look at it. `plan` answers that by running the real
 * `pick()` N times against the real pool — no simulation, no second
 * implementation — and reporting the resulting distribution next to each node's
 * weight and health.
 *
 * What it cannot tell you is whether the *cluster* is balanced: shard placement
 * and query cost are the cluster's business, and a node holding the hot shard is
 * legitimately busier. It tells you what this client will do, which is the only
 * thing this client gets to decide.
 */

import type { Balancer, Strategy } from "./balancer";

export interface PlanEntry {
  id: string;
  url: string;
  weight: number;
  healthy: boolean;
  /** Times this node was chosen in the run. */
  picks: number;
  /** Share of the run, 0–1, rounded to four places. */
  share: number;
}

export interface PlanOptions {
  /** How many picks to simulate. Default 100. */
  requests?: number;
  /** Only consider nodes with this Elasticsearch role. */
  role?: string;
}

/**
 * Pick `requests` times and count. The balancer's own round-robin state is used,
 * so calling this twice in a row produces two different sequences — that is the
 * algorithm, not a bug. Reset with `balancer.reset()` if a plan must be
 * reproducible from a cold start.
 */
export function plan(balancer: Balancer, options: PlanOptions = {}): PlanEntry[] {
  const requests = Math.max(1, Math.floor(options.requests ?? 100));
  const counts = new Map<string, number>(balancer.snapshot().map((node) => [node.id, 0]));

  for (let index = 0; index < requests; index += 1) {
    const node = balancer.pick(options.role);
    counts.set(node.id, (counts.get(node.id) ?? 0) + 1);
  }

  return balancer.snapshot().map((node) => {
    const picks = counts.get(node.id) ?? 0;
    return {
      id: node.id,
      url: node.url,
      weight: node.weight,
      healthy: node.healthy,
      picks,
      share: Math.round((picks / requests) * 10_000) / 10_000,
    };
  });
}

/** A fixed-width table, because this usually ends up in a terminal or a ticket. */
export function formatPlan(entries: PlanEntry[], strategy: Strategy | string = "least"): string {
  if (entries.length === 0) {
    return "no nodes";
  }
  const idWidth = Math.max(2, ...entries.map((entry) => entry.id.length));
  const urlWidth = Math.max(3, ...entries.map((entry) => entry.url.length));
  const header = [
    "id".padEnd(idWidth),
    "url".padEnd(urlWidth),
    "weight".padStart(6),
    "healthy".padStart(7),
    "picks".padStart(6),
    "share".padStart(7),
  ].join("  ");

  const rows = entries.map((entry) =>
    [
      entry.id.padEnd(idWidth),
      entry.url.padEnd(urlWidth),
      String(entry.weight).padStart(6),
      (entry.healthy ? "yes" : "ejected").padStart(7),
      String(entry.picks).padStart(6),
      `${(entry.share * 100).toFixed(1)}%`.padStart(7),
    ].join("  "),
  );

  return [`strategy: ${strategy}`, header, ...rows].join("\n");
}
