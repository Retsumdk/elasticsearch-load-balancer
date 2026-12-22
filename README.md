# elasticsearch-load-balancer

Client-side load balancing for Elasticsearch that knows the difference between **a node that is down** and **a node that is busy** — and refuses to send a request to either.

```console
$ bun src/cli.ts drill --nodes examples/nodes.json --fail Yq7m2p:2 --requests 6
failed Yq7m2p 2x with 503
strategy: least
id      url                   weight  healthy   picks    share
Yq7m1n  http://10.0.0.7:9200       1      yes       3    50.0%
Yq7m2p  http://10.0.0.8:9200       1  ejected       0     0.0%
Yq7m3q  http://10.0.0.9:9200       1      yes       3    50.0%
```

Zero runtime dependencies. TypeScript, `strict`, every behaviour tested against an injected clock and an injected RNG — so the failure paths are tests, not hopes.

## The problem

Elasticsearch gives you a list of nodes and no opinion about which one to use. Everybody writes the same thirty lines: round-robin over the list, `fetch`, and a `catch` that logs. That works until a node stops answering, and then it does the worst possible thing:

- **It keeps sending traffic to the dead node.** Round-robin has no memory.
- **It retries on the same node.** The retry that was supposed to save the request hits the socket that just failed.
- **It has no idea what "busy" means.** A node holding the hot shard answers in 900 ms while its neighbours answer in 8 ms, and round-robin splits the traffic evenly anyway.
- **It cannot tell a 429 from a 503 from a 400.** A 400 is *your* bug and retrying it just repeats the bug; a 429 is the cluster asking for quiet.

The official client has node selectors and a connection pool, but you take the whole client to get them. This is that pool, standalone: 400 lines, no dependencies, usable with `fetch`, with the official client, or with anything else that takes a URL.

## What it does

Four mechanisms, deliberately separate, each one usable alone.

**1. Selection** (`src/balancer.ts`)

| strategy | chooses | use it when |
|---|---|---|
| `least` (default) | fewest in-flight requests, weighted round-robin to break ties | mixed traffic; the node already busy is the node most likely to be slow |
| `wrr` | smooth weighted round-robin | nodes are not equal — bigger heap, more shards, more CPU |
| `random` | weighted random, from an injected RNG | stateless clients that must not herd |

Smooth weighted round-robin is the nginx algorithm, not the naive one: with weights 3:1 the naive version sends `A A A B`, the smooth version sends `A B A A` — the heavy node is never starved of a slot and the light node is never starved of traffic.

**2. Ejection** — `end(node, {ok, status})` counts consecutive failures. At `failureThreshold` (2 by default) the node is ejected until `now + cooldown`, where `cooldown = min(base * 2^(ejections-1), max)` with 10% jitter. Jitter matters: without it, every client in the fleet comes back in the same millisecond and the recovering node is killed by the queue.

Ejections do **not** reset on a single success. A node that flaps keeps its longer cooldown until `reset()` says otherwise — a flapping node is exactly the one you should not trust immediately.

**3. Retry on a *different* node** — `execute(fn)` picks, runs, and on a retryable failure picks again while excluding every node it has already tried. It will not retry a 4xx (your request is wrong; repeating it is just louder), it will retry a 5xx, a 429, or a connection error. `idempotent: false` stops the retry unless the error says the request never left (`retrySafe`), which is the correct rule for indexing without an idempotency key.

**4. Discovery** (`src/discovery.ts`) — `nodesFromInfo(await (await fetch(...)).json())` turns `GET _nodes/http` into a node list with ids, roles and addresses. Nodes that are not serving HTTP are **skipped with a reason**, never silently dropped:

```ts
const { nodes, skipped } = nodesFromInfo(payload);
// skipped: [{ id: "Yq7m4r", reason: "no HTTP publish_address (node is not serving HTTP)" }]
```

A pool built from the cluster's own answer follows a resize, a rolling restart and a node replacement without anybody editing a config file. Roles come along too, so `pick("data")` routes only to nodes that can actually hold a shard, and `data` matches `data_hot`/`data_warm`/`data_content` without listing them.

## Use it

```bash
bun add elasticsearch-load-balancer   # or: npm install elasticsearch-load-balancer
```

```ts
import { Balancer, nodesFromInfo, httpError } from "elasticsearch-load-balancer";

const info = await (await fetch("http://localhost:9200/_nodes/http")).json();
const balancer = new Balancer(nodesFromInfo(info).nodes, { strategy: "least" });

const response = await balancer.execute(async (node) => {
  const res = await fetch(`${node.url}/logs-*/_search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: { match_all: {} }, size: 1 }),
  });
  // execute() understands this shape: status on the error, not just a string.
  if (!res.ok) throw httpError(res.status, await res.text());
  return res.json();
});

for (const node of balancer.snapshot()) {
  console.log(node.id, node.healthy, node.requests, node.failures, `${node.lastLatencyMs}ms`);
}
```

`execute` decides *where* the request runs and whether it runs again. It does not own your HTTP client, your timeout, or your abort signal — it gives you a `{ id, url }` and gets out of the way.

## See where traffic would go

`plan` runs the real `pick()` N times against the real pool — no simulation, no second copy of the algorithm — and counts.

```console
$ bun src/cli.ts plan --nodes examples/nodes.json --strategy wrr --requests 8
strategy: wrr
id      url                   weight  healthy   picks    share
Yq7m1n  http://10.0.0.7:9200       1      yes       3    37.5%
Yq7m2p  http://10.0.0.8:9200       1      yes       3    37.5%
Yq7m3q  http://10.0.0.9:9200       1      yes       2    25.0%
```

```console
$ curl -s localhost:9200/_nodes/http | bun src/cli.ts plan --nodes - --role data --json
```

`drill` is the other question: *what happens when a node dies?* It reports failures against a node without any network at all, then prints the plan the balancer would now produce. `--fail <id>:<times>` can be repeated, so a partial outage with a flapping node is one command.

Both verbs are tested as programs: the suite spawns the CLI and judges stdout, stderr and exit codes.

## API

| export | what it is |
|---|---|
| `new Balancer(nodes, options)` | the pool. Validates ids, URLs and weights in the constructor and refuses a pool that cannot work. |
| `balancer.pick(role?, exclude?)` | choose a node without marking it busy. Throws `NoHealthyNodeError` with the ejected list and when the earliest returns. |
| `balancer.begin(node)` / `balancer.end(node, outcome)` | bracket a request. `end` is what ejects. |
| `balancer.execute(fn, options?)` | pick, run, record, retry on another node. |
| `balancer.snapshot()` | per-node stats, sorted by id so it diffs cleanly. |
| `balancer.reset(id?)` | put a node (or all of them) back into rotation, and zero its cooldown. |
| `nodesFromInfo(payload, opts?)` | `_nodes/http` → `{ nodes, skipped }`. |
| `plan(balancer, opts?)` / `formatPlan(entries)` | the read-only distribution, and its terminal table. |
| `httpError(status, message?)` | the error shape `execute` reads a status from. |

Errors: `NoHealthyNodeError` (nothing in the pool can take the request — the message says which nodes are out and for how long) and whatever your `fn` throws.

## Design decisions

**Why ejection and not a circuit breaker?** A breaker is per-endpoint state you have to key, size and expire; for a pool of three to thirty homogeneous nodes, "this node has failed twice in a row, rest it" is the same idea with none of the expiry policy. Ejection is O(1), it lives next to the node, and it is visible in `snapshot()`.

**Why track in-flight at all?** Because `least` is only real if something decrements. A strategy that reads a number nobody maintains is a random strategy with extra steps. `begin`/`end` is two lines in your wrapper, and `execute` does it for you.

**Why the role filter falls back to the whole pool.** A `--role` that matches nothing is a configuration mistake, and taking a cluster down because of a typo is a worse failure than ignoring the filter. The fallback is documented, not silent in the logs.

**Why an injected clock and RNG.** Cooldown, jitter and half-open recovery are the parts that decide whether an incident recovers. A test that sleeps for them is a test nobody runs. The suite moves time by calling `now()`.

**What it does not do.** No shard awareness (asking a node with the hot shard to be quieter is the cluster's job), no cross-client coordination, no caching, no retries with backoff — that belongs above this layer, where the retry budget can be shared.

## Development

```bash
bun install
bun test          # 50 tests, no network, no sleeps
bunx tsc --noEmit # strict
bun run build     # emits dist/ with .d.ts
```

Layout: `balancer.ts` is the pool and the state machine, `discovery.ts` reads `_nodes/http`, `plan.ts` is the read-only view, `cli.ts` is the surface, `index.ts` re-exports all three.

## License

MIT — see [LICENSE](LICENSE).
