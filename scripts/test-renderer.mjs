import { existsSync, readdirSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { shard: { type: "string" }, list: { type: "boolean" }, "verify-shards": { type: "string" } },
});
const reportDir = "artifacts/ux-verification";
const discovered = readdirSync("tests").filter((name) => name.startsWith("ux-") && name.endsWith(".mjs")).sort();
const shardReport = (index) => join(reportDir, `renderer-shard-${index}.json`);
const revision = process.env.GITHUB_SHA ?? null;

function testsForShard(index, total) {
  if (!Number.isSafeInteger(total) || total < 1 || total > discovered.length || index < 1 || index > total) {
    throw new Error(`Choose a valid renderer shard from 1 through ${discovered.length}.`);
  }
  return discovered.filter((_, position) => position % total === index - 1);
}

if (values["verify-shards"] !== undefined) {
  if (positionals.length || values.shard !== undefined || values.list || !/^\d+$/.test(values["verify-shards"])) {
    throw new Error("Use --verify-shards with the number of renderer shards.");
  }
  const total = Number(values["verify-shards"]);
  testsForShard(1, total);
  const results = [];
  for (let index = 1; index <= total; index++) {
    const expected = testsForShard(index, total);
    const report = JSON.parse(readFileSync(shardReport(index), "utf8"));
    if (report.index !== index || report.total !== total || report.revision !== revision ||
        !Array.isArray(report.results) || report.results.length !== expected.length ||
        !report.results.every((result, position) => result?.test === expected[position] && typeof result.passed === "boolean")) {
      throw new Error(`Renderer shard ${index}/${total} did not report its assigned tests for this revision.`);
    }
    results.push(...report.results);
  }
  results.sort((left, right) => left.test < right.test ? -1 : left.test === right.test ? 0 : 1);
  writeFileSync(join(reportDir, "results.json"), JSON.stringify(results, null, 2));
  console.log(`Renderer checks: ${results.filter((result) => result.passed).length}/${results.length} passed across ${total} shards.`);
  process.exit(results.some((result) => !result.passed) ? 1 : 0);
}

let shard;
if (values.shard !== undefined) {
  const match = /^(\d+)\/(\d+)$/.exec(values.shard);
  if (!match || positionals.length) throw new Error("Use --shard <index>/<total> without individual test names.");
  shard = { index: Number(match[1]), total: Number(match[2]) };
}
const tests = shard ? testsForShard(shard.index, shard.total) : positionals.length ? positionals : discovered;
if (!tests.length) throw new Error("No renderer tests were found.");
if (values.list) {
  console.log(tests.join("\n"));
  process.exit(0);
}

const chrome = process.env.FERN_CHROME_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find(existsSync);
const results = [];
for (const test of tests) {
  console.log(`\nRunning ${test}`);
  const started = Date.now();
  const result = spawnSync(process.execPath, [resolve("tests", test)], {
    env: { ...process.env, ...(chrome ? { FERN_CHROME_PATH: chrome } : {}) },
    stdio: "inherit", timeout: 180_000, windowsHide: true,
  });
  results.push({ test, passed: result.status === 0, seconds: (Date.now() - started) / 1000, error: result.error?.message });
}
mkdirSync(reportDir, { recursive: true });
const output = shard ? shardReport(shard.index) : join(reportDir, positionals.length ? `results-${Date.now()}.json` : "results.json");
writeFileSync(output, JSON.stringify(shard ? { ...shard, revision, results } : results, null, 2));
console.log(`\nRenderer checks: ${results.filter((result) => result.passed).length}/${results.length} passed.`);
process.exitCode = results.some((result) => !result.passed) ? 1 : 0;
