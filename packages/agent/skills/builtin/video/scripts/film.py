"""Entry video production runner. Python 3.10+, Node 22+, FFmpeg 5+."""

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess as sp
import sys
import tempfile
from fractions import Fraction
from pathlib import Path

HOME = Path(__file__).resolve().parents[1]
LIMIT = 3_100_000
FPS = 30
RATIOS = {"9:16": (1080, 1920), "16:9": (1920, 1080), "1:1": (1080, 1080)}
FF = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def run(*cmd, capture=False):
    return sp.run(cmd, check=True, stdout=sp.PIPE if capture else None).stdout


def generated_path(ref, *, directory=False, create=False, required=False):
    """Reject links and special files before consuming or publishing job output.

    Static pre-existing symlinks/hardlinks are unsafe; callers still own a
    trusted job directory and must not concurrently replace its directories.
    """
    root = Path.cwd()
    p = Path(ref)
    p = p if p.is_absolute() else root / p
    check(".." not in p.parts and p.is_relative_to(root) and p != root,
          "Generated files must stay inside the job")
    current = root
    pieces = p.relative_to(root).parts
    for index, piece in enumerate(pieces):
        current = current / piece
        is_dir = index < len(pieces) - 1 or directory
        try:
            info = current.lstat()
        except FileNotFoundError:
            if is_dir and create:
                current.mkdir()
                info = current.lstat()
            elif index == len(pieces) - 1 and not required:
                return p
            else:
                raise ValueError("Generated parent directory is missing")
        check(
            stat.S_ISDIR(info.st_mode) if is_dir
            else stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
            "Unsafe generated path (link, non-regular file or wrong directory type)",
        )
    return p


def generated_dir(ref):
    return generated_path(ref, directory=True, create=True)


def generated_file(ref, required=False):
    return generated_path(ref, required=required)


def publish(src, dest):
    src = generated_file(src, required=True)
    dest = generated_file(dest)
    src.replace(dest)


def write_generated(p, text):
    p = generated_file(p)
    with tempfile.TemporaryDirectory(dir=p.parent) as temp:
        fresh = Path(temp) / p.name
        fresh.write_text(text, encoding="utf8")
        publish(fresh, p)


def dump(p, data):
    # Reject the predictable temporary filename used by older versions too.
    generated_file(p.with_suffix(".part.json"))
    write_generated(p, json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def sha(p):
    h = hashlib.sha256()
    with p.open("rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


# Only self-contained local container demuxers. Force the selected demuxer before
# parsing bytes: an HLS/concat playlist named .mp4 must never open its children.
# MOV's external data-reference support is explicitly disabled.
MEDIA_FORMATS = {
    ".mp4": "mov",
    ".mov": "mov",
    ".m4v": "mov",
    ".m4a": "mov",
    ".mkv": "matroska",
    ".webm": "matroska",
    ".avi": "avi",
    ".ts": "mpegts",
    ".wav": "wav",
    ".mp3": "mp3",
    ".flac": "flac",
    ".ogg": "ogg",
    ".opus": "ogg",
    ".aac": "aac",
    ".png": "png_pipe",
    ".jpg": "jpeg_pipe",
    ".jpeg": "jpeg_pipe",
}


def media_input(p):
    p = Path(p)
    fmt = MEDIA_FORMATS.get(p.suffix.lower())
    check(
        fmt and p.is_file(),
        "Use a supported self-contained local media file, not a playlist or manifest",
    )
    args = ["-protocol_whitelist", "file", "-format_whitelist", fmt, "-f", fmt]
    if fmt == "mov":
        args += ["-enable_drefs", "0", "-use_absolute_path", "0"]
    return args + ["-i", p.resolve()]


def probe(p):
    try:
        return json.loads(
            run(
                "ffprobe",
                "-v",
                "error",
                "-of",
                "json",
                "-show_streams",
                "-show_format",
                *media_input(p),
                capture=True,
            )
        )
    except sp.CalledProcessError as err:
        raise ValueError(
            "Cannot read supported local media. Verify its real file type; "
            "playlists and external references are not allowed"
        ) from err


def asset(ref):
    check(
        isinstance(ref, str) and ref.startswith("assets/"),
        "Use a relative path inside assets/",
    )
    p = Path(ref).resolve()
    root = Path("assets").resolve()
    check(
        root.is_relative_to(Path.cwd()) and p.is_relative_to(root) and p.is_file(),
        f"Missing or external input: {ref}",
    )
    return p


def plan():
    data = json.loads(Path("film.json").read_text())
    check(0 < float(data.get("bpm", 120)) <= 300, "Check tempo")
    check(data["ratio"] in RATIOS, "Use 9:16, 16:9 or 1:1")
    check(data["scenes"] and isinstance(data["scenes"], list), "Missing scenes")
    f = 0
    for i, s in enumerate(data["scenes"]):
        check(
            s["kind"] in ("hero", "photo", "screen", "proof", "end", "custom", "clip"),
            f"Scene {i + 1} has unknown kind",
        )
        count = round(s["seconds"] * FPS)
        check(
            count > 0 and abs(count - s["seconds"] * FPS) < 0.001,
            "Use whole frames at 30 fps",
        )
        if s["kind"] == "clip":
            src = asset(s["clip"])
            meta = probe(src)
            stream = next(
                (x for x in meta["streams"] if x["codec_type"] == "video"), None
            )
            check(stream is not None, "Clip has no video stream")
            source_length = float(
                stream.get("duration", meta["format"].get("duration", 0))
            )
            check(
                isinstance(s.get("in", 0), (int, float))
                and s.get("in", 0) >= 0
                and s.get("in", 0) + s["seconds"] <= source_length + 0.001,
                "Clip trim exceeds source",
            )
            check(
                s.get("fit", "contain") in ("contain", "cover"),
                "Clip fit must be contain or cover",
            )
            check(
                isinstance(s.get("useAudio", False), bool),
                "Set useAudio to true or false",
            )
            if s.get("useAudio"):
                check(
                    any(st["codec_type"] == "audio" for st in meta["streams"]),
                    "Clip has no audio track",
                )
                check(-80 <= s.get("db", 0) <= 6, "Invalid clip gain")
        check(
            s["kind"] in ("custom", "clip")
            or (
                isinstance(s.get("lines"), list)
                and s["lines"]
                and all(isinstance(t, str) and t.strip() for t in s["lines"])
            ),
            f"Missing copy in scene {i + 1}",
        )
        if s.get("image"):
            asset(s["image"])
        if s["kind"] in ("photo", "screen"):
            check(s.get("image"), "Photo/screen needs a local image")
        if s["kind"] in ("proof", "screen"):
            check(
                (isinstance(s.get("source"), str) and s["source"].strip())
                or s.get("demo") is True,
                "Evidence requires a source or demo=true",
            )
        f += count
    for ref in [data.get("logo"), *data.get("fonts", {}).values()]:
        if ref:
            asset(ref)
    if data.get("music"):
        check(
            any(stream["codec_type"] == "audio" for stream in probe(asset(data["music"]))["streams"]),
            "Music must be a self-contained local audio file",
        )
    for cue in [*data.get("fx", []), *data.get("voice", [])]:
        check(
            any(stream["codec_type"] == "audio" for stream in probe(asset(cue["path"]))["streams"]),
            "Voice and effects must be self-contained local audio files",
        )
        check(
            0 <= cue["at"] < f / FPS and -80 <= cue.get("db", -9) <= 6,
            "Invalid cue time or gain",
        )
    last = 0
    for cue in data.get("captions", []):
        check(
            last <= cue["start"] < cue["end"] <= f / FPS
            and cue["end"] - cue["start"] >= 0.04,
            "Invalid or overlapping caption interval",
        )
        check(
            isinstance(cue["text"], str)
            and cue["text"].strip()
            and len(cue["text"].splitlines()) <= 2
            and "\r" not in cue["text"],
            "Use one or two caption lines",
        )
        last = cue["end"]
    check(-80 <= data.get("musicDb", 0) <= 6, "Invalid music gain")
    return data, f


def init():
    check(not any(Path.cwd().iterdir()), "Choose a fresh empty project directory")
    Path("assets").mkdir()
    for p in (HOME / "templates").iterdir():
        if p.is_file():
            shutil.copyfile(p, p.name.removesuffix(".txt"))
    print("Edit film.json, draw.cjs and scene.cjs inside", Path.cwd())


def preflight():
    """Check the actual media runtime before spending time on job dependencies."""
    check(sys.version_info >= (3, 10), "Python 3.10+ required")
    missing = []
    for name in ["node", "pnpm", "ffmpeg", "ffprobe"]:
        location = shutil.which(name)
        print(name, location or "missing", flush=True)
        if not location:
            missing.append(name)
    check(not missing, "Missing video tools: " + ", ".join(missing))
    version = run("node", "--version", capture=True).decode().strip()
    check(int(version.lstrip("v").split(".")[0]) >= 22, f"Node 22+ required; found {version}")
    enc = run("ffmpeg", "-v", "error", "-encoders", capture=True)
    check(
        all(x in enc for x in [b"libx264 ", b" aac "]),
        "FFmpeg must have libx264 and AAC",
    )
    run("ffprobe", "-version", capture=True)


def doctor():
    preflight()
    run(
        "node",
        "-e",
        "require('@napi-rs/canvas').createCanvas(8,8)",
    )
    d, frames = plan()
    print(
        f"{len(d['scenes'])} scenes, {frames} frames, {frames / FPS:.2f}s, {d['ratio']}"
    )
    print("Free MiB:", shutil.disk_usage(".").free // 1048576)


def contact(p, duration, dest):
    dest = generated_dir(dest)
    previous = [
        generated_file(stale, required=True) for stale in dest.glob("sheet-*.jpg")
        if stale.stem.removesuffix("-read").removeprefix("sheet-").isdigit()
    ]
    with tempfile.TemporaryDirectory(dir=dest) as temp:
        fresh = Path(temp)
        make_contact(p, duration, fresh)
        names = {file.name for file in fresh.iterdir()}
        for file in fresh.iterdir():
            publish(file, dest / file.name)
        for stale in previous:
            if stale.name not in names:
                generated_file(stale, required=True).unlink()


def make_contact(p, duration, dest):
    fps = min(2, 36 / duration)
    run(
        *FF,
        *media_input(p),
        "-vf",
        f"fps={fps},scale=224:298:force_original_aspect_ratio=decrease,pad=224:298:(ow-iw)/2:(oh-ih)/2,tile=4x3:padding=3:margin=3",
        "-fps_mode",
        "passthrough",
        "-q:v",
        "3",
        dest / "sheet-%03d.jpg",
    )
    for sheet in sorted(dest.glob("sheet-???.jpg")):
        thumb = sheet.with_name(sheet.stem + "-read.jpg")
        for width in (720, 540, 390, 272, 192):
            run(
                *FF,
                *media_input(sheet),
                "-vf",
                f"scale={width}:-2",
                "-q:v",
                "9",
                "-frames:v",
                "1",
                thumb,
            )
            if thumb.stat().st_size <= 30000:
                break
        check(thumb.stat().st_size <= 30000, "Read thumbnail too large")


def cut_matches(path, frames, w, h):
    streams = probe(generated_file(path, required=True))["streams"]
    if len(streams) != 1:
        return False
    v = streams[0]
    return (
        v["codec_type"] == "video"
        and v["codec_name"] == "h264"
        and v["pix_fmt"] == "yuv420p"
        and int(v["nb_frames"]) == frames
        and (v["width"], v["height"]) == (w, h)
        and Fraction(v["avg_frame_rate"]) == FPS
        and abs(float(v["duration"]) - frames / FPS) < 0.04
    )


def part(path, start, end, w, h, threads, draft=False):
    path = generated_file(path)
    generated_file(path.with_suffix(".tmp.mp4"))
    if path.is_file():
        try:
            if cut_matches(path, end - start, w, h):
                print("reusing", path, flush=True)
                return
        except (ValueError, KeyError, IndexError, sp.CalledProcessError):
            print("Regenerating invalid segment", path, flush=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        tmp = Path(temp) / "segment.mp4"
        encode_part(tmp, start, end, w, h, threads, draft)
        publish(tmp, path)


def encode_part(tmp, start, end, w, h, threads, draft=False):
    cmd = [
        *FF,
        "-protocol_whitelist",
        "pipe",
        "-format_whitelist",
        "rawvideo",
        "-f",
        "rawvideo",
        "-pixel_format",
        "rgba",
        "-video_size",
        f"{w}x{h}",
        "-framerate",
        str(FPS),
        "-i",
        "pipe:0",
        "-vf",
        "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
        "-c:v",
        "libx264",
        "-threads",
        str(threads),
        "-preset",
        "ultrafast" if draft else "veryfast",
        "-crf",
        "23" if draft else "17",
        *(
            ["-maxrate", "550k", "-bufsize", "550k"] if draft else []
        ),
        "-colorspace",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_primaries",
        "bt709",
        "-g",
        "60",
        "-an",
        tmp,
    ]
    with sp.Popen(
        ["node", "draw.cjs", "draft" if draft else "render", str(start), str(end)], stdout=sp.PIPE
    ) as source:
        try:
            sp.run(cmd, stdin=source.stdout, check=True)
        finally:
            source.stdout.close()
        check(source.wait() == 0, "Drawing process failed")
    check(int(probe(tmp)["streams"][0]["nb_frames"]) == end - start, "Short render")


def stamp(time):
    h, rest = divmod(round(time * 1000), 3600000)
    m, rest = divmod(rest, 60000)
    sec, ms = divmod(rest, 1000)
    return f"{h:02}:{m:02}:{sec:02},{ms:03}"


def subtitles(d, out):
    target = generated_file(out / "captions.srt")
    cues = d.get("captions", [])
    if not cues:
        target.unlink(missing_ok=True)
        return
    blocks = [
        f"{i}\n{stamp(c['start'])} --> {stamp(c['end'])}\n{c['text']}\n"
        for i, c in enumerate(cues, 1)
    ]
    write_generated(target, "\n".join(blocks))


def mix(d, length, out, silent):
    fx = list(d.get("fx", []))
    voice = list(d.get("voice", []))
    cursor = 0
    for s in d["scenes"]:
        if s["kind"] == "clip" and s.get("useAudio"):
            voice.append(
                {
                    "path": s["clip"],
                    "in": s.get("in", 0),
                    "at": cursor / FPS,
                    "duration": s["seconds"],
                    "db": s.get("db", 0),
                }
            )
        cursor += round(s["seconds"] * FPS)
    music = d.get("music")
    if not (music or fx or voice):
        check(
            silent,
            "No soundtrack. Supply music, source audio, voice or FX, or explicitly choose --silent",
        )
        return None
    check(not silent, "--silent requires all audio sources removed")
    cmd = list(FF)
    filters = []
    stems = []
    speech = []
    idx = 0
    spec = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo"
    if music:
        score = asset(music)
        check(
            float(probe(score)["format"]["duration"]) + 0.05 >= length,
            "Track ends early. Arrange a complete score first",
        )
        cmd += media_input(score)
        db = float(d.get("musicDb", 0))
        filters.append(
            f"[0:a:0]{spec},atrim=duration={length},asetpts=PTS-STARTPTS,apad=whole_dur={length},volume={db}dB,afade=t=out:st={max(0, length - 0.22)}:d=0.22[music]"
        )
        idx += 1
    for group, items in ((speech, voice), (stems, fx)):
        for x in items:
            src = asset(x["path"])
            offset = float(x.get("in", 0))
            start = float(x["at"])
            delay = round(start * 48000)
            available = float(probe(src)["format"]["duration"]) - offset
            duration = float(x.get("duration", min(available, length - start)))
            check(
                offset >= 0
                and duration > 0
                and duration <= available + 0.05
                and start + duration <= length + 0.001,
                "Invalid voice or FX trim",
            )
            check(
                "duration" in x
                or group is not speech
                or available <= length - start + 0.05,
                "Voice runs past the end. Set a duration for an intentional trim",
            )
            db = float(x.get("db", 0 if group is speech else -9))
            cmd += ["-ss", str(offset), "-t", str(duration), *media_input(src)]
            filters.append(
                f"[{idx}:a:0]{spec},atrim=duration={duration},asetpts=PTS-STARTPTS,volume={db}dB,adelay={delay}S:all=1,apad=whole_dur={length},atrim=duration={length}[s{idx}]"
            )
            group.append(f"[s{idx}]")
            idx += 1
    if speech:
        filters.append(
            "".join(speech) + f"amix=inputs={len(speech)}:normalize=0[dialogue]"
        )
        if music and d.get("duck", True):
            filters.extend(
                [
                    "[dialogue]asplit=2[voice][control]",
                    "[music][control]sidechaincompress=threshold=0.032:ratio=6:attack=12:release=320[bed]",
                ]
            )
            stems.extend(["[voice]", "[bed]"])
        else:
            stems.append("[dialogue]")
            if music:
                stems.append("[music]")
    elif music:
        stems.append("[music]")
    filters.append(
        "".join(stems)
        + f"amix=inputs={len(stems)}:normalize=0:duration=longest,alimiter=limit=0.78:level=false:latency=1[mix]"
    )
    run(
        *cmd,
        "-filter_complex",
        ";".join(filters),
        "-map",
        "[mix]",
        "-ac",
        "2",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        "-t",
        str(length),
        out,
    )
    return out


def render(silent, draft=False):
    doctor()
    d, n = plan()
    length = n / FPS
    w, h = RATIOS[d["ratio"]]
    threads = min(6, max(1, os.cpu_count() or 2))
    key = hashlib.sha256(Path(__file__).read_bytes())
    total_frames = n
    if draft:
        # A separate, fixed 360p profile. Preserve design coordinates in the
        # Canvas template, but never rasterize frames at master resolution.
        # Older/custom templates may ignore an extra argument; verify the
        # explicit capability before starting any expensive work.
        try:
            supports = run("node", "draw.cjs", "draft-capability", capture=True)
        except sp.CalledProcessError as err:
            raise ValueError("Draft needs the current drawing template; keep your job and review its draw.cjs before upgrading") from err
        check(supports == b"entry-video-draft-v1\n",
              "Draft needs the current drawing template; keep your job and review its draw.cjs before upgrading")
        w, h = w // 3, h // 3
        n = min(n, FPS * 30)
        key.update(b"draft-360p30-v1")
        threads = min(threads, len(os.sched_getaffinity(0))) if hasattr(os, "sched_getaffinity") else threads
        threads = max(1, min(2, threads))
    for lock in [Path("pnpm-lock.yaml"), Path("package.json")]:
        if lock.exists():
            key.update(sha(lock).encode())
    for p in sorted(
        [Path("film.json"), *Path(".").glob("*.cjs"), *Path("assets").rglob("*")]
    ):
        if p.is_file():
            if str(p).startswith("assets/"):
                asset(str(p))
            key.update((str(p) + ":" + sha(p)).encode())
    cache = generated_dir(Path(".draft-cuts" if draft else ".cuts") / key.hexdigest()[:20])
    # Reject historical predictable temporary paths as well as final paths.
    for name in ("mix.wav", "list.txt", "master.mp4"):
        generated_file(cache / name)
    out = generated_dir("draft" if draft else "output")
    check_delivery_paths(out)
    generated_file(out / ("preview.mp4" if draft else "master.mp4"))
    if not draft:
        generated_file(out / "captions.srt")
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        mixed = mix(d, length, Path(temp) / "mix.wav", silent)
        audio = None
        if mixed:
            # Draft can be an intentionally silent opening of a sounded
            # film. Check the entire arranged mix, not just the excerpt,
            # so an all-silent requested soundtrack is still rejected.
            if draft:
                loudness(mixed)
            audio = cache / "mix.wav"
            publish(mixed, audio)
    paths = []
    cuts = []
    for start in range(0, n, FPS * 8):
        end = min(n, start + FPS * 8)
        cut = cache / f"cut-{start:06}.mp4"
        print(f"Frames {start} to {end - 1} of {n}", flush=True)
        part(cut, start, end, w, h, threads, draft)
        cuts.append((cut, end - start))
        paths.append("file '" + cut.name + "'")
    lst = cache / "list.txt"
    write_generated(lst, "\n".join(paths) + "\n")
    for cut, frames in cuts:
        check(cut_matches(cut, frames, w, h), "Generated segment failed revalidation")
    check(generated_file(lst, required=True).read_text(encoding="utf8") == "\n".join(paths) + "\n", "Generated concat list changed")
    # This list is generated above from our own numbered MP4 cuts only.
    # Never accept a user concat manifest as media input.
    cmd = [
        *FF, "-protocol_whitelist", "file", "-format_whitelist", "concat,mov",
        "-f", "concat", "-safe", "1", "-i", lst,
    ]
    if audio:
        cmd += [
            *media_input(audio),
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-c:a",
            "aac",
            "-b:a",
            "64k" if draft else "224k",
            "-ar",
            "48000",
        ]
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        master = Path(temp) / "master.mp4"
        # Draft clips are explicitly limited to the first 30 seconds. The
        # full mix uses original timeline validation; output is trimmed only
        # at the final mux so no cue timing is silently reinterpreted.
        run(*cmd, "-c:v", "copy", "-movflags", "+faststart", "-t", str(n / FPS), master)
        verified = validate(master, n, (w, h), bool(audio))
        if draft:
            check(master.stat().st_size < LIMIT, "Draft exceeds preview budget")
            publish(master, out / "preview.mp4")
            report = {
                "profile": "draft-360p30",
                "preview_file": "preview.mp4",
                "excerpt": n < total_frames,
                "source_seconds": total_frames / FPS,
                "preview": verified,
                "master": False,
            }
            dump(out / "report.json", report)
            print(json.dumps(report, indent=2), flush=True)
            return
        publish(master, out / "master.mp4")
    subtitles(d, out)
    deliver((out / "master.mp4").resolve(), out)


def validate(src, n, dims, sound):
    meta = probe(src)
    v = next(s for s in meta["streams"] if s["codec_type"] == "video")
    a = next((s for s in meta["streams"] if s["codec_type"] == "audio"), None)
    check(v["codec_name"] == "h264" and v["pix_fmt"] == "yuv420p", "Use H.264 yuv420p")
    check(
        (v["width"], v["height"]) == dims and int(v["nb_frames"]) == n,
        "Unexpected dimensions or frame count",
    )
    check(
        Fraction(v["avg_frame_rate"]) == FPS
        and abs(float(v["duration"]) - n / FPS) < 0.04,
        "Expected 30 fps with matching frame count",
    )
    check(bool(a) == sound, "Unexpected audio stream layout")
    if sound:
        check(
            a["codec_name"] == "aac"
            and abs(float(a["duration"]) - float(v["duration"])) < 0.11,
            "Check audio codec and duration",
        )
    with src.open("rb") as f:
        b = f.read(1048576)
        check(
            b"moov" in b and (b"mdat" not in b or b.index(b"moov") < b.index(b"mdat")),
            "MP4 needs faststart",
        )
    run(*FF, "-xerror", *media_input(src), "-map", "0:v:0", "-map", "0:a:0?", "-f", "null", "-")
    return {
        "bytes": src.stat().st_size,
        "sha256": sha(src),
        "frames": n,
        "dimensions": dims,
        "seconds": float(v["duration"]),
        "audio": a["codec_name"] if a else None,
    }


def loudness(src):
    proc = sp.run(
        [
            "ffmpeg",
            "-nostdin",
            "-hide_banner",
            "-nostats",
            *media_input(src),
            "-vn",
            "-af",
            "ebur128=peak=true",
            "-f",
            "null",
            "-",
        ],
        check=True,
        stderr=sp.PIPE,
        text=True,
    )
    report = proc.stderr.split("Summary:")[-1].split("[out#")[0].strip()
    check(
        "Peak:" in report and "-inf" not in report,
        "Audio is silent or could not be measured",
    )
    return report


def peak(report):
    return float(report.split("Peak:")[-1].split()[0])


def check_delivery_paths(out):
    for name in ("preview.mp4", "excerpt-30s.mp4", "report.json", "report.part.json"):
        generated_file(out / name)
    checks = generated_path(out / "checks", directory=True)
    if checks.exists():
        for file in checks.glob("sheet-*.jpg"):
            if file.stem.removesuffix("-read").removeprefix("sheet-").isdigit():
                generated_file(file, required=True)


def deliver(src, out):
    out = generated_path(out, directory=True)
    if out.exists():
        check_delivery_paths(out)
    check(src.is_file() and src.suffix.lower() == ".mp4", "Need a local MP4")
    check(
        src.resolve() != (out / "preview.mp4").resolve(),
        "Never overwrite the source with its preview",
    )
    meta = probe(src)
    v = next(s for s in meta["streams"] if s["codec_type"] == "video")
    sound = any(s["codec_type"] == "audio" for s in meta["streams"])
    duration = float(v["duration"])
    check(duration > 0, "Invalid duration")
    n = int(v["nb_frames"])
    result = {"master": validate(src, n, (v["width"], v["height"]), sound)}
    audio_opts = ["-an"]
    if sound:
        result["loudness"] = loudness(src)
        # Leave room for overshoot during the 64 kbps AAC transcode.
        db = round(min(0.0, -3.4 - peak(result["loudness"])), 2)
        result["preview_gain_db"] = db
        audio_opts = [
            "-af",
            f"volume={db}dB",
            "-c:a",
            "aac",
            "-ar",
            "44100",
            "-b:a",
            "64k",
        ]
    out = generated_dir(out)
    check_delivery_paths(out)
    excerpt = duration > 165 if sound else duration > 330
    sample_seconds = 30 if excerpt else duration
    sample_frames = FPS * 30 if excerpt else n
    sample_name = "excerpt-30s.mp4" if excerpt else "preview.mp4"
    check(
        src.resolve() != (out / sample_name).resolve(),
        "Keep source and preview separate",
    )
    result["preview_file"] = sample_name
    result["excerpt"] = excerpt
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        tmp = Path(tmp)
        preview = tmp / sample_name
        budget = int(LIMIT * 8 * 0.90 / sample_seconds / 1000) - (64 if sound else 0)
        check(
            budget >= 64,
            "Cut a shorter teaser for the preview budget. Keep the full master",
        )
        side = 360 if budget < 400 else 540
        for scale in (1, 0.8):
            kb = min(1200, int(budget * scale))
            for stage in (1, 2):
                cmd = [
                    *FF,
                    *media_input(src),
                    "-t",
                    str(sample_seconds),
                    "-vf",
                    f"scale='if(gt(iw,ih),-2,min(iw,{side}))':'if(gt(iw,ih),min(ih,{side}),-2)':flags=lanczos,format=yuv420p",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-threads",
                    "4",
                    "-b:v",
                    f"{kb}k",
                    "-pass",
                    str(stage),
                    "-passlogfile",
                    tmp / "pass",
                ]
                if stage == 1:
                    run(*cmd, "-an", "-f", "null", "-")
                else:
                    run(
                        *cmd,
                        *audio_opts,
                        "-movflags",
                        "+faststart",
                        preview,
                    )
            if preview.stat().st_size < LIMIT:
                break
        check(
            preview.stat().st_size < LIMIT,
            "Preview over budget. Reduce length or bitrate",
        )
        small = probe(preview)["streams"][0]
        result["preview"] = validate(
            preview, sample_frames, (small["width"], small["height"]), sound
        )
        check(
            abs(result["preview"]["seconds"] - sample_seconds) < 0.1,
            "Preview shortened",
        )
        if sound:
            result["preview_loudness"] = loudness(preview)
            check(
                peak(result["preview_loudness"]) < 0,
                "Preview peak too high. Lower the audio and encode again",
            )
        publish(preview, out / sample_name)
        other = out / ("preview.mp4" if excerpt else "excerpt-30s.mp4")
        if other.resolve() != src.resolve():
            generated_file(other).unlink(missing_ok=True)
    contact(src, duration, out / "checks")
    for f in (out / "checks").glob("*-read.jpg"):
        print(f)
    dump(out / "report.json", result)
    print(json.dumps(result, indent=2))


def select_job(ref, create=False):
    # The caller chooses the job, but do not let a symlink silently redirect
    # initialization or subsequent generated writes to a different directory.
    p = Path(ref).absolute()
    check(".." not in p.parts, "Choose a direct job path, not parent traversal")
    current = Path(p.anchor)
    for piece in p.parts[1:]:
        current = current / piece
        try:
            info = current.lstat()
        except FileNotFoundError:
            check(create, "Job directory does not exist")
            current.mkdir()
            info = current.lstat()
        check(stat.S_ISDIR(info.st_mode), "Unsafe job directory (symlink or non-directory)")
    return p


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=["init", "preflight", "doctor", "proof", "draft", "render", "deliver"])
    cli.add_argument("path", type=Path)
    cli.add_argument("--silent", action="store_true")
    cli.add_argument("--out", type=Path)
    a = cli.parse_args()
    check(not a.silent or a.action in ("render", "draft"), "Use --silent only with render or draft")
    if a.action == "deliver":
        check(a.out is not None, "Use --out with a fresh directory")
        out = generated_path(a.out, directory=True)
        check(not out.exists(), "Use --out with a fresh directory")
        deliver(a.path.resolve(), out)
        return
    os.chdir(select_job(a.path, create=a.action == "init"))
    if a.action == "init":
        init()
    elif a.action == "preflight":
        preflight()
    elif a.action == "doctor":
        doctor()
    elif a.action == "proof":
        doctor()
        run("node", "draw.cjs", "proof")
    else:
        render(a.silent, draft=a.action == "draft")


if __name__ == "__main__":
    try:
        main()
    except (
        ValueError,
        TypeError,
        ZeroDivisionError,
        OSError,
        KeyError,
        StopIteration,
        sp.CalledProcessError,
    ) as e:
        sys.exit(f"Film production stopped: {e}")
