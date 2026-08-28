import path from "node:path";
import type { NextConfig } from "next";

// Note: backend proxying is handled by `src/app/api/backend/[...path]/route.ts`
// so streaming SSE responses aren't buffered. Don't add a `rewrites()` rule
// here for `/api/backend/*` — it would re-introduce buffering.
const nextConfig: NextConfig = {
  // Emit a self-contained server bundle so the production Docker image
  // can run `node server.js` without copying node_modules.
  output: "standalone",
  // Pin the file-tracing root to this package so the standalone output
  // lands at `.next/standalone/server.js`. Without this, Next walks up
  // looking for a workspace root and nests server.js many directories deep.
  outputFileTracingRoot: path.resolve(__dirname),
  // mermaid v11 is ESM-only; Next.js webpack needs to transpile it
  transpilePackages: ["mermaid"],
  // Hosts permitted to load /_next/* dev resources. Next blocks cross-origin
  // access to them by default, so running `next dev` on a headless box and
  // opening it from another machine serves the HTML shell but refuses every JS
  // chunk — the page renders and then sits at "Loading…" forever, with the
  // reason only visible in the server log.
  //
  // Comma-separated hostnames, e.g. NEXT_ALLOWED_DEV_ORIGINS=192.168.2.46.
  // Empty/unset keeps Next's default (loopback only), and this has no effect on
  // a production build — it is dev-server behaviour only.
  ...(process.env.NEXT_ALLOWED_DEV_ORIGINS
    ? {
        allowedDevOrigins: process.env.NEXT_ALLOWED_DEV_ORIGINS.split(",")
          .map((h) => h.trim())
          .filter((h) => h.length > 0),
      }
    : {}),
};

export default nextConfig;
