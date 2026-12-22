/**
 * elasticsearch-load-balancer — the library entry point.
 *
 * Three pieces, each usable alone:
 *
 *   - `Balancer` (`./balancer`) chooses a node, tracks in-flight work, ejects a
 *     node that keeps failing, and retries on a *different* node.
 *   - `nodesFromInfo` (`./discovery`) turns a cluster's own `_nodes/http` answer
 *     into a node list, so the pool follows the cluster instead of a config file.
 *   - `plan` (`./plan`) is the read-only view: what would be chosen, in order,
 *     and why — the thing you print when someone asks "is it balanced?".
 *
 *   import { Balancer, nodesFromInfo } from "elasticsearch-load-balancer";
 *
 *   const { nodes } = nodesFromInfo(await (await fetch(url)).json());
 *   const balancer = new Balancer(nodes, { strategy: "least" });
 *   const hits = await balancer.execute((node) => fetch(`${node.url}/_search`));
 */

export {
  Balancer,
  NoHealthyNodeError,
  type BalancerOptions,
  type ExecuteOptions,
  type NodeSpec,
  type NodeStats,
  type Outcome,
  type Strategy,
} from "./balancer";

export { nodesFromInfo, ROLES, type DiscoveryResult } from "./discovery";

export { plan, formatPlan, type PlanEntry } from "./plan";

/** Kept in step with `package.json`. */
export const VERSION = "1.0.0";
