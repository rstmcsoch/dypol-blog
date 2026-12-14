/**
 * Vite plugin: obfuscate admin-panel client chunks only (Stracker pattern).
 * Readers keep plain Vite minify. Writes dist/client/.obfuscated-chunks.json.
 */
import JavaScriptObfuscator from "javascript-obfuscator";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  ADMIN_OBFUSCATOR_OPTIONS,
  READER_HEX_ONLY_OPTIONS,
  OPAQUE_OUTPUT_NAMES,
  shouldObfuscateChunk,
} from "../config/bundle-hardening.mjs";

export { OPAQUE_OUTPUT_NAMES };

export function adminObfuscationPlugin() {
  if (process.env.NO_OBFUSCATE === "1") {
    return {
      name: "dypol-admin-obfuscation",
      apply: "build",
      renderChunk() { return null; },
    };
  }

  let adminCount = 0;
  let readerCount = 0;
  let skipped = 0;
  let hexSampleDone = false;
  const applyReaderHex = process.env.APPLY_READER_HEX === "1";
  const adminNames = [];
  const obfuscatedFiles = [];
  let clientOutDir = null;

  return {
    name: "dypol-admin-obfuscation",
    apply: "build",
    enforce: "post",
    renderChunk: {
      order: "post",
      handler(code, chunk) {
        const outDir = this.environment?.config?.build?.outDir || "";
        const envName = this.environment?.name || "";
        if (envName === "ssr" || outDir.includes("server") || String(chunk.fileName).includes("server/")) {
          return null;
        }
        if (outDir.includes("client")) clientOutDir = outDir;

        const moduleIds = Object.keys(chunk.modules || {});
        const info = { fileName: chunk.fileName, name: chunk.name, moduleIds };

        if (shouldObfuscateChunk(info)) {
          try {
            const result = JavaScriptObfuscator.obfuscate(code, ADMIN_OBFUSCATOR_OPTIONS);
            adminCount++;
            adminNames.push(chunk.name || chunk.fileName);
            obfuscatedFiles.push(chunk.fileName);
            return { code: result.getObfuscatedCode(), map: null };
          } catch (err) {
            this.warn("[obfuscate] admin chunk failed, left minified: " + chunk.fileName + " " + String(err).slice(0, 120));
            skipped++;
            return null;
          }
        }

        readerCount++;
        if (!hexSampleDone && process.env.MEASURE_READER_HEX === "1" && code.length > 50000) {
          hexSampleDone = true;
          try {
            const hexed = JavaScriptObfuscator.obfuscate(code, READER_HEX_ONLY_OPTIONS).getObfuscatedCode();
            console.log("[obfuscate] reader hex-only sample: " + code.length + " -> " + hexed.length + " (delta " + (hexed.length - code.length) + ")");
          } catch {}
        }

        if (applyReaderHex) {
          try {
            return { code: JavaScriptObfuscator.obfuscate(code, READER_HEX_ONLY_OPTIONS).getObfuscatedCode(), map: null };
          } catch { return null; }
        }
        return null;
      },
    },
    writeBundle(options) {
      const dir = options.dir || clientOutDir;
      if (!dir || !String(dir).includes("client")) return;
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, ".obfuscated-chunks.json"),
          JSON.stringify({ admin: obfuscatedFiles, count: obfuscatedFiles.length }, null, 2),
        );
      } catch {}
    },
    closeBundle() {
      if (adminCount || readerCount) {
        console.log("[obfuscate] admin=" + adminCount + " heavy [" + adminNames.slice(0, 12).join(", ") + (adminNames.length > 12 ? ", …" : "") + "], reader/shared=" + readerCount + " plain-minify" + (skipped ? ", failed=" + skipped : "") + (applyReaderHex ? ", reader-hex=ON" : ", reader-hex=OFF"));
      }
    },
  };
}
