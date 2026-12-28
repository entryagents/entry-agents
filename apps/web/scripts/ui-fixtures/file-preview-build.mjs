// Unique settings fixture builder. No mutation-capable server action allowed.
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const outdir = process.argv[2];
if (!outdir) throw new Error("Missing settings fixture directory");
const result = await Bun.build({
  entrypoints: [join(import.meta.dirname, "file-preview-fixture.tsx")],
  outdir,
  target: "browser",
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
    "process.env.NEXT_PUBLIC_APP_URL": '"http://localhost"',
  },
  plugins: [
    {
      name: "settings fixture: block auth actions",
      setup(build) {
        build.onResolve({ filter: /^@\/app\/providers$/ }, ({ path }) => ({
          path,
          namespace: "fixture-theme",
        }));
        build.onLoad({ filter: /.*/, namespace: "fixture-theme" }, () => ({
          loader: "js",
          contents:
            'export function useTheme(){return {resolvedTheme:document.documentElement.classList.contains("dark")?"dark":"light",theme:document.documentElement.classList.contains("dark")?"dark":"light",setTheme(){}}}',
        }));
        build.onResolve({ filter: /^\.\/session-chat-context$/ }, () => ({
          path: "session",
          namespace: "fixture-session",
        }));
        build.onLoad({ filter: /.*/, namespace: "fixture-session" }, () => ({
          loader: "js",
          contents:
            'export function useSessionChatMetadataContext(){return {session:{id:"fixture-session"}}}',
        }));
        build.onResolve({ filter: /^next\/image$/ }, ({ path }) => ({
          path,
          namespace: "fixture-image",
        }));
        build.onLoad({ filter: /.*/, namespace: "fixture-image" }, () => ({
          loader: "js",
          contents: "export default function Image(){return null}",
        }));
        build.onResolve(
          { filter: /^@\/lib\/(?:auth\/actions|github\/actions\/connection)$/ },
          ({ path }) => ({ path, namespace: "fixture-action" }),
        );
        build.onLoad({ filter: /.*/, namespace: "fixture-action" }, () => ({
          loader: "js",
          contents:
            'export async function signOut(){throw new Error("Fixture blocks sign out")} export async function unlinkGitHub(){throw new Error("Fixture blocks unlink")}',
        }));
      },
    },
  ],
});
if (!result.success) throw new Error("Settings fixture bundle failed");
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
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="global.css"><link rel="stylesheet" href="file-preview-fixture.css"><style>:root{--font-inter-sans:Arial,sans-serif;--font-jetbrains-mono:monospace}</style></head><body><div id="root"></div><script>window.process={env:{NODE_ENV:"production"},browser:true}</script><script type="module" src="file-preview-fixture.js"></script></body></html>',
);
