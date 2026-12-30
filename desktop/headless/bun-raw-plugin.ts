import { plugin } from "bun";
import fs from "node:fs";
import path from "node:path";

/**
 * Bun preload plugin enabling Vite-style `?raw` text imports (used by `@content/skill` for `muse4ai://guide`).
 */
plugin({
  name: "muse4ai-raw-text",
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, (args) => {
      const clean = args.path.replace(/\?raw$/, "");
      const baseDir = args.importer ? path.dirname(args.importer) : process.cwd();
      return { path: path.resolve(baseDir, clean), namespace: "muse4ai-raw-text" };
    });
    build.onLoad({ filter: /.*/, namespace: "muse4ai-raw-text" }, (args) => ({
      contents: `export default ${JSON.stringify(fs.readFileSync(args.path, "utf8"))};`,
      loader: "js",
    }));
  },
});
