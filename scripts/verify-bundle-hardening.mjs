#!/usr/bin/env node
/**
 * Post-build guard for dist/client.
 */
import { readdirSync, readFileSync, statSync, existsSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";

const dist = process.argv[2] || "dist/client";
const fail = [];
const files = [];
const walk = (dir) => {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
};
if (!existsSync(dist)) {
  console.error("Bundle hardening check failed: missing " + dist);
  process.exit(1);
}
walk(dist);
const rel = (p) => relative(dist, p).split(String.fromCharCode(92)).join("/");

for (const f of files) if (f.endsWith(".map")) fail.push("source map shipped: " + rel(f));

const js = files.filter((f) => f.endsWith(".js"));
const assetsJs = js.filter((f) => rel(f).startsWith("assets/"));
const secret = /(?:ADMIN_TOKEN|MCP_TOKEN|SESSION_SECRET)\s*[:=]\s*['"][^'"]{8,}['"]|sk-[A-Za-z0-9]{24,}|AIza[0-9A-Za-z_-]{20,}/;

const readableStem = /^(admin|settings|automation|homepage|activity|messages|editor|stats|ads|help|security|appearance|articles|topics|media|pages|team|ticker|events|health|special)([-.]|$)/i;

const codeByName = new Map();
for (const f of js) {
  const code = readFileSync(f, "utf8");
  const name = rel(f);
  if (code.includes("sourceMappingURL")) fail.push("sourceMappingURL in " + name);
  const hit = code.match(secret);
  if (hit) fail.push("possible secret in " + name + ": " + hit[0].slice(0, 24));
  if (!name.startsWith("assets/")) continue;
  if (!/^assets\/[\w.-]{6,}\.js$/.test(name)) fail.push("unexpected chunk path: " + name);
  const base = name.slice("assets/".length);
  if (readableStem.test(base)) fail.push("readable chunk name: " + name);
  codeByName.set(name, code);
}

let manifest = { admin: [], count: 0 };
const manPath = join(dist, ".obfuscated-chunks.json");
if (!existsSync(manPath)) {
  fail.push("missing .obfuscated-chunks.json (admin obfuscation did not run)");
} else {
  manifest = JSON.parse(readFileSync(manPath, "utf8"));
  if (!manifest.count || !manifest.admin?.length) fail.push("no admin chunk is obfuscated");
}

const htmlFiles = files.filter((f) => f.endsWith(".html"));
const startup = new Set();
for (const hf of htmlFiles) {
  const html = readFileSync(hf, "utf8");
  for (const m of html.matchAll(/\/(assets\/[^\"'\s]+\.js)/g)) startup.add(m[1]);
  for (const m of html.matchAll(/src=\"(\/assets\/[^\"]+\.js)\"/g)) startup.add(m[1].replace(/^\//, ""));
}
if (startup.size === 0) {
  const largest = [...assetsJs].sort((a, b) => statSync(b).size - statSync(a).size)[0];
  if (largest) startup.add(rel(largest));
}
const queue = [...startup];
while (queue.length) {
  const name = queue.pop();
  const code = codeByName.get(name) || "";
  for (const m of code.matchAll(/(?:\bfrom|\bimport)\s*[\"']\.\/([^\"']+\.js)[\"']/g)) {
    const dep = "assets/" + m[1];
    if (!startup.has(dep) && codeByName.has(dep)) { startup.add(dep); queue.push(dep); }
  }
}

const adminSet = new Set((manifest.admin || []).map((n) => n.replace(/^\//, "")));
for (const name of startup) {
  if (adminSet.has(name) || adminSet.has(name.replace(/^assets\//, "assets/"))) {
    fail.push("reader startup chunk is obfuscated (speed cost): " + name);
  }
}

if (fail.length) {
  console.error("Bundle hardening check failed:\n- " + fail.join("\n- "));
  process.exit(1);
}
try { unlinkSync(manPath); } catch {}
console.log("Bundle hardening check passed: " + assetsJs.length + " assets JS, " + manifest.count + " admin chunks obfuscated, " + startup.size + " startup chunks plain, no source maps.");
