# Render and release

## Project contract

Run the starter in an isolated directory from `references/tools.md`. It is a scaffold. The included Echo project is a worked example. Replace its copy, shots, timing and art direction in every new project. Choose a fresh job path for a new deliverable. Rerendering deliberately replaces that job's output. Keep edit history and preserve approved versions separately.

- `film.json` defines ratio (9:16, 16:9 or 1:1), brand colors as CSS colors, title, local logo, fonts, music, voice, fx, captions, BPM, optional measured `beats` in seconds and ordered scenes. Time runs at 30 fps. Never evaluate untrusted JSON as code.
- Use only local files in `assets/`. Keep secrets, trackers and remote references out of images, SVGs and logs. Register authorized TTF files as `Headline`, `Body` and `Mono`. A logo can be a transparent PNG. Music is a file path or null. Effects are separate isolated files with start seconds and gain, for example `[{"path":"assets/tap.wav","at":6.62,"db":-9}]`. No audio service is needed for a completed local score.
- `hero` animates short headline lines. `photo` uses a cropped still. `screen` fits a screenshot. `proof` uses one to four concise rows. `end` holds a logo, single headline, detail and CTA. `custom` calls the artist's drawing function in `draw.cjs`. Set `demo: true` for staged UI. Each proof or screen needs demo status or a nonempty evidence source. Evidence is a private review pointer and is not shown unless you explicitly typeset it.
- Use `custom` for original animation. In the job, `draw.cjs` sends the frame to `scene.cjs`. Write original motion with the exported drawing function. Draw using frame time. The custom wrapper receives scene, t, elapsed, index, ctx, width, height, accent, paper and dark. The separate scene module receives c, t, elapsed, index, s, W, H, film, box, ease, clamp, text and layer. Use `pulse(t)` for small accents on verified beats. Custom code runs in the sandbox. Review it before executing. Use deterministic geometry for marks, device shells, compositing and captions. Example inside the custom wrapper in draw.cjs follows.

```js
const q = ease(elapsed / 0.32)
const x = width * 0.085
box(0, 0, width, height, dark)
text(scene.lines[0], x, height * 0.37, side * 0.105, paper, width - 2*x)
box(x, height * 0.43, (width-2*x)*q, 12, accent, 6)
if (elapsed >= 0.45) {
  text(scene.lines[1], x, height * 0.55, side * 0.067, accent, width - 2*x)
}
```

For real recordings, trim to exact actions, redact sensitive material first and use the same frame rate and geometry. Prefer rendering the full sequence from source. For an approved existing master skip the template and run `deliver`. For asynchronous audio, cut graphics to the finished score. Draw distinct layouts per aspect ratio. Never stretch a portrait screen across landscape.

## Footage, narration and timed text

- `clip` reads a local video from the clip field. Use `in` as the source offset in seconds. Use fit `contain` for an uncropped image with bars or `cover` for a centered crop. Adjust the source first for a subject away from center. A label is an optional lower third. Set `useAudio` explicitly to true to include the selected clip's audio. Its default is muted. For source-only edits review this choice on every clip. See `recipes.md`.
- `voice` accepts a list of narration, dialogue or premixed stems with path, global start time at, gain db, optional source in and duration. Music is optional. Set musicDb to mix the bed, duck to false to disable automatic background attenuation under voice and live clip audio. Effects support the same cue fields. Listen for audible pumping. Check the whole recording for unintended trailing silence before rendering.
- Captions are ordered, nonoverlapping objects with start, end and text. Supply exact words and a real timing pass. Each cue allows one or two lines. Use a JSON newline escape between lines. Caption text is drawn on frame by default. Use burnCaptions false for a sidecar only. The runner emits `output/captions.srt` when cues are supplied. It does not transcribe dialogue. Proof at least one frame per cue and review the sidecar alongside the full master, not a partial preview.
- All scene lengths must be whole frames at 30 fps. Inpoints are in seconds. For variable frame rate, HDR, non-square pixels or unusual source timestamps first normalize a private mezzanine file and check sync. The supplied runner targets SDR H.264 and AAC. Use a dedicated finishing workflow when another output standard is required.
- Outputs with sound over 165 seconds or silent videos over 330 seconds receive `output/excerpt-30s.mp4` made from the opening 30 seconds. This is a size-budget decision. The full-length `output/master.mp4` remains intact. For shorter films, look for `output/preview.mp4`. Use the preview_file field in report.json. If the opening is deliberately silent or black, choose a representative preview manually and label its timestamp.

## Commands

```bash
python3 "$SK/scripts/film.py" proof "$JOB"
# Optional fast early motion review, not a replacement for the master:
python3 "$SK/scripts/film.py" draft "$JOB" > "$JOB/draft.log" 2>&1
python3 "$SK/scripts/film.py" render "$JOB" > "$JOB/render.log" 2>&1
tail -n 12 "$JOB/render.log"
```

The explicit draft draws at 360p short-side, keeping the master design coordinate space and 30 fps, and encodes only the opening 30 seconds (or full film if shorter). It saves `draft/preview.mp4` and `draft/report.json`; the report identifies whether the output is an excerpt and the full planned duration. The entire arranged audio mix is still checked before publication, so audio-heavy projects may take longer and an intentionally silent opening is allowed only if actual sound exists later. Draft cuts live in `.draft-cuts` and never overwrite `output/master.mp4` or master cuts. It is a rough motion review, not final-quality or full-length verification. Use proof frames for all scenes; custom code that reads physical canvas pixels may require checking at full resolution. An old/custom draw.cjs must explicitly support the draft capability; preserve your existing job rather than replacing its drawing code blindly. Skip draft entirely when the full render is short and already clearly specified. Final render stays unchanged.

Use `--silent` for an expressly silent cut or a clearly identified visual proof. It requires null music, no effects, no voice and no enabled clip audio. The renderer rejects missing, too-short or silent requested audio. Long jobs run detached. Wait for successful completion. Resume interrupted renders with the same command. Completed eight-second sections are reused for unchanged inputs. A change to the project drawing files, plan or assets invalidates the cache. Move .cuts aside after updating dependencies. Do not run concurrent encoders against the same job.

For an existing 30 fps H.264/AAC fast-start MP4 with matching stream durations, use a fresh output directory. The original remains the master.

```bash
python3 "$SK/scripts/film.py" deliver "$MASTER" --out "$NEW_OUTPUT"
```

If a valid source lacks faststart, remux to a new MP4 with `ffmpeg -n -i input.mp4 -map 0:v:0 -map '0:a:0?' -c copy -movflags +faststart prepared.mp4`. For an incompatible codec explicitly transcode once to H.264 yuv420p with AAC, 30 fps. Keep the original.

## Judge the result

1. View proof images at small size. Correct edge clipping, logo distortion, overlays on faces, missing glyphs, small UI copy, wrong screen states and layout jumps. Render one representative frame from each key state, not just a single cover.
2. Check that the render exited successfully. Look for actual content as well as valid streams. Verify `output/report.json` with sizes, durations, streams, frame counts, checksums, preview gain and loudness. The preview transcode leaves peak headroom for AAC. Review both encoded peaks and lower the master mix if necessary. Both files must decode fully. The read-sized sheets in `output/checks` sample the final encode. Inspect additional frames just before and after cuts. Never reuse stale sheets from another edit.
3. Listen to music through the end and check the encoded film in stereo and mono if available. Inspect the mobile mix for clipping, accidental silence, cut tails and audio drift. Time the final URL for a comfortable read. When audio playback is unavailable, report measurements only.
4. Reconcile every on-screen claim against the evidence table. Where relevant, test any shown app, link or QR with the right test data. Label simulated and accelerated sequences. Do not conflate local tests with recorded sessions.
5. Verify a real private preview path and separate full-resolution download in the target app where possible. Use the exact output names and disclose any audio, reconstruction or runtime limitations. Never include raw media payloads, internal handles, project secrets or provider state in chat.
