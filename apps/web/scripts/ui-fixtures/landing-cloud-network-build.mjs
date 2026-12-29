import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const outdir = process.argv[2];
if (!outdir) throw new Error("Missing output directory");
const result = await Bun.build({
  entrypoints: [join(import.meta.dirname, "landing-cloud-network-fixture.tsx")],
  outdir,
  target: "browser",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "fixture-next-image",
      setup(build) {
        build.onResolve({ filter: /^next\/image$/ }, () => ({
          path: "image",
          namespace: "fixture-next-image",
        }));
        build.onLoad({ filter: /.*/, namespace: "fixture-next-image" }, () => ({
          loader: "js",
          contents:
            'export { Image as default } from "next/dist/client/image-component.js";',
          resolveDir: process.cwd(),
        }));
      },
    },
  ],
});
if (!result.success) throw new Error(JSON.stringify(result.logs));
const require = createRequire(import.meta.url);
const tailwindFile = require.resolve("@tailwindcss/postcss");
const postcss = createRequire(tailwindFile)("postcss");
const tailwind = require(tailwindFile);
const cssFile = join(process.cwd(), "app/globals.css");
const rendered = await postcss([tailwind({ base: process.cwd() })]).process(
  await readFile(cssFile, "utf8"),
  { from: cssFile, to: join(outdir, "global.css") },
);
await writeFile(join(outdir, "global.css"), rendered.css);
await writeFile(
  join(outdir, "index.html"),
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="global.css"><script>document.documentElement.classList.toggle('dark',new URLSearchParams(location.search).get('theme')==='dark')</script></head><body><div id="root"></div><script>window.process={env:{NODE_ENV:'production'},browser:true};</script><script type="module" src="landing-cloud-network-fixture.js"></script></body></html>`,
);
