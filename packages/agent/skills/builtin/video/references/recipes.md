# Editing recipes

Use the smallest appropriate workflow. The examples below are starting points. Use approved sources, customize the art and verify every handoff.

## Two source clips, lower third, narration and captions

Replace the generated film.json in a fresh job with an edit decision list like this. Copy the actual files first. Each video has its own source in-point. Timeline positions for captions, effects and narration are global seconds. Source names are examples.

```json
{
  "title": "On the water",
  "ratio": "16:9",
  "dark": "#10151a",
  "paper": "#fffdf5",
  "accent": "#f6bb61",
  "bpm": 96,
  "music": "assets/bed.wav",
  "musicDb": -10,
  "voice": [{"path": "assets/line.wav", "at": 5.3, "db": 0}],
  "duck": true,
  "fx": [{"path": "assets/bell.wav", "at": 4.85, "db": -9}],
  "captions": [
    {"start": 0.45, "end": 3.6, "text": "I used to wait here every morning."},
    {"start": 5.3, "end": 8.7, "text": "The first boat arrives at sunrise."}
  ],
  "burnCaptions": true,
  "scenes": [
    {"kind": "clip", "clip": "assets/interview.mp4", "in": 2, "seconds": 5, "fit": "contain", "useAudio": true, "label": "Ayo   /   Boat builder"},
    {"kind": "clip", "clip": "assets/river.mp4", "in": 0.5, "seconds": 5, "fit": "cover", "useAudio": false},
    {"kind": "hero", "seconds": 2, "lines": ["On the water"]}
  ]
}
```

Use the real speaker's name, exact words and approved timing. Remove a label when it would cover existing text. Preserve breath and room tone. Check every quote at the source. For a split edit, set useAudio false and add the audio from that file under voice, specifying `in`, `duration` and `at` separately. A voice cue can cross cuts. Synchronize the visible lips with the same recording. Import a music-free speech track if available. Do not generate a person's likeness or voice without authorization.

## Animated explanation or original fiction

Use the starter to understand the drawing interface, then design the film. In Echo, the light changes continuously as the scene text changes. A circular front starts on the left, reflects off the right boundary, then returns. The diagram uses an illustrative time scale. The second front is drawn from a reflected virtual source and clipped at the cliff. A scarf, sunlight and the distant landscape carry subtle secondary motion. Every pixel comes from deterministic Canvas instructions.

Replace `scene.cjs` to draw any new scene. Use global time t for continuous camera or character paths, local elapsed for shot transitions. Use a precomputed path or a proper rig for articulated movement. Draw background, environment, main action, occluding foreground, effects, then any type. For multiple cuts keep the same screen direction and object identity, conserve velocity where needed and make impact frames unambiguous. On fast action, review frame by frame. Avoid warping a flat photo to simulate anatomy.

For 3D, choose a renderer available in the worker. Build the scene, light it, set camera and keyframes, check a few frames for contact and clipping, then render a PNG sequence. Convert to a clip without leaking local source paths.

```bash
ffmpeg -n -framerate 30 -i 'frames/%06d.png' -vf 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,format=yuv420p' -c:v libx264 -crf 15 -movflags +faststart assets/scene.mp4
```

For photoreal camera action use approved footage, an actual shoot or a permitted video-generation tool if available. Direct a separate take per action with starting frame, lens, camera move, subject motion, lighting and ending state. Match characters, screen position and color between takes. Inspect every take. If the user expects live action, label any illustrated storyboard and explain what footage is missing.

## Social edits, recaps and score-led work

Cut the recording before summarizing it. For montage alternate establishing detail, human response, action and release. Start with the strongest legible image. A designed pause can make a beat land harder. Map true cue times and allow some counterpoint. Keep any authorized recording intact unless the requested edit permits changes. Never recreate missing sections of an existing protected track.

For a repeating visual use a phase of `2 * Math.PI * frame / frameCount`. Render frames 0 through frameCount − 1. Do not repeat the first frame at the tail. The starter fades the music bed by default. For a seamless loop prepare a loop-ready mix as a voice stem with no background music, no effects and duck false. Inspect the encoded seam, including AAC padding. Verify playback with the target looping player.

## Lessons, meetings and long videos

For a software tutorial, capture just the relevant window at native resolution. Remove secrets before import. Show the start and destination before speeding up navigation. Cut at visible state changes. For multilingual cuts, verify glyph coverage and rewrap each language. A subtitle translation is a separate review step.

For a long film break material into named sequences, lock dialogue and then color and mix. Pre-render different chapters to H.264, AAC, 30 fps with consistent dimensions and sample rate. Preserve edit handles until approval. Combine compatible files with a trusted concat list or use clip scenes for a new edit. Do a full decode of the combined master. The small phone excerpt has a distinct label and duration. Include the full master even when only the excerpt is previewable.

## Existing footage only

For exact lossless remuxing avoid the animation runner. For precision trimming re-encode at the required frame rate. Example of taking a six-second segment from a recording after authorization.

```bash
ffmpeg -n -ss 4 -i source.mp4 -t 6 -map 0:v:0 -map '0:a:0?' -vf 'fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p' -c:v libx264 -crf 17 -c:a aac -ar 48000 -movflags +faststart trimmed.mp4
```

For a sensitive redaction track the area for the full duration, hide it with an opaque layer before output and verify the final encode frame by frame around every cut. Remove hidden audio and metadata streams. Preserve the original privately. Do not claim a redaction if it has only been spot checked.
