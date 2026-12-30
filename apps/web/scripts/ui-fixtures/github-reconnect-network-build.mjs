import { writeFile } from "node:fs/promises";
import { join } from "node:path";
const outdir = process.argv[2];
if (!outdir) throw new Error("Missing fixture output directory");
const result = await Bun.build({
  entrypoints: [
    join(import.meta.dirname, "github-reconnect-network-fixture.tsx"),
  ],
  outdir,
  target: "browser",
  minify: true,
  splitting: true,
  naming: { chunk: "chunk-[name]-[hash].[ext]" },
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success) throw new Error("Fixture build failed");
await writeFile(
  join(outdir, "index.html"),
  '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script>window.process={env:{NODE_ENV:"production"},browser:true};</script><script type="module" src="github-reconnect-network-fixture.js"></script></body></html>',
);
