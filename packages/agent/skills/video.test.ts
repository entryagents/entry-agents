import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Sandbox } from "@entry-agents/sandbox";
import { skillTool } from "../tools/skill";
import {
  BUILTIN_SKILLS,
  ensureBuiltinVideoBundle,
  getBuiltinSkillsMetadata,
  seedBuiltinSkills,
} from "./builtin/seed";
import { discoverSkills } from "./discovery";

const command = "video";
const root = "/home/example/.agents/skills";
const directory = join(root, command);

describe("video", () => {
  test("ships runnable sources, descriptions and template files without media", () => {
    const bundle = BUILTIN_SKILLS.filter((x) => x.name === command);
    expect(bundle).toHaveLength(1);
    const files = bundle[0]!.files;
    for (const path of [
      "SKILL.md",
      "scripts/film.py",
      "templates/draw.cjs.txt",
      "templates/scene.cjs.txt",
      "references/recipes.md",
      "templates/package.json.txt",
      "templates/film.json.txt",
      "references/tools.md",
      "references/direction.md",
      "references/render.md",
      "references/score-and-art.md",
      "references/from-the-bus.md",
    ]) {
      expect(files[path]).toBe(
        readFileSync(join(import.meta.dir, "builtin", command, path), "utf-8"),
      );
    }
    expect(Object.keys(files)).toHaveLength(12);
    expect(Object.keys(files).every((p) => /\.(md|txt|py)$/.test(p))).toBe(
      true,
    );
    expect(
      JSON.parse(files["templates/film.json.txt"]!).scenes.length,
    ).toBeGreaterThan(1);
    expect(
      getBuiltinSkillsMetadata().find((s) => s.name === command)?.options
        .userInvocable,
    ).toBe(true);
  });
  test("lazy invocation materializes a fresh bundle at the actual home", async () => {
    const map = new Map<string, string>();
    const sandbox = {
      workingDirectory: "/workspace",
      stat: () => ({ isDirectory: () => true }),
      exec: () => ({ success: true, stdout: "/home/example" }),
      mkdir: async () => {},
      access: (p: string) => {
        if (!map.has(p)) throw new Error(`Path does not exist: ${p}`);
      },
      readFile: (p: string) => {
        if (!map.has(p)) throw new Error(`Path does not exist: ${p}`);
        return map.get(p);
      },
      writeFile: (p: string, content: string) => map.set(p, content),
    } as unknown as Sandbox;
    const result = await skillTool.execute!(
      { skill: command },
      { toolCallId: "lazy", messages: [], experimental_context: { sandbox } },
    );
    expect(result).toMatchObject({ success: true, skillPath: directory });
    expect(map.has(join(directory, "scripts/film.py"))).toBe(true);
  });

  test("interrupted seeding can be repaired without replacing customized files", async () => {
    const map = new Map<string, string>();
    let fail = true;
    const sandbox = {
      mkdir: async () => {},
      access: (p: string) => {
        if (!map.has(p)) throw new Error(`Path does not exist: ${p}`);
      },
      readFile: (p: string) => map.get(p),
      writeFile: async (p: string, content: string) => {
        if (fail && p === join(directory, "scripts/film.py"))
          throw new Error("interrupted");
        map.set(p, content);
      },
    } as unknown as Sandbox;
    await expect(seedBuiltinSkills(sandbox, root)).rejects.toThrow();
    expect(map.has(join(directory, "SKILL.md"))).toBe(false);
    fail = false;
    const customized = join(directory, "references/recipes.md");
    map.set(customized, "customized");
    await seedBuiltinSkills(sandbox, root);
    expect(map.has(join(directory, "scripts/film.py"))).toBe(true);
    expect(map.get(customized)).toBe("customized");
  });
  test("ambiguous access failure is not treated as permission to overwrite", async () => {
    let writes = 0;
    const sandbox = {
      access: async () => {
        throw new Error("transport interrupted");
      },
      writeFile: async () => {
        writes++;
      },
    } as unknown as Sandbox;
    await expect(ensureBuiltinVideoBundle(sandbox, directory)).rejects.toThrow(
      "transport interrupted",
    );
    expect(writes).toBe(0);
  });

  test("never reports an installed video path while workspace is unavailable", async () => {
    const result = await skillTool.execute!(
      { skill: command },
      { toolCallId: "pending", messages: [], experimental_context: {} },
    );
    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("skillPath");
  });

  test("repairs an old incomplete manifest but does not touch a custom manifest", async () => {
    const manifestPath = join(directory, "SKILL.md");
    const manifest = BUILTIN_SKILLS.find((s) => s.name === command)!.files[
      "SKILL.md"
    ]!;
    const map = new Map([[manifestPath, manifest]]);
    const sandbox = {
      mkdir: async () => {},
      access: (p: string) => {
        if (!map.has(p)) throw new Error(`Path does not exist: ${p}`);
      },
      readFile: (p: string) => map.get(p),
      writeFile: (p: string, content: string) => map.set(p, content),
    } as unknown as Sandbox;
    await seedBuiltinSkills(sandbox, root);
    expect(map.has(join(directory, "scripts/film.py"))).toBe(true);
    map.clear();
    map.set(manifestPath, "custom user-owned manifest");
    await seedBuiltinSkills(sandbox, root);
    expect(map.get(manifestPath)).toBe("custom user-owned manifest");
    expect(map.has(join(directory, "scripts/film.py"))).toBe(false);
  });
  test("seeds, discovers and invokes the command using the actual sandbox path", async () => {
    const map = new Map<string, string>();
    const sandbox = {
      stat: () => ({ isDirectory: () => true }),
      readdir: () => [{ name: command, isDirectory: () => true }],
      mkdir: async () => {},
      access: (p: string) => {
        if (!map.has(p)) throw new Error(`Path does not exist: ${p}`);
      },
      readFile: (p: string) => map.get(p),
      writeFile: (p: string, content: string) => map.set(p, content),
    } as unknown as Sandbox;
    await seedBuiltinSkills(sandbox, root);
    expect(map.has(join(directory, "scripts/film.py"))).toBe(true);
    const skills = await discoverSkills(sandbox, [root]);
    expect(skills.map((s) => s.name)).toEqual([command]);
    const result = await skillTool.execute!(
      { skill: "/VIDEO", args: "Make a landscape science animation" },
      {
        toolCallId: "film-test",
        messages: [],
        experimental_context: { sandbox, skills },
      },
    );
    expect(result).toMatchObject({ success: true, skillPath: directory });
    if ("content" in result) {
      expect(result.content).toContain("Make a landscape science animation");
      expect(result.content).toContain("Skill directory: " + directory);
      expect(result.content).not.toContain("$ARGUMENTS");
    } else throw new Error("Missing skill body");
  });
});

// No provider, media service, network install or copyrighted material. Exercise
// the real Python/FFmpeg delivery path when the CI host already has the tools.
const python = spawnSync(
  "python3",
  ["-c", "import sys; print(sys.executable)"],
  { encoding: "utf8" },
);
const pythonPath = python.status === 0 ? python.stdout.trim() : "";
const runner = join(import.meta.dir, "builtin", "video", "scripts", "film.py");
test.skipIf(!pythonPath)(
  "preflight reports all missing tools before package installation",
  () => {
    const fixture = mkdtempSync(join(tmpdir(), "entry-video-preflight-"));
    try {
      const result = spawnSync(pythonPath, [runner, "preflight", fixture], {
        env: { ...process.env, PATH: fixture },
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "Missing video tools: node, pnpm, ffmpeg, ffprobe",
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
);
const encoders = spawnSync("ffmpeg", ["-v", "error", "-encoders"], {
  encoding: "utf8",
});
const mediaTools =
  Boolean(pythonPath) &&
  encoders.status === 0 &&
  encoders.stdout.includes("libx264 ") &&
  spawnSync("ffprobe", ["-version"]).status === 0;
test.skipIf(!pythonPath)(
  "generated files reject symlink directories, cuts, manifests, previews and hardlinks without touching outside sentinel",
  () => {
    const fixture = mkdtempSync(join(tmpdir(), "entry-generated-boundary-"));
    try {
      const result = spawnSync(
        pythonPath,
        [
          "-c",
          `
import hashlib, json, os, runpy, sys
from pathlib import Path
script = Path(sys.argv[1])
code = runpy.run_path(str(script))
root = Path(sys.argv[2])
outside = root/"outside"
outside.mkdir()
sentinel = outside/"sentinel"
sentinel.write_text("preserve me")
job = root/"job"
job.mkdir()
os.chdir(job)
Path("assets").mkdir()
Path("film.json").write_text(json.dumps({"ratio":"16:9","scenes":[{"kind":"hero","seconds":1,"lines":["test"]}]}))
code["render"].__globals__["doctor"] = lambda: None
def refuse(fn):
    try: fn()
    except ValueError as e: assert "Unsafe generated path" in str(e), str(e)
    else: raise AssertionError("unsafe generated path accepted")
    assert sentinel.read_text() == "preserve me"
    assert sorted(p.name for p in outside.iterdir()) == ["sentinel"]
for name in [".cuts","output"]:
    p=Path(name)
    p.symlink_to(outside,target_is_directory=True)
    refuse(lambda: code["render"](True))
    p.unlink()
Path(".cuts").mkdir(exist_ok=True)
key=hashlib.sha256(script.read_bytes())
p=Path("film.json")
key.update((str(p)+":"+code["sha"](p)).encode())
cache=Path(".cuts")/key.hexdigest()[:20]
if cache.exists(): cache.rmdir()
cache.symlink_to(outside,target_is_directory=True)
refuse(lambda:code["render"](True))
cache.unlink()
cache.mkdir()
for name in ["mix.wav","list.txt","master.mp4","cut-000000.mp4","cut-000000.tmp.mp4"]:
    p=cache/name
    p.symlink_to(sentinel)
    refuse(lambda:code["render"](True))
    p.unlink()
Path("output").mkdir(exist_ok=True)
out=Path("output")
for name in ["master.mp4","captions.srt","preview.mp4","excerpt-30s.mp4","report.json","report.part.json"]:
    p=out/name
    p.symlink_to(sentinel)
    refuse(lambda:code["render"](True))
    p.unlink()
checks=out/"checks"
checks.symlink_to(outside,target_is_directory=True)
refuse(lambda:code["render"](True))
checks.unlink()
checks.mkdir()
sheet=checks/"sheet-001.jpg"
sheet.symlink_to(sentinel)
refuse(lambda:code["render"](True))
sheet.unlink()
os.link(sentinel,out/"report.json")
refuse(lambda:code["render"](True))
(out/"report.json").unlink()
# Direct delivery uses the same generated-path gate.
direct=Path("redirect")
direct.symlink_to(outside,target_is_directory=True)
refuse(lambda:code["deliver"](sentinel,direct))
direct.unlink()
assert sentinel.read_text()=="preserve me"
assert list(outside.iterdir())==[sentinel]
`,
          runner,
          fixture,
        ],
        { encoding: "utf8" },
      );
      if (result.status !== 0) throw new Error(result.stderr);
      expect(result.status).toBe(0);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!mediaTools)(
  "rejects nested media manifests before probing or delivery but accepts local MP4 and WAV",
  () => {
    const fixture = mkdtempSync(join(tmpdir(), "entry-media-boundary-"));
    try {
      const assets = join(fixture, "job", "assets");
      mkdirSync(assets, { recursive: true });
      const outside = join(fixture, "outside.ts");
      const fixtureArgs = [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=160x90:r=30:d=2",
        "-c:v",
        "libx264",
      ];
      expect(
        spawnSync("ffmpeg", [...fixtureArgs, "-f", "mpegts", outside]).status,
      ).toBe(0);
      expect(
        spawnSync("ffmpeg", [
          ...fixtureArgs,
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          join(assets, "local.mp4"),
        ]).status,
      ).toBe(0);
      expect(
        spawnSync("ffmpeg", [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "anullsrc=r=48000:cl=stereo",
          "-t",
          "2",
          join(assets, "local.wav"),
        ]).status,
      ).toBe(0);
      const hls = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${outside}\n#EXT-X-ENDLIST\n`;
      writeFileSync(join(assets, "outside.m3u8"), hls);
      writeFileSync(join(assets, "renamed.mp4"), hls);
      writeFileSync(join(assets, "renamed.wav"), hls);
      writeFileSync(
        join(assets, "concat.mp4"),
        `ffconcat version 1.0\nfile '${outside}'\n`,
      );
      // Old unconstrained FFprobe follows the playlist into the outside
      // *synthetic* local file; no network or user data is involved.
      const oldProbe = spawnSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_streams",
          "-of",
          "json",
          join(assets, "outside.m3u8"),
        ],
        { encoding: "utf8" },
      );
      expect(oldProbe.status).toBe(0);
      expect(JSON.parse(oldProbe.stdout).streams[0].codec_name).toBe("h264");

      const verify = spawnSync(
        pythonPath,
        [
          "-c",
          `
import json, os, runpy, sys
from pathlib import Path
code = runpy.run_path(sys.argv[1])
os.chdir(sys.argv[2])
def validate_plan(ref, kind):
    data = {"ratio":"16:9","scenes":[{"kind":"clip","clip":"assets/local.mp4","seconds":1}]}
    if kind == "clip": data["scenes"][0]["clip"] = ref
    else: data["voice"] = [{"path":ref,"at":0}]
    Path("film.json").write_text(json.dumps(data))
    return code["plan"]()
for ref, kind in [("assets/outside.m3u8","clip"),("assets/renamed.mp4","clip"),("assets/concat.mp4","clip"),("assets/renamed.wav","voice")]:
    try: validate_plan(ref, kind)
    except ValueError: pass
    else: raise AssertionError("unsafe input accepted: "+ref)
assert validate_plan("assets/local.mp4", "clip")[1] == 30
assert validate_plan("assets/local.wav", "voice")[1] == 30
assert code["probe"](Path("assets/local.wav"))["streams"][0]["codec_type"] == "audio"
try: code["deliver"](Path("assets/renamed.mp4").resolve(),Path("delivery"))
except ValueError: pass
else: raise AssertionError("unsafe delivery accepted")
assert not Path("delivery").exists()
`,
          runner,
          join(fixture, "job"),
        ],
        { encoding: "utf8" },
      );
      if (verify.status !== 0) throw new Error(verify.stderr);
      expect(verify.status).toBe(0);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!mediaTools)(
  "delivers a real silent MP4 with a verified playable preview",
  () => {
    const fixture = mkdtempSync(join(tmpdir(), "entry-video-test-"));
    try {
      const source = join(fixture, "source.mp4");
      const output = join(fixture, "delivery");
      const encode = spawnSync("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=640x360:r=30:d=2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        source,
      ]);
      expect(encode.status).toBe(0);
      const before = readFileSync(source);
      const result = spawnSync(
        "python3",
        [runner, "deliver", source, "--out", output],
        { cwd: fixture, encoding: "utf8" },
      );
      expect(result.status).toBe(0);
      expect(readFileSync(source)).toEqual(before);
      const preview = join(output, "preview.mp4");
      const probe = spawnSync(
        "ffprobe",
        ["-v", "error", "-show_streams", "-of", "json", preview],
        { encoding: "utf8" },
      );
      expect(probe.status).toBe(0);
      const video = JSON.parse(probe.stdout).streams;
      expect(video).toHaveLength(1);
      expect(video[0]).toMatchObject({
        codec_name: "h264",
        pix_fmt: "yuv420p",
        nb_frames: "60",
        width: 640,
        height: 360,
      });
      expect(readFileSync(preview).length).toBeLessThan(3_100_000);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
  30_000,
);

// Explicit opt-in: point at a separately installed, pinned job node_modules
// directory. Never fetch native dependencies during ordinary CI.
const nativeModules = process.env.ENTRY_VIDEO_TEST_CANVAS_MODULES;
test.skipIf(!nativeModules || !mediaTools)(
  "direct Canvas decoder rejects playlists and non-raster images even without Python plan",
  () => {
    if (!nativeModules) throw new Error("Missing native Canvas modules");
    const fixture = mkdtempSync(join(tmpdir(), "entry-native-input-boundary-"));
    try {
      const job = join(fixture, "job");
      expect(spawnSync(pythonPath, [runner, "init", job]).status).toBe(0);
      symlinkSync(resolve(nativeModules), join(job, "node_modules"), "dir");
      const outside = join(fixture, "outside.ts");
      expect(
        spawnSync("ffmpeg", [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=c=red:s=160x90:r=30:d=2",
          "-c:v",
          "libx264",
          "-f",
          "mpegts",
          outside,
        ]).status,
      ).toBe(0);
      const playlist = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${outside}\n#EXT-X-ENDLIST\n`;
      writeFileSync(join(job, "assets", "outside.m3u8"), playlist);
      writeFileSync(join(job, "assets", "renamed.mp4"), playlist);
      writeFileSync(
        join(job, "assets", "fake.png"),
        "<svg xmlns='http://www.w3.org/2000/svg'/>",
      );
      const initial = JSON.parse(readFileSync(join(job, "film.json"), "utf8"));
      for (const [scene, expected] of [
        [
          { kind: "clip", clip: "assets/outside.m3u8", seconds: 1 },
          "self-contained video",
        ],
        [
          { kind: "clip", clip: "assets/renamed.mp4", seconds: 1 },
          "Clip decode incomplete",
        ],
        [
          {
            kind: "photo",
            image: "assets/fake.png",
            seconds: 1,
            lines: ["No external image"],
          },
          "real local PNG",
        ],
      ] as const) {
        writeFileSync(
          join(job, "film.json"),
          JSON.stringify({ ...initial, scenes: [scene] }),
        );
        const result = spawnSync("node", ["draw.cjs", "proof"], {
          cwd: job,
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(expected);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!nativeModules || !pythonPath)(
  "direct Canvas proof rejects generated directory and file links",
  () => {
    if (!nativeModules) throw new Error("Missing native Canvas modules");
    const fixture = mkdtempSync(join(tmpdir(), "entry-proof-boundary-"));
    try {
      const job = join(fixture, "job"),
        outside = join(fixture, "outside");
      mkdirSync(outside);
      const sentinel = join(outside, "001.jpg");
      writeFileSync(sentinel, "preserve me");
      expect(spawnSync(pythonPath, [runner, "init", job]).status).toBe(0);
      symlinkSync(resolve(nativeModules), join(job, "node_modules"), "dir");
      const proof = join(job, "proof");
      symlinkSync(outside, proof, "dir");
      let result = spawnSync("node", ["draw.cjs", "proof"], {
        cwd: job,
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Unsafe generated proof directory");
      expect(readFileSync(sentinel, "utf8")).toBe("preserve me");
      unlinkSync(proof);
      mkdirSync(proof);
      symlinkSync(sentinel, join(proof, "001.jpg"));
      result = spawnSync("node", ["draw.cjs", "proof"], {
        cwd: job,
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Unsafe generated proof file");
      expect(readFileSync(sentinel, "utf8")).toBe("preserve me");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!nativeModules)(
  "renders the shipped full native Canvas template without a soundtrack",
  () => {
    if (!nativeModules || !pythonPath)
      throw new Error(
        "Native Canvas smoke requires Python and the pinned job dependencies",
      );
    const fixture = mkdtempSync(join(tmpdir(), "entry-native-video-"));
    try {
      const runFilm = (action: string, ...args: string[]) => {
        const result = spawnSync(
          pythonPath,
          [runner, action, fixture, ...args],
          { encoding: "utf8", timeout: 240_000 },
        );
        if (result.status !== 0)
          throw new Error(`film.py ${action} failed: ${result.stderr}`);
        return result.stdout;
      };
      runFilm("init");
      symlinkSync(resolve(nativeModules), join(fixture, "node_modules"), "dir");
      runFilm("proof");
      runFilm("draft", "--silent");
      const draftPath = join(fixture, "draft", "preview.mp4");
      const draftReport = JSON.parse(
        readFileSync(join(fixture, "draft", "report.json"), "utf8"),
      );
      expect(draftReport).toMatchObject({
        profile: "draft-360p30",
        master: false,
        excerpt: false,
        source_seconds: 13.5,
        preview: { frames: 405, dimensions: [640, 360], seconds: 13.5 },
      });
      expect(readFileSync(draftPath).length).toBeLessThan(3_100_000);
      const draftBytes = readFileSync(draftPath);
      runFilm("render", "--silent");
      expect(readFileSync(draftPath)).toEqual(draftBytes);
      const masterPath = join(fixture, "output", "master.mp4");
      const masterBytes = readFileSync(masterPath);
      expect(runFilm("draft", "--silent")).toContain("reusing");
      expect(readFileSync(masterPath)).toEqual(masterBytes);
      expect(readFileSync(draftPath)).toEqual(draftBytes);
      // A copied template from an older workspace may ignore the draft
      // command. Reject it before encoding and preserve both outputs.
      const drawPath = join(fixture, "draw.cjs");
      const currentDrawing = readFileSync(drawPath, "utf8");
      writeFileSync(
        drawPath,
        currentDrawing.replace("entry-video-draft-v1", "old-template"),
      );
      const staleDraft = spawnSync(
        pythonPath,
        [runner, "draft", fixture, "--silent"],
        { encoding: "utf8" },
      );
      expect(staleDraft.status).not.toBe(0);
      expect(staleDraft.stderr).toContain(
        "Draft needs the current drawing template",
      );
      expect(readFileSync(masterPath)).toEqual(masterBytes);
      expect(readFileSync(draftPath)).toEqual(draftBytes);
      writeFileSync(drawPath, currentDrawing);
      for (const [name, width, height] of [
        ["master.mp4", 1920, 1080],
        ["preview.mp4", 960, 540],
      ] as const) {
        const path = join(fixture, "output", name);
        const probe = spawnSync(
          "ffprobe",
          ["-v", "error", "-show_streams", "-of", "json", path],
          { encoding: "utf8" },
        );
        expect(probe.status).toBe(0);
        const streams = JSON.parse(probe.stdout).streams;
        expect(streams).toHaveLength(1);
        expect(streams[0]).toMatchObject({
          codec_name: "h264",
          pix_fmt: "yuv420p",
          width,
          height,
          nb_frames: "405",
          avg_frame_rate: "30/1",
        });
        expect(Number(streams[0].duration)).toBeCloseTo(13.5, 2);
        if (name === "preview.mp4")
          expect(readFileSync(path).length).toBeLessThan(3100000);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
  300_000,
);

test.skipIf(!nativeModules || !mediaTools)(
  "draft rejects silent requested audio but permits a silent opening with later sound",
  () => {
    if (!nativeModules) throw new Error("Missing native Canvas modules");
    const fixture = mkdtempSync(join(tmpdir(), "entry-draft-audio-"));
    try {
      const job = join(fixture, "job");
      expect(spawnSync(pythonPath, [runner, "init", job]).status).toBe(0);
      symlinkSync(resolve(nativeModules), join(job, "node_modules"), "dir");
      const source = (name: string, filter: string) =>
        spawnSync("ffmpeg", [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          filter,
          "-t",
          "1",
          "-ac",
          "2",
          join(job, "assets", name),
        ]);
      expect(source("silence.wav", "anullsrc=r=48000").status).toBe(0);
      expect(source("calibration.wav", "anoisesrc=r=48000:a=0.1").status).toBe(
        0,
      );
      const planPath = join(job, "film.json");
      const initial = JSON.parse(readFileSync(planPath, "utf8"));
      const plan = {
        ...initial,
        scenes: [{ kind: "hero", seconds: 31, lines: ["Synthetic"] }],
        music: null,
        voice: [],
        captions: [],
        fx: [{ path: "assets/silence.wav", at: 30, db: -9 }],
      };
      writeFileSync(planPath, JSON.stringify(plan));
      const draft = () =>
        spawnSync(pythonPath, [runner, "draft", job], {
          encoding: "utf8",
          timeout: 180_000,
        });
      const silent = draft();
      expect(silent.status).not.toBe(0);
      expect(silent.stderr).toContain(
        "Audio is silent or could not be measured",
      );
      plan.fx[0]!.path = "assets/calibration.wav";
      writeFileSync(planPath, JSON.stringify(plan));
      const laterSound = draft();
      if (laterSound.status !== 0) throw new Error(laterSound.stderr);
      const report = JSON.parse(
        readFileSync(join(job, "draft", "report.json"), "utf8"),
      );
      expect(report).toMatchObject({
        master: false,
        excerpt: true,
        source_seconds: 31,
        preview: {
          seconds: 30,
          frames: 900,
          audio: "aac",
          dimensions: [640, 360],
        },
      });
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  },
  240_000,
);
