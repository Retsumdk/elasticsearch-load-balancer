#!/usr/bin/env bun
/**
 * The command line: read a cluster's own `_nodes/http` answer and show what this
 * client would do with it.
 *
 *   balancer plan  --nodes examples/nodes.json --strategy wrr --requests 12
 *   balancer drill --nodes examples/nodes.json --fail es-2:2
 *   curl -s localhost:9200/_nodes/http | balancer plan --nodes -
 *
 * Two verbs, because there are only two questions: *where would traffic go* and
 * *what happens when a node dies*. Both answer from the real `Balancer`, never
 * from a second copy of the algorithm.
 */

import { readFileSync } from "node:fs";
import { Balancer, type Strategy } from "./balancer";
import { nodesFromInfo } from "./discovery";
import { formatPlan, plan } from "./plan";

const USAGE = `balancer — route Elasticsearch requests, and prove where they go

  balancer plan  --nodes <file|-> [--strategy least|wrr|random] [--requests N]
                 [--role R] [--scheme http|https] [--json]
  balancer drill --nodes <file|-> [--fail <nodeId>:<times>]... [--requests N]
  balancer version

  --nodes -   reads a _nodes/http payload from stdin`;

interface Args {
  verb: string;
  nodes: string;
  strategy: Strategy;
  requests: number;
  role?: string;
  scheme: string;
  json: boolean;
  fail: Array<{ id: string; times: number }>;
}

function parse(argv: string[]): Args {
  const args: Args = {
    verb: argv[0] ?? "help",
    nodes: "",
    strategy: "least",
    requests: 12,
    scheme: "http",
    json: false,
    fail: [],
  };
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    switch (flag) {
      case "--nodes":
        args.nodes = value ?? "";
        index += 1;
        break;
      case "--strategy":
        if (value !== "least" && value !== "wrr" && value !== "random") {
          throw new Error(`--strategy must be least, wrr or random, not ${value}`);
        }
        args.strategy = value;
        index += 1;
        break;
      case "--requests":
        args.requests = Number(value);
        if (!Number.isInteger(args.requests) || args.requests < 1) {
          throw new Error(`--requests must be a positive integer, not ${value}`);
        }
        index += 1;
        break;
      case "--role":
        args.role = value;
        index += 1;
        break;
      case "--scheme":
        args.scheme = value === "https" ? "https" : "http";
        index += 1;
        break;
      case "--fail": {
        const [id, times] = (value ?? "").split(":");
        if (!id) {
          throw new Error("--fail needs <nodeId> or <nodeId>:<times>");
        }
        args.fail.push({ id, times: Number(times ?? 2) });
        index += 1;
        break;
      }
      case "--json":
        args.json = true;
        break;
      default:
        throw new Error(`unknown option ${flag}`);
    }
  }
  return args;
}

function readPayload(source: string): unknown {
  if (!source || source === "-") {
    return JSON.parse(readFileSync(0, "utf8"));
  }
  return JSON.parse(readFileSync(source, "utf8"));
}

function build(args: Args): Balancer {
  const { nodes, skipped } = nodesFromInfo(readPayload(args.nodes), { scheme: args.scheme });
  for (const skip of skipped) {
    console.error(`skipped ${skip.id}: ${skip.reason}`);
  }
  return new Balancer(nodes, { strategy: args.strategy });
}

function main(argv: string[]): number {
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (argv[0] === "version" || argv[0] === "--version") {
    console.log("balancer 1.0.0");
    return 0;
  }

  const args = parse(argv);
  const balancer = build(args);

  if (args.verb === "drill") {
    for (const failure of args.fail) {
      for (let index = 0; index < failure.times; index += 1) {
        balancer.end({ id: failure.id }, { ok: false, status: 503 });
      }
      console.log(`failed ${failure.id} ${failure.times}x with 503`);
    }
    console.log(formatPlan(plan(balancer, { requests: args.requests, role: args.role }), args.strategy));
    return 0;
  }

  if (args.verb !== "plan") {
    throw new Error(`unknown verb ${args.verb}; try plan or drill`);
  }

  const entries = plan(balancer, { requests: args.requests, role: args.role });
  console.log(args.json ? JSON.stringify(entries, null, 2) : formatPlan(entries, args.strategy));
  return 0;
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
