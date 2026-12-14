#!/usr/bin/env node
/**
 * Build-time client obfuscation (deterrence, not secrecy).
 *
 * Runs AFTER vite build, over dist/client/assets/*.js only.
 * Repo source stays readable; only the shipped/prod bundle is obfuscated.
 * Workers Builds runs `npm run build`, so this is in the deploy pipeline.
 *
 * Honest limit: anything that runs in a browser is still recoverable.
 * Skipped when NO_OBFUSCATE=1. Secrets stay server-side (Worker).
 *
 * Size tiers: large chunks (>=150 KB or chart vendor names) get a light
 * pass (hex ids + string-array rotate/shuffle, no base64, no control-flow,
 * no dead-code) so gzip stays closer to baseline. Smaller app chunks get
 * the full moderate pass (control-flow, dead-code, base64 strings).
 * Self-defending and anti-debug are OFF (freeze risk for normal users).
 * The FOUC theme-boot inline script stays compact (not obfuscated) —
 * it is not sensitive and a 5x inline tax would hurt LCP.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import JO from "javascript-obfuscator";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(__dirname, "..", "dist", "client", "assets");

if (process.env.NO_OBFUSCATE === "1") {
  console.log("[obfuscate] NO_OBFUSCATE=1 -> skipped");
  process.exit(0);
}

const BASE = {
  target: "browser",
  compact: true,
  identifierNamesGenerator: "hexadecimal",
  renameGlobals: false,
  stringArray: true,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayIndexShift: true,
  stringArrayWrappersCount: 1,
  stringArrayWrappersType: "function",
  splitStrings: false,
  selfDefending: false,
  debugProtection: false,
  disableConsoleOutput: false,
  transformObjectKeys: false,
  numbersToExpressions: false,
  simplify: true,
  unicodeEscapeSequence: false,
  sourceMap: false,
  seed: 20261214,
  log: false,
};

const FULL = {
  ...BASE,
  stringArrayThreshold: 0.75,
  stringArrayEncoding: ["base64"],
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.4,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.1,
};

const LIGHT = {
  ...BASE,
  stringArrayThreshold: 0.6,
  stringArrayEncoding: [],
  controlFlowFlattening: false,
  deadCodeInjection: false,
};

const LIGHT_NAME = /^(BarChart|recharts|vendor)/i;
const LIGHT_BYTES = 150_000;

function pickOptions(file, bytes) {
  const name = basename(file);
  if (LIGHT_NAME.test(name) || bytes >= LIGHT_BYTES) return { label: "light", opts: LIGHT };
  return { label: "full", opts: FULL };
}

function listJs(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listJs(p));
    else if (name.endsWith(".js")) out.push(p);
  }
  return out;
}

const files = listJs(ASSETS_DIR);
let before = 0, after = 0, failed = 0, fullN = 0, lightN = 0;
const t0 = Date.now();
for (const file of files) {
  const src = readFileSync(file, "utf8");
  const bytes = Buffer.byteLength(src);
  before += bytes;
  const { label, opts } = pickOptions(file, bytes);
  if (label === "full") fullN++; else lightN++;
  try {
    const res = JO.obfuscate(src, opts);
    const code = res.getObfuscatedCode();
    writeFileSync(file, code);
    after += Buffer.byteLength(code);
  } catch (err) {
    failed++;
    after += bytes;
    console.error("[obfuscate] FAILED (left as-is):", file.replace(ASSETS_DIR, "assets"), String(err).slice(0, 160));
  }
}
const kb = (n) => (n / 1024).toFixed(0) + " KB";
console.log(
  "[obfuscate] " + files.length + " files (" + fullN + " full, " + lightN + " light), " +
  failed + " failed, " + kb(before) + " -> " + kb(after) +
  " (x" + (after / before).toFixed(2) + ") in " + ((Date.now() - t0) / 1000).toFixed(1) + "s"
);
if (failed > 0) process.exitCode = 1;
