/**
 * Build-time hardening for the admin-panel client chunks only.
 * Readers get plain Vite minification (speed). Deterrence only.
 */

export const OPAQUE_OUTPUT_NAMES = {
  entryFileNames: "assets/[hash].js",
  chunkFileNames: "assets/[hash].js",
  assetFileNames: "assets/[hash][extname]",
};

export const ADMIN_OBFUSCATOR_OPTIONS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.75,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.35,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  ignoreImports: true,
  numbersToExpressions: false,
  renameGlobals: false,
  renameProperties: false,
  seed: 20261214,
  selfDefending: false,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 8,
  stringArray: true,
  stringArrayEncoding: ["rc4"],
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayThreshold: 0.85,
  stringArrayIndexShift: true,
  stringArrayWrappersCount: 2,
  stringArrayWrappersType: "function",
  transformObjectKeys: true,
  unicodeEscapeSequence: false,
  sourceMap: false,
  target: "browser",
  sourceType: "module",
  log: false,
};

/** Measured: hex-only grows reader gzip ~43% on main chunk — keep OFF. */
export const READER_HEX_ONLY_OPTIONS = {
  compact: true,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: "hexadecimal",
  ignoreImports: true,
  numbersToExpressions: false,
  renameGlobals: false,
  renameProperties: false,
  seed: 20261214,
  selfDefending: false,
  simplify: true,
  splitStrings: false,
  stringArray: false,
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
  sourceMap: false,
  target: "browser",
  sourceType: "module",
  log: false,
};

const normalise = (value) => value.split(String.fromCharCode(92)).join("/");

export const ADMIN_SOURCE_MARKERS = [
  "/src/routes/admin/",
  "/src/routes/admin.tsx",
  "/src/components/admin/",
];

export function pathIsAdminSource(id) {
  const n = normalise(id);
  return ADMIN_SOURCE_MARKERS.some((m) => n.includes(m));
}

export function shouldObfuscateChunk({ fileName, name, moduleIds }) {
  const path = normalise(fileName || "");
  const baseName = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const chunkName = String(name || "").toLowerCase();
  if (baseName.startsWith("vendor") || chunkName.startsWith("vendor")) return false;
  const firstParty = (moduleIds || [])
    .map(normalise)
    .filter((id) => id.includes("/src/") || id.includes("src/"));
  if (firstParty.length === 0) return false;
  return firstParty.every(pathIsAdminSource);
}

export function looksHeavilyObfuscated(code) {
  if (!code || code.length < 200) return false;
  const shuffle =
    code.includes("while(!![])") ||
    (code.includes("for(;;)") &&
      code.includes("parseInt") &&
      (code.includes(".push") || code.includes("['push']")));
  if (!shuffle) return false;
  if (code.includes("decodeURIComponent") && code.includes("fromCharCode")) return true;
  if ((code.match(/_0x[0-9a-f]{4,}/g) || []).length > 20) return true;
  // RC4 string-array often leaves backtick keys after simplify
  if (code.includes("parseInt") && code.includes("`") && code.includes("for(;;)")) return true;
  return false;
}
