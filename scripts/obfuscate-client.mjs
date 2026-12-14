#!/usr/bin/env node
/**
 * Deprecated. Admin-only obfuscation now runs inside Vite via
 * scripts/admin-obfuscation-plugin.mjs. Kept so old docs/commands do not break.
 * Set NO_OBFUSCATE=1 to skip the Vite plugin's admin pass (see plugin).
 */
console.log("[obfuscate] no-op: admin obfuscation is handled by the Vite plugin during build");
