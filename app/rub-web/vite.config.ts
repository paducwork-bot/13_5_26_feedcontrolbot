import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const apiTarget = `http://127.0.0.1:${process.env.RUB_PORT || "3220"}`;
const PRECOMPRESS_EXTS = new Set([".js", ".mjs", ".css", ".html", ".svg", ".json"]);
const PRECOMPRESS_MIN_BYTES = 1024;

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, out);
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function precompressBuildAssets(): Plugin {
  let outDir = "dist/web";
  return {
    name: "rub-precompress-assets",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      for (const filePath of walkFiles(outDir)) {
        const ext = path.extname(filePath).toLowerCase();
        if (!PRECOMPRESS_EXTS.has(ext)) continue;
        const raw = fs.readFileSync(filePath);
        if (raw.length < PRECOMPRESS_MIN_BYTES) continue;

        const br = zlib.brotliCompressSync(raw, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
            [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
          },
        });
        if (br.length < raw.length) {
          fs.writeFileSync(`${filePath}.br`, br);
        }

        const gz = zlib.gzipSync(raw, { level: 9 });
        if (gz.length < raw.length) {
          fs.writeFileSync(`${filePath}.gz`, gz);
        }
      }
    },
  };
}

function earlyFeedBootstrap(): Plugin {
  return {
    name: "rub-early-bootstrap",
    apply: "build",
    transformIndexHtml(_html, { bundle }) {
      const chunks = Object.values(bundle ?? {}).filter((chunk) => chunk.type === "chunk");
      const bootstrap = chunks.find((chunk) => chunk.name === "bootstrap-request");
      if (!bootstrap || bootstrap.imports.length) {
        throw new Error("The early bootstrap module must be a standalone chunk");
      }
      // main.tsx always imports FeedScreen. Let the HTML parser start its download too.
      const feed = chunks.find((chunk) => chunk.name === "feed-screen");
      if (!feed) throw new Error("Missing FeedScreen preload target");
      return [
        {
          tag: "script",
          attrs: { type: "module", async: true, crossorigin: true, src: "/" + bootstrap.fileName },
          injectTo: "head",
        },
        {
          tag: "link",
          attrs: { rel: "modulepreload", crossorigin: true, href: "/" + feed.fileName },
          injectTo: "head",
        },
      ];
    },
  };
}

export default defineConfig({
  plugins: [react(), earlyFeedBootstrap(), precompressBuildAssets()],
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.endsWith("/src/lib/bootstrap-request.ts")) return "bootstrap-request";
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/")) {
            return "react-vendor";
          }
          if (id.includes("node_modules/zod/")) {
            return "zod-vendor";
          }
          if (id.includes("node_modules/lucide-react/")) {
            return "icons-vendor";
          }
          if (id.includes("node_modules/hls.js/")) {
            return "hls-vendor";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.RUB_DEV_WEB_PORT || 3222),
    strictPort: true,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: false,
      },
    },
  },
});
