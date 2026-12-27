// Invoked with Bun by run.mjs. This creates disposable local artifacts only.
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const outdir = process.argv[2];
if (!outdir) throw new Error("Missing fixture output directory");

const actionStubs = {
  "@/lib/git/actions/discard": ["discardChanges"],
  "@/lib/github/actions/pr": [
    "generatePrContent",
    "mergePr",
    "openPullRequest",
  ],
  "@/lib/github/queries/pr": ["getMergeReadiness"],
};

const result = await Bun.build({
  entrypoints: [join(import.meta.dirname, "fixture.tsx")],
  outdir,
  target: "browser",
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
    "process.env.NEXT_PUBLIC_APP_URL": '"http://localhost"',
  },
  plugins: [
    {
      name: "fixture: fail-closed Next server actions",
      setup(build) {
        // Next normally replaces these server modules with action references.
        // A standalone Bun build must do that boundary explicitly; no requests
        // or server-side effects are allowed in visual fixtures.
        build.onResolve(
          {
            filter:
              /^@\/lib\/(git\/actions\/discard|github\/actions\/pr|github\/queries\/pr)$/,
          },
          ({ path }) => ({ path, namespace: "fixture-action" }),
        );
        build.onLoad(
          { filter: /.*/, namespace: "fixture-action" },
          ({ path }) => ({
            loader: "js",
            contents: actionStubs[path]
              .map(
                (name) =>
                  `export async function ${name}(){throw new Error("Fixture blocks server action: ${name}")}`,
              )
              .join("\n"),
          }),
        );
      },
    },
  ],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  throw new Error("Fixture bundle failed");
}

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
  `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="global.css"><link rel="stylesheet" href="fixture.css">
<style>:root{--font-inter-sans:Arial,sans-serif;--font-jetbrains-mono:monospace}</style>
<title>Entry UI fixture</title>
</head><body><div id="root"></div>
<script>window.process={env:{NODE_ENV:"production"},browser:true};</script>
<script type="module" src="fixture.js"></script></body></html>`,
);
