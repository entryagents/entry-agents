# Entry production map

The host and user permissions determine which tools can run. Inspect the live tool list. There is no general-purpose video or soundtrack generator assumed by this skill.

| Job | First choice inside Entry | Check or fallback |
| --- | --- | --- |
| Evidence | `github_read`, `git_status`, `sightline_map`, `glob`, `grep`, `read` | Use authenticated read-only GitHub or local Git commands. Verify dates, authorship, file state and URLs. |
| Product truth | `browser` or an approved screen recording, `web_fetch` for public docs | Prefer an approved demo environment. Never expose credentials, customer content or private repository details. |
| Brand | Current product SVG or PNG in source | Preserve aspect ratio, colors and optical spacing. Preserve the source vector separately; rasterize trusted SVG into PNG for this runner. |
| Original photography | `generate_image`, if enabled | Require a nonempty returned filePath and verify the file before using it. Copy to job assets. Otherwise use supplied media or original vector art. |
| Score and effects | An authorized original-audio tool actually available in the session, e.g. a configured MCP service | Check usage rights, file availability and duration. Use licensed local recordings if approved. No API keys in the script, no scraping commercial tracks. |
| Production | `bash` on a real Linux workspace, `write` and `edit` | Node 22+, pnpm, Python 3.10+, FFmpeg and ffprobe. The starter uses only Python stdlib and a job-local Canvas dependency. |
| Long jobs | `bash` with `detached: true` when supported | Keep the returned ID. Check `process_status` or the completion reminder, the log tail and the output receipt. On a synchronous-only host, run shorter scene batches. |
| Proof | `read` for image proofs, FFmpeg, ffprobe, human review | Inspect the small JPGs first. The read tool limits raw images to 30 KiB. If needed render a focused crop. |
| Handoff | Workspace Files, video preview and Download | Prefer the actual returned file reference. Do not use a synthetic Markdown player or another app's path scheme. |

The footage engine decodes video files with FFmpeg and composites frames in Canvas. For interviews or tutorials choose supplied recordings first. For approved narration, use the real recording, an authorized TTS voice or an available recording tool. For an accurate transcript, use a connected speech-to-text tool or a supplied transcript and verify it against the recording. For complex 3D, motion capture or camera action use an available specialized renderer or video service, then import the reviewed result as a clip. These services are optional, separate capabilities. Check codecs, disk and estimated runtime before committing to a long job.

## Local media inputs

Use a real job directory, not a symlink. Generated files stay in the job: `.cuts`, `output`, `proof` and check sheets reject symlinks or hardlinks. For delivery-only work, run from the intended job or workspace directory and choose a fresh `--out` beneath it. Do not remove or replace links automatically. Normal rerenders reuse only revalidated local segments and publish new data through private temporary files.

Use self-contained local files: MP4/MOV/M4V, MKV/WebM, AVI or MPEG-TS for video; WAV, MP3, M4A, FLAC, Ogg/Opus and AAC for audio; real PNG/JPEG/WebP for still images. The runner selects a format explicitly and permits only local file input; MOV external track references are disabled. HLS, DASH, concat and other external-reference manifests, including renamed playlists, are not accepted as assets or delivery masters. Rasterize trusted, reviewed vector art locally into PNG before loading it; never pass untrusted SVG or URLs to the image decoder. Resolve the real path inside the job, and use copied, approved inputs. User-authored scene code remains executable code, not a media sandbox.

## Start a job

Set SK to the absolute trusted path supplied by the running skill and JOB to a short, fresh workspace-relative directory. Shell variables are not persistent across Entry calls. Use the concrete paths in later calls or set both variables again. Keep user prose out of shell commands.

```bash
python3 "$SK/scripts/film.py" init "$JOB" &&
python3 "$SK/scripts/film.py" preflight "$JOB" &&
(cd "$JOB" && pnpm install --ignore-workspace --ignore-scripts)
# Run doctor after replacing the example with the actual plan, or use proof
# / draft / render, which already perform the same checks.
```

Keep the generated lockfile for repeatable rebuilds. Do not reinstall if the job's pinned dependency is already working. Keep the shot list, assets, design and timings in one job and batch edits and validation. A successful detached job is not a reason to ask the model to recompute its work: wait for the completion event, or inspect one short log tail with sensible increasing intervals (for example 15, 30, 60 seconds). Keep full logs on disk; return only actionable failures or a concise status. Never start a second render just because one is still running. In a monorepo isolate the job from parent workspace dependency installation using pnpm's ignore-workspace option or a separate approved job root. Never add Canvas to the app merely to render media. For production provision the packages in a worker image or private cache. The Ubuntu image needs libx264, AAC encoder, scalable fonts and fontconfig. Entry’s general workspace bootstrap attempts Node 22 but is best-effort and does not guarantee FFmpeg or ffprobe. The pinned Canvas 0.1.100 starter was verified with native Node 22.15.0 and FFmpeg 7.1.6. Check their versions before installing the job dependency; if missing, use an approved task-local runtime/package installation from a trusted distribution or stop with the exact unavailable dependency. Do not download and execute a random static FFmpeg build or install system-wide packages as a fallback. Do not change the project package manifest or upgrade system tools for unrelated work. Respect resource budgets and headroom. Review executable templates before use, especially in repositories with project-level skills that can shadow a global name.

## Checks and evidence

```bash
git rev-parse HEAD
git diff --stat BASE HEAD_REV
git diff --check BASE HEAD_REV
git show --no-patch --format='%h %s' REV
ffprobe -v error -show_entries format=duration,size -show_streams -of json assets/recording.mp4
```

For `generate_image` use a short verified visual prompt (at most 2,000 characters), e.g. `{"aspectRatio":"9:16","filename":"commute-01.png","saveToWorkspace":true,"prompt":"…"}`. Supported ratios at integration time are 1:1, 9:16, 16:9, 3:4 and 4:3. A successful URL response may have no saved PNG. If so, use an approved asset import flow. Keep private links out of logs. Inspect pixels for invented text, perspective and hand anatomy.

The built-in video invocation succeeds only when its manifest and required bundle files are available in a ready workspace. If the invocation reports a pending workspace, wait for normal sandbox admission and retry. If files are missing, recover the trusted package or report the issue. Never source code from a similarly named public package.

## Playback

The workspace file handler recognizes MP4 and the file tab has video controls. The preview handler checks a 5,000,000-byte input ceiling. Target below 3,100,000 bytes (about 4.14 MB after Base64) and check actual UI delivery because Base64 and the hosting layer add overhead. If necessary lower LIMIT in a local copy of the script or supply a short separately labeled excerpt. The authenticated download branch is distinct but hosting response-size limits can still block larger files. Use Workspace → Files → job → output → preview.mp4 (or excerpt-30s.mp4 for long work) and the master file's Download action. Test the real controls when accessible. If a limit blocks the master, use an approved private storage adapter with an authenticated or expiring URL. Never publish just to get a link. Local ffprobe only verifies the file.
