"use client";

import { useState, useCallback, useRef, useEffect } from "react";

export type RecordingState = "idle" | "recording" | "processing";
export type TranscriptionEngine = "deepgram-ws" | "deepgram-batch" | null;

interface TranscribeResponse {
  text?: string;
  error?: string;
}

interface TokenGrantResponse {
  token?: string;
  scheme?: "bearer" | "token";
  fallback?: boolean;
  deepgramAvailable?: boolean;
  error?: string;
}

interface DeepgramStreamMessage {
  type?: string;
  is_final?: boolean;
  speech_final?: boolean;
  channel?: {
    alternatives?: Array<{
      transcript?: string;
    }>;
  };
}

export interface UseAudioRecordingOptions {
  /**
   * Called continuously as speech is transcribed in real time. Receives the
   * cumulative transcript for the current recording session (finalized
   * segments + live interim text).
   */
  onTranscript?: (transcript: string) => void;
}

const TARGET_SAMPLE_RATE = 16_000;
const DEEPGRAM_WS_URL = `wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=${TARGET_SAMPLE_RATE}&channels=1&interim_results=true&smart_format=true&punctuate=true&language=en&endpointing=300`;

const WAVEFORM_BAR_COUNT = 36;
const EMPTY_LEVELS: number[] = Array.from(
  { length: WAVEFORM_BAR_COUNT },
  () => 0,
);

/**
 * Downsamples Float32 PCM audio from `inputSampleRate` (e.g. 48kHz / 44.1kHz)
 * to 16kHz signed 16-bit little-endian PCM (`linear16`), which Deepgram's
 * real-time WebSocket API decodes with zero container overhead across every
 * browser (Chrome, Safari, iOS Safari, Firefox, Edge).
 */
function downsampleToLinear16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number,
): Int16Array {
  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i] ?? 0));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outputLength);

  for (let i = 0; i < outputLength; i += 1) {
    const srcIndex = i * ratio;
    const idx0 = Math.floor(srcIndex);
    const idx1 = Math.min(idx0 + 1, input.length - 1);
    const frac = srcIndex - idx0;
    const sample = (input[idx0] ?? 0) * (1 - frac) + (input[idx1] ?? 0) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function getSupportedMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "";
  const mimeTypes = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg",
  ];
  for (const mimeType of mimeTypes) {
    if (MediaRecorder.isTypeSupported(mimeType)) {
      return mimeType;
    }
  }
  return "";
}

export function useAudioRecording(options?: UseAudioRecordingOptions) {
  const [state, setState] = useState<RecordingState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [engine, setEngine] = useState<TranscriptionEngine>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioLevels, setAudioLevels] = useState<number[]>(EMPTY_LEVELS);

  const onTranscriptRef = useRef(options?.onTranscript);
  onTranscriptRef.current = options?.onTranscript;

  const isRecordingRef = useRef(false);
  const cancelledRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);

  // Deepgram live WebSocket + Web Audio PCM capture state
  const wsRef = useRef<WebSocket | null>(null);
  const wsConnectedRef = useRef(false);
  const pendingPcmRef = useRef<ArrayBuffer[]>([]);
  const finalTranscriptRef = useRef<string>("");
  const interimTranscriptRef = useRef<string>("");
  const keepAliveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Batch MediaRecorder fallback (only if WebSocket cannot connect)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const mimeTypeRef = useRef<string>("");

  // Shared Web Audio graph (PCM capture + live waveform meter)
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const analyserRafRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef<number>(0);

  const stopAudioGraph = useCallback(() => {
    if (analyserRafRef.current !== null) {
      cancelAnimationFrame(analyserRafRef.current);
      analyserRafRef.current = null;
    }
    if (elapsedTimerRef.current !== null) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
    const processor = processorRef.current;
    processorRef.current = null;
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        // Ignore disconnect error
      }
    }
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) {
      ctx.close().catch(() => {});
    }
    setAudioLevels(EMPTY_LEVELS);
  }, []);

  const cleanupLiveSocket = useCallback(() => {
    if (keepAliveTimerRef.current) {
      clearInterval(keepAliveTimerRef.current);
      keepAliveTimerRef.current = null;
    }
    const ws = wsRef.current;
    wsRef.current = null;
    wsConnectedRef.current = false;
    pendingPcmRef.current = [];
    if (
      ws &&
      (ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING)
    ) {
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
    }
  }, []);

  const stopMediaStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      isRecordingRef.current = false;
      stopAudioGraph();
      cleanupLiveSocket();
      stopMediaStream();
    };
  }, [cleanupLiveSocket, stopAudioGraph, stopMediaStream]);

  const emitTranscript = useCallback(() => {
    const combined = [finalTranscriptRef.current, interimTranscriptRef.current]
      .filter((part) => part.length > 0)
      .join(" ");
    onTranscriptRef.current?.(combined);
  }, []);

  const startWaveformAndPcmCapture = useCallback(
    (stream: MediaStream, sendPcmToWs: boolean) => {
      stopAudioGraph();
      startedAtRef.current = Date.now();
      setElapsedSeconds(0);
      elapsedTimerRef.current = setInterval(() => {
        if (!isRecordingRef.current) return;
        setElapsedSeconds(
          Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)),
        );
      }, 250);

      if (typeof window === "undefined") return;
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtxCtor) return;

      const ctx = new AudioCtxCtor();
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.78;
      source.connect(analyser);

      if (sendPcmToWs) {
        // 2048 samples @ 48kHz ≈ 43ms latency per frame; mute output so no mic echo
        const processor = ctx.createScriptProcessor(2048, 1, 1);
        const muteGain = ctx.createGain();
        muteGain.gain.value = 0;

        processor.onaudioprocess = (event) => {
          if (!isRecordingRef.current || cancelledRef.current) return;
          const inputChannel = event.inputBuffer.getChannelData(0);
          const pcm16 = downsampleToLinear16(
            inputChannel,
            ctx.sampleRate,
            TARGET_SAMPLE_RATE,
          );
          const buffer = pcm16.buffer as ArrayBuffer;
          const activeWs = wsRef.current;
          if (!activeWs) return;
          if (activeWs.readyState === WebSocket.OPEN) {
            activeWs.send(buffer);
          } else if (activeWs.readyState === WebSocket.CONNECTING) {
            if (pendingPcmRef.current.length < 40) {
              pendingPcmRef.current.push(buffer);
            }
          }
        };

        source.connect(processor);
        processor.connect(muteGain);
        muteGain.connect(ctx.destination);
        processorRef.current = processor;
      }

      const freqData = new Uint8Array(analyser.frequencyBinCount);
      const historyRing = Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0);
      let lastFrameAt = 0;

      const tick = (now: number) => {
        if (!isRecordingRef.current) return;
        if (now - lastFrameAt >= 45) {
          lastFrameAt = now;
          analyser.getByteFrequencyData(freqData);
          // Compute smooth RMS across vocal frequency bins (1..24)
          let sumSq = 0;
          const endBin = Math.min(24, freqData.length);
          for (let i = 1; i < endBin; i += 1) {
            const v = (freqData[i] ?? 0) / 255;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / Math.max(1, endBin - 1));
          const boosted = Math.min(1, (rms * 1.65) ** 0.72);

          // Shift waveform smoothly from right to left like a studio tape meter
          historyRing.shift();
          historyRing.push(boosted);
          setAudioLevels([...historyRing]);
        }
        analyserRafRef.current = requestAnimationFrame(tick);
      };
      analyserRafRef.current = requestAnimationFrame(tick);
    },
    [stopAudioGraph],
  );

  const startRecording = useCallback(async () => {
    setError(null);
    cancelledRef.current = false;
    finalTranscriptRef.current = "";
    interimTranscriptRef.current = "";
    audioChunksRef.current = [];
    pendingPcmRef.current = [];
    wsConnectedRef.current = false;

    try {
      // Request microphone access and Deepgram short-lived JWT in parallel for instant start
      const [stream, tokenData] = await Promise.all([
        navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
        }),
        fetch("/api/transcribe/token", { method: "POST" })
          .then(async (res) =>
            res.ok ? ((await res.json()) as TokenGrantResponse) : null,
          )
          .catch(() => null),
      ]);

      streamRef.current = stream;

      const canUseDeepgramWs = Boolean(tokenData?.token && !tokenData.fallback);

      // Path 1 (Primary): Real-time Deepgram Nova-3 WebSocket streaming with linear16 PCM
      if (canUseDeepgramWs && tokenData?.token) {
        const protocol = tokenData.scheme ?? "bearer";
        const ws = new WebSocket(DEEPGRAM_WS_URL, [protocol, tokenData.token]);
        wsRef.current = ws;

        ws.addEventListener("open", () => {
          wsConnectedRef.current = true;
          for (const buf of pendingPcmRef.current) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(buf);
            }
          }
          pendingPcmRef.current = [];

          keepAliveTimerRef.current = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "KeepAlive" }));
            }
          }, 5_000);
        });

        ws.addEventListener("message", (event) => {
          if (typeof event.data !== "string" || cancelledRef.current) return;
          try {
            const msg = JSON.parse(event.data) as DeepgramStreamMessage;
            if (msg.type !== "Results") return;
            const transcript =
              msg.channel?.alternatives?.[0]?.transcript?.trim() ?? "";
            if (msg.is_final) {
              if (transcript) {
                finalTranscriptRef.current = finalTranscriptRef.current
                  ? `${finalTranscriptRef.current} ${transcript}`
                  : transcript;
              }
              interimTranscriptRef.current = "";
              emitTranscript();
            } else {
              interimTranscriptRef.current = transcript;
              emitTranscript();
            }
          } catch {
            // Ignore non-JSON frames
          }
        });

        ws.addEventListener("error", () => {
          if (!wsConnectedRef.current && isRecordingRef.current) {
            setError("Live speech connection failed. Please try again.");
            isRecordingRef.current = false;
            stopAudioGraph();
            cleanupLiveSocket();
            stopMediaStream();
            setEngine(null);
            setState("idle");
          }
        });

        isRecordingRef.current = true;
        setEngine("deepgram-ws");
        setState("recording");
        startWaveformAndPcmCapture(stream, true);
        return;
      }

      // Path 2 (Fallback if token grant is unavailable): complete-blob batch Deepgram Nova-3
      const mimeType = getSupportedMimeType();
      mimeTypeRef.current = mimeType;
      const mediaRecorder = new MediaRecorder(
        stream,
        mimeType ? { mimeType } : undefined,
      );
      mediaRecorderRef.current = mediaRecorder;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.start();
      isRecordingRef.current = true;
      setEngine("deepgram-batch");
      setState("recording");
      startWaveformAndPcmCapture(stream, false);
    } catch (err) {
      isRecordingRef.current = false;
      stopAudioGraph();
      cleanupLiveSocket();
      stopMediaStream();
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes("Permission denied") ||
        message.includes("NotAllowedError")
      ) {
        setError(
          "Microphone access denied. Please allow microphone access to use voice input.",
        );
      } else {
        setError(`Failed to start recording: ${message}`);
      }
      setState("idle");
      setEngine(null);
    }
  }, [
    cleanupLiveSocket,
    emitTranscript,
    startWaveformAndPcmCapture,
    stopAudioGraph,
    stopMediaStream,
  ]);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    isRecordingRef.current = false;
    stopAudioGraph();
    cleanupLiveSocket();

    const mediaRecorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.onstop = null;
      try {
        mediaRecorder.stop();
      } catch {
        // Ignore stop error
      }
    }

    stopMediaStream();
    audioChunksRef.current = [];
    finalTranscriptRef.current = "";
    interimTranscriptRef.current = "";
    setElapsedSeconds(0);
    setEngine(null);
    setState("idle");
  }, [cleanupLiveSocket, stopAudioGraph, stopMediaStream]);

  const stopRecording = useCallback(async (): Promise<string | null> => {
    if (state !== "recording") {
      return null;
    }

    isRecordingRef.current = false;
    stopAudioGraph();

    // Path 1: Flush Deepgram live WebSocket with CloseStream so final words finalize
    const ws = wsRef.current;
    if (ws) {
      setState("processing");
      stopMediaStream();

      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "CloseStream" }));
          await Promise.race([
            new Promise<void>((resolve) => {
              ws.addEventListener("close", () => resolve(), { once: true });
            }),
            new Promise<void>((resolve) => {
              setTimeout(resolve, 450);
            }),
          ]);
        } catch {
          // Ignore close flush error
        }
      }

      cleanupLiveSocket();
      setEngine(null);
      setState("idle");
      return null;
    }

    // Path 2: Finalize batch MediaRecorder and send complete valid audio file
    const mediaRecorder = mediaRecorderRef.current;
    if (!mediaRecorder) {
      stopMediaStream();
      setEngine(null);
      setState("idle");
      return null;
    }

    return new Promise((resolve) => {
      mediaRecorder.onstop = async () => {
        stopMediaStream();
        mediaRecorderRef.current = null;

        if (cancelledRef.current) {
          setEngine(null);
          setState("idle");
          resolve(null);
          return;
        }

        setState("processing");
        const mimeType = mimeTypeRef.current || "audio/webm";
        const audioBlob = new Blob(audioChunksRef.current, { type: mimeType });

        if (audioBlob.size === 0) {
          setEngine(null);
          setState("idle");
          resolve(null);
          return;
        }

        try {
          const formData = new FormData();
          formData.append("audio", audioBlob, "recording.webm");
          formData.append("mimeType", mimeType);

          const response = await fetch("/api/transcribe", {
            method: "POST",
            body: formData,
          });
          const data = (await response
            .json()
            .catch(() => ({}))) as TranscribeResponse;

          if (!response.ok) {
            setError(data.error ?? "Transcription failed");
            setEngine(null);
            setState("idle");
            resolve(null);
            return;
          }

          setEngine(null);
          setState("idle");
          resolve(data.text?.trim() || null);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          setError(`Transcription failed: ${message}`);
          setEngine(null);
          setState("idle");
          resolve(null);
        }
      };

      try {
        mediaRecorder.stop();
      } catch {
        stopMediaStream();
        setEngine(null);
        setState("idle");
        resolve(null);
      }
    });
  }, [state, cleanupLiveSocket, stopAudioGraph, stopMediaStream]);

  const toggleRecording = useCallback(async (): Promise<string | null> => {
    if (state === "recording") {
      return stopRecording();
    }
    if (state === "idle") {
      await startRecording();
      return null;
    }
    return null;
  }, [state, startRecording, stopRecording]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  return {
    state,
    engine,
    elapsedSeconds,
    audioLevels,
    error,
    clearError,
    startRecording,
    stopRecording,
    cancelRecording,
    toggleRecording,
    isRecording: state === "recording",
    isProcessing: state === "processing",
  };
}
