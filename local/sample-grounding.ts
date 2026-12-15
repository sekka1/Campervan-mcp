/**
 * Periodic sampling of REAL answers (paid, cheap model). Runs each question N times through the same 2-turn tool
 * loop as `local:ask`, then applies the deterministic checks and prints which answers were flagged, with the
 * flagged own-advice lines, so a human can label each flag as a true or false positive.
 * Not part of CI. See AGENTS.md "Periodic sampling" for WHEN to run it.
 *
 * Requires `pnpm local:server` running. Usage:
 *   pnpm local:sample [questions-file] [repeats]      (defaults: local/grounding-sample-questions.txt, 3)
 *   SAMPLE_DIR=<dir> keeps the raw outputs (default: a fresh temp dir, path is printed).
 * Cost: ~1 cent per 6 answers with the repo's default model; 10 questions x 3 repeats is roughly 5 cents.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error - plain .mjs provider without typings
import Provider from "../scripts/promptfoo-mcp-provider.mjs";
import {
  extractGeneralGuidance,
  findEndorsedListItems,
  findUngroundedClaims,
  parseProviderOutput,
} from "../scripts/grounding-check.mjs";

const file = process.argv[2] ?? "local/grounding-sample-questions.txt";
const repeats = Number(process.argv[3] ?? 3);
const questions = readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
const dir = process.env["SAMPLE_DIR"] ?? mkdtempSync(join(tmpdir(), "grounding-sample-"));
mkdirSync(dir, { recursive: true });

const provider = new Provider({
  config: {
    model: process.env["ASK_MODEL"] ?? "deepseek-ai/DeepSeek-V4-Flash-0731",
    serverUrl: process.env["SERVER_URL"] ?? "http://127.0.0.1:8787",
    apiBaseUrl: "https://api.deepinfra.com/v1/openai",
    apiKeyEnvar: "DEEPINFRA_TOKEN",
  },
});

let total = 0;
let failed = 0;
const endorsed: string[] = [];
const ungrounded: string[] = [];
for (const [qi, question] of questions.entries()) {
  for (let r = 1; r <= repeats; r++) {
    const id = `q${qi + 1}_r${r}`;
    const result = await provider.callApi(question);
    if (result.error || typeof result.output !== "string") {
      failed++;
      console.error(`${id}: provider error: ${result.error ?? "no output"}`);
      continue;
    }
    total++;
    writeFileSync(join(dir, `${id}.txt`), result.output);
    const { answer, evidence, pages } = parseProviderOutput(result.output);
    const e = findEndorsedListItems({ answer, evidence });
    if (e.length) {
      endorsed.push(`${id} [${e.map((c: { value: string }) => c.value).join(",")}] ${question}\n${extractGeneralGuidance(answer)}`);
    }
    const u = findUngroundedClaims({ answer, evidence, pages, question });
    if (u.length) ungrounded.push(`${id}: ${u.map((c: { claim: string }) => c.claim).join("; ")}`);
  }
}
console.log(`\nSampled ${total} answers (${failed} provider errors). Raw outputs: ${dir}`);
console.log(`endorsed-item flags: ${endorsed.length}/${total} answers  (a flag means REVIEW; label each true/false positive)`);
for (const x of endorsed) console.log(`\n--- ${x}`);
console.log(`\nungrounded-claim flags: ${ungrounded.length}/${total} answers`);
for (const x of ungrounded) console.log(`  ${x}`);
