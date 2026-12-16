import { mkdirSync } from "node:fs";
import path from "node:path";

import { build } from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT_DIR = path.join(ROOT, "dist/sqlite-gateway");

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  await build({
    entryPoints: [path.join(ROOT, "scripts/sqlite-gateway/server.ts")],
    outfile: path.join(OUT_DIR, "server.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: true,
    minify: false,
    alias: {
      "@": path.join(ROOT, "src"),
      "cloudflare:workers": path.join(
        ROOT,
        "scripts/sqlite-gateway/cloudflare-workers-shim.ts",
      ),
    },
    banner: {
      js: "import { createRequire as __gatewayCreateRequire } from 'node:module'; const require = __gatewayCreateRequire(import.meta.url);",
    },
  });
  console.log(`Built ${path.join(OUT_DIR, "server.mjs")}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
