# Built-in video skill verification

The skill ships only source, templates and references. It renders and exports
inside a workspace on demand; it does not add a video provider, generate music
or install media software for ordinary chats. Workspace admission remains the
existing gate, and the in-memory list is not filesystem readiness evidence.

## Reproduce locally without a paid service

Use Python 3.10+, Node 22+, FFmpeg/ffprobe with H.264 AAC encoders, and pnpm.
The native package is pinned to `@napi-rs/canvas@0.1.100`. Its [official
manifest](https://raw.githubusercontent.com/Brooooooklyn/canvas/v0.1.100/package.json)
allows older Node versions, but Entry sets its supported floor at the actual
Node 22 runtime tested. The generic sandbox bootstrap attempts Node 22 and
does not guarantee that FFmpeg/ffprobe are available; the preflight stops
before package installation and reports missing tools. Provisioning a media
runtime in a specific worker remains a separate capability.

Create a fresh directory outside the monorepo, run the shipped runner's
`init` and `preflight`, then install the job dependency with
`pnpm install --ignore-workspace --ignore-scripts` using a task-local store.
Keep the resulting lockfile. On a machine with these already installed, run:

```bash
ENTRY_VIDEO_TEST_CANVAS_MODULES=/absolute/path/to/job/node_modules \
  bun test packages/agent/skills/video.test.ts
```

The expensive native-template smoke is opt-in; ordinary CI performs
registration/seed/cache tests, and uses a silent FFmpeg export fixture only
when the host has the required tools. Neither test fetches dependencies,
requests AI credits, provisions a sandbox, or calls an external media service.

To additionally test byte-for-byte preview and download transport with the
actual locally rendered MP4 rather than the basic binary transport fixture:

```bash
ENTRY_VIDEO_TEST_LOCAL_MP4=/absolute/path/to/job/output/preview.mp4 \
  bun test --preload ./scripts/test-server-only-preload.ts \
  'apps/web/app/api/sessions/[sessionId]/files/content/route.test.ts'
```

## Directly observed local results

- Official Node 22.15.0 Linux x64 binary, checked against its official SHA256
  manifest; Canvas 0.1.100, FFmpeg 7.1.6. All installs were isolated and
  scripts disabled.
- Full three-scene Echo example: 405 frames, 13.5 s, no audio track, H.264
  yuv420p, 1920×1080 master 3,009,994 bytes and 960×540 preview 2,105,974
  bytes. The three proof frames were inspected.
- Independent local clip edit using the pinned dependency installed via the
  documented pnpm path: a generated silent color clip was trimmed, decoded
  through the Canvas ImageData path, captioned, combined with a title scene
  and exported. Both master and preview have 60 frames, 2 s, no audio.
- The authenticated workspace file route returned the real preview bytes
  exactly as Base64 and as an attachment, and denied unauthorized download.
  Local headless Chromium decoded and played that MP4 using the same data-URL
  transport as the app's video element.
- The deployed Boxd runtime, full production UI and large master transfer
  over hosting response-size limits have not been verified. Do not equate
  these local proofs with production availability. Use an approved private
  storage adapter if a larger download cannot fit the hosting limit.

## Media reference isolation

The old unconstrained FFprobe followed a synthetic HLS playlist inside
`assets/` into a sibling file outside the job. The regression now rejects
that playlist, renamed HLS/concat manifests and a renamed audio manifest.
Delivery uses the same explicit demuxer selection and refuses manifest files
even when they have an MP4 name. The direct native Canvas decoder has the same
path and format constraint, plus local raster signature validation. This is
a media-reference boundary, not a sandbox for executable scene code or a
guarantee against defects in native media parsers. The [FFmpeg format
documentation](https://ffmpeg.org/ffmpeg-formats.html) documents demuxer
allowlisting and MOV external-track settings; the [protocol
documentation](https://ffmpeg.org/ffmpeg-protocols.html) documents protocol
allowlisting. The runner explicitly disables external MOV data references.

A real Node 22 local edit after these controls rendered a trimmed MP4, PNG
still, title and a short synthetic non-musical calibration noise FX track.
Both outputs had 75 frames, 2.5 seconds, H.264 and AAC; master 1920×1080,
preview 960×540. No external source or paid service was contacted.

## Generated output isolation

The runner checks every generated path component beneath the selected real job
directory before reading or writing. Pre-existing generated links, special
files or multiply-linked regular files are refused, and ordinary existing
outputs can be atomically replaced. FFmpeg segment, mix, master, preview and
contact-sheet work uses freshly created private temporary directories. The
generated concat list and actual cut stream shape are checked again before
joining. Direct Canvas proof output has the same directory/file restrictions.
Delivery-only output is a fresh directory beneath the caller's working directory.

A synthetic outside sentinel test exercises symlink directories at the
`.cuts`, cache, output and checks boundaries, linked cut/temporary/list/mix/
master/preview/report/caption/sheet files, a hardlinked report and standalone
output redirection. The sentinel content and outside directory listing stay
unchanged. The direct Node renderer separately refuses didactic proof
directory and file links. These checks cover static pre-existing path
manipulation; they are not a sandbox for malicious executable scene code or
concurrent directory replacement by another process.

## Direct rough preview performance

The opt-in `draft` command renders 360p short-side at the same 30 fps and
logical design coordinates, for at most the opening 30 seconds. It does not
require the 1080p master or its two-pass preview encode. The draft is a
separate verified MP4 under `draft/`, not a replacement for the master.
Unchanged cuts are cached separately under `.draft-cuts/`.

Local measurement on one CPU affinity (taskset -c 0, AMD EPYC 9V74,
Node 24.24.0, Canvas 0.1.100, FFmpeg 7.1.6) with the same fresh,
13.5-second/405-frame synthetic silent Echo template:

| Command | Wall time | Verified result |
| --- | ---: | --- |
| `draft --silent` | 8.566 s | 640×360, 405 frames, 1,018,268 bytes |
| `render --silent` | 44.606 s | 1920×1080 master, 405 frames, 3,009,994 bytes; 960×540 preview, 2,105,974 bytes |

This is 5.21× faster to an early rough-playback file on this fixture, not a
5.21× improvement in master rendering, model inference, sandbox startup, or
end-to-end video production. At equal duration and frame rate, 360p writes
one ninth as many raw RGBA bytes as 1080p. Actual runtime depends on scene
complexity, live footage, audio, CPU, and dependency readiness. The benchmark
made no AI model/media-provider calls and used no customer material.

A fresh current skill/job supports the new command. Previously copied or
customized drawing templates are deliberately preserved: the runner checks
for an explicit draft capability before encoding, and reports a clear
failure when the job does not support it. Do not overwrite a customer's
existing drawing code to upgrade it.
