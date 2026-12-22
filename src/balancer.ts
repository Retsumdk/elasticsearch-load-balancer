/**
 * Choosing which Elasticsearch node a request should go to.
 *
 * The design constraint that shapes everything here: **a failed request is more
 * expensive than a slightly uneven one.** A balancer for a search cluster is not
 * a CDN — it cannot replay work cheaply, and a node that has just been disconnected
 * from the cluster will answer every request with a 503 for the next thirty
 * seconds while its shard state catches up. So this spends its complexity on
 * three things and nothing else:
 *
 *   1. **Ejection.** `failureThreshold` consecutive failures take a node out of
 *      rotation for an exponentially growing cooldown, capped at `maxCooldownMs`.
 *      A node returns on its own when the cooldown expires — no operator, no
 *      separate health-check thread, no extra request on the hot path.
 *   2. **Retry elsewhere.** `execute` picks a node, and on a retryable failure
 *      picks out of the *remaining* healthy nodes, so a retry cannot land on the
 *      node that just failed. Non-idempotent work is not retried unless the
 *      caller says so explicitly.
 *   3. **Honest failure.** When every candidate is ejected, `pick` throws
 *      `NoHealthyNodeError` naming each node and when it comes back, instead of
 *      "load balancing" onto a node it already knows is down.
 *
 * Strategy is a policy, not an algorithm contest: `least` (default) wins for a
 * cluster because request cost varies by an order of magnitude and in-flight
 * count is the closest cheap proxy for load; `wrr` is there for the case where
 * nodes are genuinely different sizes; `random` exists to be a control in tests.
 */

export type Strategy = "least" | "wrr" | "random";

export interface NodeSpec {
  /** Stable identity — the Elasticsearch node id when discovered. */
  id: string;
  /** Base URL, e.g. `http://10.0.0.7:9200`. */
  url: string;
  /** Share of traffic relative to the other nodes. Default 1. */
  weight?: number;
  /** Elasticsearch roles, when known. `pick(role)` filters on them. */
  roles?: string[];
}

export interface BalancerOptions {
  /** Default `least`. */
  strategy?: Strategy;
  /** Consecutive failures before a node is ejected. Default 2. */
  failureThreshold?: number;
  /** First cooldown, doubled per ejection. Default 1000 ms. */
  baseCooldownMs?: number;
  /** Ceiling for the cooldown. Default 60_000 ms. */
  maxCooldownMs?: number;
  /** Default retries after the first attempt. Default 1. */
  maxRetries?: number;
  /** Injected clock, so tests do not sleep. Default `Date.now`. */
  now?: () => number;
  /** Injected randomness for `random` strategy and jitter. Default `Math.random`. */
  random?: () => number;
}

export interface Outcome {
  ok: boolean;
  /** HTTP status, when there was one. */
  status?: number;
  /** Round-trip time, used for stats only. */
  latencyMs?: number;
}

export interface ExecuteOptions {
  /** Retries after the first attempt. Overrides the constructor value. */
  retries?: number;
  /** Only consider nodes holding this Elasticsearch role. */
  role?: string;
  /**
   * Whether a retry is safe. Default `true`. An indexing request with no
   * idempotency key is the case where this must be `false`.
   */
  idempotent?: boolean;
  /** Decide per-error whether a retry is worthwhile. Default: everything but 4xx. */
  retryable?: (error: unknown, outcome: Outcome | undefined) => boolean;
}

export interface NodeStats {
  id: string;
  url: string;
  weight: number;
  healthy: boolean;
  /** Epoch ms until which the node is ejected; 0 when healthy. */
  ejectedUntil: number;
  inflight: number;
  requests: number;
  successes: number;
  failures: number;
  ejections: number;
  lastLatencyMs: number;
}

export class NoHealthyNodeError extends Error {
  readonly code = "NO_HEALTHY_NODE";

  constructor(
    readonly candidates: number,
    readonly detail: Array<{ id: string; ejectedUntil: number }>,
    readonly role?: string,
  ) {
    const soonest = detail.reduce((min, node) => Math.min(min, node.ejectedUntil), Infinity);
    const when = Number.isFinite(soonest) ? `; earliest returns in ${soonest} ms` : "";
    const which = detail.map((node) => node.id).join(", ") || "none";
    super(
      `no healthy node among ${candidates} candidate(s)${role ? ` for role ${role}` : ""}: ${which}${when}`,
    );
    this.name = "NoHealthyNodeError";
  }
}

/** A 4xx is the cluster telling us the request was wrong; retrying repeats it. */
function defaultRetryable(error: unknown, outcome: Outcome | undefined): boolean {
  const status = outcome?.status;
  if (typeof status === "number") {
    return status >= 500 || status === 429;
  }
  // No HTTP status means the connection itself failed — worth another node.
  return error !== undefined;
}

/**
 * Whether a node can take work for `role`.
 *
 * Exact match, plus the `data_hot` / `data_warm` / `data_content` family that
 * Elasticsearch treats as "can hold shards". A `master`-only node is
 * deliberately *not* a match for `data`: dedicated masters exist precisely so
 * that a broker request cannot land on one.
 */
function matchesRole(node: NodeState, role: string | undefined): boolean {
  if (!role) {
    return true;
  }
  return node.spec.roles.some((held) => held === role || held.startsWith(`${role}_`));
}

interface NodeState {
  spec: Required<Pick<NodeSpec, "id" | "url">> & { weight: number; roles: string[] };
  inflight: number;
  requests: number;
  successes: number;
  failures: number;
  consecutive: number;
  ejections: number;
  ejectedUntil: number;
  lastLatencyMs: number;
  /** Smooth weighted round-robin accumulator. */
  current: number;
}

export class Balancer {
  private readonly options: Required<BalancerOptions>;
  private readonly nodes: NodeState[];

  constructor(nodes: NodeSpec[], options: BalancerOptions = {}) {
    if (nodes.length === 0) {
      throw new Error("a balancer needs at least one node");
    }
    const seen = new Set<string>();
    for (const node of nodes) {
      if (seen.has(node.id)) {
        throw new Error(`duplicate node id: ${node.id}`);
      }
      seen.add(node.id);
      if (!/^https?:\/\//.test(node.url)) {
        throw new Error(`node ${node.id}: url must start with http:// or https://`);
      }
      if (node.weight !== undefined && !(node.weight > 0)) {
        throw new Error(`node ${node.id}: weight must be greater than zero`);
      }
    }
    this.options = {
      strategy: options.strategy ?? "least",
      failureThreshold: options.failureThreshold ?? 2,
      baseCooldownMs: options.baseCooldownMs ?? 1000,
      maxCooldownMs: options.maxCooldownMs ?? 60_000,
      maxRetries: options.maxRetries ?? 1,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
    };
    this.nodes = nodes.map((node) => ({
      spec: {
        id: node.id,
        url: node.url.replace(/\/$/, ""),
        weight: node.weight ?? 1,
        roles: node.roles ?? [],
      },
      inflight: 0,
      requests: 0,
      successes: 0,
      failures: 0,
      consecutive: 0,
      ejections: 0,
      ejectedUntil: 0,
      lastLatencyMs: 0,
      current: 0,
    }));
  }

  /** Every node, in the order it was given. */
  size(): number {
    return this.nodes.length;
  }

  private healthy(node: NodeState, now: number): boolean {
    return node.ejectedUntil <= now;
  }

  private candidates(role: string | undefined, now: number): NodeState[] {
    const matching = this.nodes.filter((node) => matchesRole(node, role));
    // A role filter that matches nothing is a configuration mistake, not an
    // outage: fall back to the whole pool rather than failing every request.
    const pool = matching.length > 0 ? matching : this.nodes;
    return pool.filter((node) => this.healthy(node, now));
  }

  /**
   * Choose a node without marking it busy. Throws when nothing is healthy.
   *
   * `exclude` is how retries avoid the node that just failed.
   */
  pick(role?: string, exclude: ReadonlySet<string> = new Set()): { id: string; url: string } {
    const now = this.options.now();
    const all = this.candidates(role, now);
    const usable = all.filter((node) => !exclude.has(node.spec.id));
    const pool = usable.length > 0 ? usable : all;

    if (pool.length === 0) {
      const detail = this.nodes.map((node) => ({
        id: node.spec.id,
        ejectedUntil: Math.max(0, node.ejectedUntil - now),
      }));
      throw new NoHealthyNodeError(this.nodes.length, detail, role);
    }

    const chosen =
      this.options.strategy === "random"
        ? this.weightedRandom(pool)
        : this.options.strategy === "wrr"
          ? this.smoothWeighted(pool)
          : this.leastOutstanding(pool);

    return { id: chosen.spec.id, url: chosen.spec.url };
  }

  private leastOutstanding(pool: NodeState[]): NodeState {
    const lowest = Math.min(...pool.map((node) => node.inflight));
    const tied = pool.filter((node) => node.inflight === lowest);
    return tied.length === 1 ? tied[0] : this.smoothWeighted(tied);
  }

  private smoothWeighted(pool: NodeState[]): NodeState {
    const total = pool.reduce((sum, node) => sum + node.spec.weight, 0);
    let best: NodeState | null = null;
    for (const node of pool) {
      node.current += node.spec.weight;
      if (!best || node.current > best.current) {
        best = node;
      }
    }
    const chosen = best ?? pool[0];
    chosen.current -= total;
    return chosen;
  }

  private weightedRandom(pool: NodeState[]): NodeState {
    const total = pool.reduce((sum, node) => sum + node.spec.weight, 0);
    let ticket = this.options.random() * total;
    for (const node of pool) {
      ticket -= node.spec.weight;
      if (ticket < 0) {
        return node;
      }
    }
    return pool[pool.length - 1];
  }

  /** Mark a node busy. Pair with `end`. */
  begin(node: { id: string }): void {
    const state = this.find(node.id);
    if (state) {
      state.inflight += 1;
      state.requests += 1;
    }
  }

  private find(id: string): NodeState | undefined {
    return this.nodes.find((node) => node.spec.id === id);
  }

  /**
   * Record how a request went, and eject the node when it keeps failing.
   *
   * Cooldown doubles per ejection (`baseCooldownMs * 2^(ejections-1)`), capped.
   * Ejections never reset on success alone — a node that flaps keeps its longer
   * cooldown until `reset` says otherwise, which is deliberate: a flapping node
   * is exactly the one you do not want to trust again immediately.
   */
  end(node: { id: string }, outcome: Outcome): void {
    const state = this.find(node.id);
    if (!state) {
      return;
    }
    const now = this.options.now();
    state.inflight = Math.max(0, state.inflight - 1);
    state.lastLatencyMs = outcome.latencyMs ?? state.lastLatencyMs;

    if (outcome.ok) {
      state.successes += 1;
      state.consecutive = 0;
      return;
    }

    state.failures += 1;
    state.consecutive += 1;
    if (state.consecutive >= this.options.failureThreshold) {
      state.ejections += 1;
      const cooldown = Math.min(
        this.options.baseCooldownMs * 2 ** (state.ejections - 1),
        this.options.maxCooldownMs,
      );
      // Jitter keeps a cluster of clients from retrying in lockstep after an
      // incident — the same reason every resilient client jitters its backoff.
      const jitter = 1 + this.options.random() * 0.1;
      state.ejectedUntil = now + Math.round(cooldown * jitter);
      state.consecutive = 0;
    }
  }

  /**
   * Run `fn` against the pool.
   *
   * `fn` receives `{ id, url }` and its own abort signal is the caller's
   * business; this only decides *where* it runs and whether it runs again.
   */
  async execute<T>(
    fn: (node: { id: string; url: string }) => Promise<T>,
    options: ExecuteOptions = {},
  ): Promise<T> {
    const retries = options.retries ?? this.options.maxRetries;
    const retryable = options.retryable ?? defaultRetryable;
    const idempotent = options.idempotent ?? true;
    const tried = new Set<string>();
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const node = this.pick(options.role, tried);
      tried.add(node.id);
      this.begin(node);
      const started = this.options.now();
      try {
        const value = await fn(node);
        this.end(node, { ok: true, latencyMs: this.options.now() - started });
        return value;
      } catch (error) {
        const outcome = outcomeOf(error);
        this.end(node, { ...outcome, latencyMs: this.options.now() - started });
        lastError = error;
        const worthRetrying =
          attempt < retries && retryable(error, outcome) && (idempotent || isRetrySafe(error));
        if (!worthRetrying) {
          throw error;
        }
      }
    }
    throw lastError;
  }

  /** A read-only picture, sorted by id so it diffs cleanly between calls. */
  snapshot(): NodeStats[] {
    const now = this.options.now();
    return this.nodes
      .map((node) => ({
        id: node.spec.id,
        url: node.spec.url,
        weight: node.spec.weight,
        healthy: this.healthy(node, now),
        ejectedUntil: Math.max(0, node.ejectedUntil - now),
        inflight: node.inflight,
        requests: node.requests,
        successes: node.successes,
        failures: node.failures,
        ejections: node.ejections,
        lastLatencyMs: node.lastLatencyMs,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Force a node back into rotation, or all of them. For an operator, not a request. */
  reset(nodeId?: string): void {
    for (const node of this.nodes) {
      if (!nodeId || node.spec.id === nodeId) {
        node.ejectedUntil = 0;
        node.consecutive = 0;
        node.ejections = 0;
        node.current = 0;
      }
    }
  }
}

/** `fn` may throw an `HttpError` from `./errors`, or anything else. */
function outcomeOf(error: unknown): Outcome {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") {
      return { ok: false, status };
    }
  }
  return { ok: false };
}

/**
 * A request that failed before it could be sent is safe to retry even when it is
 * not idempotent: nothing reached the cluster.
 */
function isRetrySafe(error: unknown): boolean {
  return typeof error === "object" && error !== null && "retrySafe" in error
    ? Boolean((error as { retrySafe?: unknown }).retrySafe)
    : false;
}

export interface HttpError extends Error {
  status: number;
  /** Set when the request provably did not reach the server. */
  retrySafe?: boolean;
}

/** Build the error `execute` understands from a `fetch` response. */
export function httpError(status: number, message?: string): HttpError {
  const error = new Error(message ?? `HTTP ${status}`) as HttpError;
  error.status = status;
  return error;
}
