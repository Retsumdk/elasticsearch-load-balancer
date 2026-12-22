/**
 * The CLI is the part a person meets first, so it is tested as a program:
 * spawn it, read stdout, judge the exit code.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const nodes = join(root, "examples", "nodes.json");

function run(args: string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(["bun", join(root, "src", "cli.ts"), ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode ?? -1,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

describe("balancer cli", () => {
  test("plan prints a table with a header naming the strategy", () => {
    const { code, out } = run(["plan", "--nodes", nodes, "--requests", "9"]);
    expect(code).toBe(0);
    expect(out.split("\n")[0]).toBe("strategy: least");
    expect(out).toContain("http://10.0.0.7:9200");
  });

  test("plan --json is the same data, machine-readable", () => {
    const { code, out } = run(["plan", "--nodes", nodes, "--requests", "6", "--json"]);
    expect(code).toBe(0);
    const entries = JSON.parse(out) as Array<{ id: string; picks: number }>;
    expect(entries).toHaveLength(3);
    expect(entries.reduce((sum, entry) => sum + entry.picks, 0)).toBe(6);
  });

  test("a role filter only routes to nodes that hold it", () => {
    const { code, out } = run(["plan", "--nodes", nodes, "--role", "data", "--requests", "10"]);
    expect(code).toBe(0);
    // The coordinating node is listed but never chosen: it holds no data role.
    const coord = out.split("\n").find((row) => row.trim().startsWith("Yq7m3q")) ?? "";
    expect(coord).toContain("0.0%");
    expect(coord).toContain("10.0.0.9:9200");
  });

  test("drill ejects the failed node and says so", () => {
    const { code, out } = run(["drill", "--nodes", nodes, "--fail", "Yq7m2p:3", "--requests", "6"]);
    expect(code).toBe(0);
    expect(out).toContain("failed Yq7m2p 3x with 503");
    const line = out.split("\n").find((row) => row.trim().startsWith("Yq7m2p")) ?? "";
    expect(line).toContain("ejected");
    expect(line.trimEnd().endsWith("0.0%")).toBe(true);
  });

  test("a bad flag is a usage error, not a crash", () => {
    const { code, err } = run(["plan", "--nodes", nodes, "--strategy", "sideways"]);
    expect(code).toBe(2);
    expect(err).toContain("--strategy must be least, wrr or random");
  });

  test("version prints the version", () => {
    const { code, out } = run(["version"]);
    expect(code).toBe(0);
    expect(out.trim()).toBe("balancer 1.0.0");
  });

  test("no arguments prints usage", () => {
    const { code, out } = run([]);
    expect(code).toBe(0);
    expect(out).toContain("balancer plan");
  });
});
