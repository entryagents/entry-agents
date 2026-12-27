# Score, images and sound design

## Original music

Match the treatment to the brief. A dialogue edit can work with only location sound. Avoid adding music where it would change the meaning of evidence. Ask for an original instrumental unless the user wants a different vocal treatment and the host supports it. Use the full requested length in seconds when possible. For a 90-second edit at 120 BPM, a beat lasts 0.5 s and a four-beat bar lasts 2 s. Treat these as targets until you hear the actual file. Build one recognizable motif, stripped variation, tension break, release and clean button ending. Avoid repeating a short loop for the whole film.

This example brief is for an energetic Lagos launch.

> Original 90-second instrumental at 120 BPM. Snappy Afro-pop drums, rolling shakers, warm highlife guitar, brass call and response, deep tuned amapiano log bass. Memorable short hook on the first beat. Hit hard at 8. Thin the drums at 24. At 40, leave a pocket of silence and a sparse horn reply. Percussion fill into a second drop at 48. Lift the harmony into the biggest chorus at 64. Strip back at 80, final band accent near 86, clean decay through 90. Clear midrange on small speakers, controlled lows, no speech.

Store the original lossless file and a cue sheet. Never include provider state, tokens, private IDs or unrelated media. For a different duration, rewrite the arrangement in musical phrases. Match actual accents to the product actions. Do not claim a generated track is exclusive or licensed for a particular use without evidence.

## Sound effects

Generate a separate dry reel with isolated cues, e.g. traffic, notification, keyboard, touch, latch, warning, reverse rush and three resolving glass notes. Listen before slicing, even if the prompt included timestamps. Place Foley only on visible causes. Reduce effects that mask the hook. Keep stops quiet. For voice-over, request an authorized voice, record dry stems, and duck the score under lines. Never clone a public figure or a private person's voice without authorization.

```bash
ffmpeg -v error -i reel.wav -ss 6.45 -t 0.24 -af 'afade=t=in:d=0.004,afade=t=out:st=0.22:d=0.02' -ar 48000 -ac 2 assets/tap.wav
ffmpeg -hide_banner -i assets/score.wav -af silencedetect=noise=-42dB:d=0.15 -f null -
ffmpeg -hide_banner -i assets/score.wav -af ebur128=peak=true -f null -
```

For an initial music-led mix try around −14 LUFS integrated and −1 dBTP headroom. Measure after AAC encoding as well. A value on a meter is not a listening pass. Inspect fades, clipping, speech intelligibility, stereo-to-mono changes and drop timing. The starter uses a peak limiter. Normalize and check individual sources as needed. For exact cue-level ducking or multiple stems, premix with an available authorized audio editor or FFmpeg, set `music` to the completed mix and leave `fx` empty. Do not mix the effects twice.

## Image direction

Retain an identity card for the subject, wardrobe, time, lens, geography, prop and light direction. Generate the first frame, inspect it, then request the remaining angles from the best approved reference where supported. Describe the same details in each call if image references are unavailable. A vertical insert needs a readable portrait crop. Keep text, brand marks, signs and data out of generated images. Composite them precisely in Canvas.

> Cinematic 9:16 portrait, an original young adult Nigerian developer seated in a yellow Lagos minibus. Dark green overshirt over white tee, close-cropped hair, warm amber sun through the window, shallow focus. Looking at a plain black phone, hands and eyes in focus. Show natural skin texture, real crowd detail and negative space low in frame. No labels, logos or typography.

> Matching over-the-shoulder insert, same sunlight and clothes. Portrait smartphone faces the camera squarely. All corners visible, slim bezel, glass blank and dark, fingers outside the screen. Preserve the top and bottom edges for compositing.

Use a separate establishing shot, unexpected detail, reaction, and payoff. Match location across each. For action shots prefer real approved recordings or genuine 3D motion. For stills use intentional editorial cuts, art-directed crops and separate animated type. Avoid artificial face movement. For a three-panel plate measure each panel's boundaries and crop inside the gutter. Avoid stretching a full contact sheet to fit one frame.

Use a flat screen only when it faces the camera. Otherwise map the UI to the four glass corners with consistent perspective and occlusion, or cut to a clean full-frame view. Time clicks to the change they trigger. Never present a generated interface or a staged notification as a live capture.
