import { writeFile } from "node:fs/promises";
import { join } from "node:path";
const outdir = process.argv[2];
if (!outdir) throw new Error("Missing passive recovery fixture directory");
const result = await Bun.build({
  entrypoints: [join(import.meta.dirname, "passive-recovery-fixture.tsx")],
  outdir,
  target: "browser",
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success) throw new Error("Passive recovery fixture bundle failed");
await writeFile(
  join(outdir, "index.html"),
  '<!doctype html><html><body><div id="root"></div><script type="module" src="/passive-recovery-fixture.js"></script></body></html>',
);
