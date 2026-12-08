"use client";

import { useState, useCallback, useRef, useEffect } from "react";

export type RecordingState = "idle" | "recording" | "processing";
export type TranscriptionEngine =
  | "deepgram-ws"
  | "deepgram-live"
  | "browser"
  | null;

interface TranscribeResponse {
  text?: string;
  error?: string;
  details?: string;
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
  channel?: {
    alternatives?: Array<{
      transcript?: string;
    }>;
  };
}

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
}

interface BrowserSpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  [index: number]: BrowserSpeechRecognitionAlternative | undefined;
}

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: BrowserSpeechRecognitionResult | undefined;
  };
}

interface BrowserSpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getBrowserSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export interface UseAudioRecordingOptions {
  /**
   * Called continuously as speech is transcribed in real time. Receives the
   * cumulative transcript for the current recording session (finalized
   * segments + live interim text).
   */
  onTranscript?: (transcript: string) => void;
}

const DEEPGRAM_WS_URL =
  "wss://api.deepgram.com/v1/listen?model=nova-3&interim_results=true&smart_format=true&punctuate=true&language=en&endpointing=300";

const LIVE_DEEPGRAM_POLL_INTERVAL_MS = 1_200;
const WAVEFORM_BAR_COUNT = 24;
const EMPTY_LEVELS: number[] = Array.from(
  { length: WAVEFORM_BAR_COUNT },
  () => 0,
);

function getSupportedMimeType(): string {
  const mimeTypes = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg",
    "audio/wav",
  ];
  for (const mimeType of mimeTypes) {
    if (MediaRecorder.isTypeSupported(mimeType)) {
      return mimeType;
    }
  }
  return "";
}

async function transcribeBlobWithDeepgram(
  blob: Blob,
  mimeType: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; text?: string; error?: string; status: number }> {
  const formData = new FormData();
  formData.append("audio", blob, "recording.webm");
  formData.append("mimeType", mimeType);

  const response = await fetch("/api/transcribe", {
    method: "POST",
    body: formData,
    signal,
  });

  const data = (await response.json().catch(() => ({}))) as TranscribeResponse;
  return {
    ok: response.ok,
    text: data.text,
    error: data.error,
    status: response.status,
  };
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
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const mimeTypeRef = useRef<string>("");

  // Live Deepgram WebSocket streaming state
  const wsRef = useRef<WebSocket | null>(null);
  const wsConnectedRef = useRef(false);
  const pendingChunksRef = useRef<Blob[]>([]);
  const finalTranscriptRef = useRef<string>("");
  const interimTranscriptRef = useRef<string>("");
  const keepAliveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Live Deepgram progressive REST streaming state (when /v1/auth/grant is 403)
  const liveDeepgramTimerRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );
  const liveDeepgramInFlightRef = useRef(false);
  const liveDeepgramLastChunkCountRef = useRef(0);
  const liveDeepgramAbortRef = useRef<AbortController | null>(null);

  // Real-time audio level analyser + elapsed timer
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRafRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef<number>(0);

  // Native browser SpeechRecognition fallback (only when Deepgram is unconfigured)
  const speechRecRef = useRef<BrowserSpeechRecognition | null>(null);
  const usingSpeechRecRef = useRef(false);

  const stopAudioMeter = useCallback(() => {
    if (analyserRafRef.current !== null) {
      cancelAnimationFrame(analyserRafRef.current);
      analyserRafRef.current = null;
    }
    if (elapsedTimerRef.current !== null) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) {
      ctx.close().catch(() => {});
    }
    setAudioLevels(EMPTY_LEVELS);
  }, []);

  const startAudioMeter = useCallback(
    (stream: MediaStream | null) => {
      stopAudioMeter();
      startedAtRef.current = Date.now();
      setElapsedSeconds(0);
      elapsedTimerRef.current = setInterval(() => {
        if (!isRecordingRef.current) return;
        setElapsedSeconds(
          Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)),
        );
      }, 250);

      if (!stream || typeof window === "undefined") return;
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtxCtor) return;

      try {
        const ctx = new AudioCtxCtor();
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);

        const dataArray = new Uint8Array(analyser.frequencyBinCount);
        let lastFrameAt = 0;

        const tick = (now: number) => {
          if (!isRecordingRef.current) return;
          if (now - lastFrameAt >= 50) {
            lastFrameAt = now;
            analyser.getByteFrequencyData(dataArray);
            // Sample the vocal frequency range (bins 1..32) into 24 symmetric bars
            const nextLevels: number[] = [];
            const usableBins = Math.min(32, dataArray.length);
            for (let i = 0; i < WAVEFORM_BAR_COUNT; i += 1) {
              const distFromCenter =
                Math.abs(i - (WAVEFORM_BAR_COUNT - 1) / 2) /
                ((WAVEFORM_BAR_COUNT - 1) / 2);
              const binIdx = Math.min(
                usableBins - 1,
                Math.max(1, Math.floor(distFromCenter * (usableBins - 2)) + 1),
              );
              const raw = (dataArray[binIdx] ?? 0) / 255;
              // Slight boost for quiet speech so bars visibly breathe
              const normalized = Math.min(1, raw ** 0.78);
              nextLevels.push(normalized);
            }
            setAudioLevels(nextLevels);
          }
          analyserRafRef.current = requestAnimationFrame(tick);
        };
        analyserRafRef.current = requestAnimationFrame(tick);
      } catch {
        // Ignore AudioContext restriction errors
      }
    },
    [stopAudioMeter],
  );

  const stopLiveDeepgramPoller = useCallback(() => {
    if (liveDeepgramTimerRef.current !== null) {
      clearInterval(liveDeepgramTimerRef.current);
      liveDeepgramTimerRef.current = null;
    }
    if (liveDeepgramAbortRef.current) {
      liveDeepgramAbortRef.current.abort();
      liveDeepgramAbortRef.current = null;
    }
    liveDeepgramInFlightRef.current = false;
    liveDeepgramLastChunkCountRef.current = 0;
  }, []);

  const cleanupLiveSocket = useCallback(() => {
    if (keepAliveTimerRef.current) {
      clearInterval(keepAliveTimerRef.current);
      keepAliveTimerRef.current = null;
    }
    const ws = wsRef.current;
    wsRef.current = null;
    wsConnectedRef.current = false;
    pendingChunksRef.current = [];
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

  const cleanupSpeechRecognition = useCallback(() => {
    const rec = speechRecRef.current;
    speechRecRef.current = null;
    usingSpeechRecRef.current = false;
    if (rec) {
      try {
        rec.stop();
      } catch {
        // Ignore stop error
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      isRecordingRef.current = false;
      stopAudioMeter();
      stopLiveDeepgramPoller();
      cleanupLiveSocket();
      cleanupSpeechRecognition();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    };
  }, [
    cleanupLiveSocket,
    cleanupSpeechRecognition,
    stopAudioMeter,
    stopLiveDeepgramPoller,
  ]);

  const emitTranscript = useCallback(() => {
    const combined = [finalTranscriptRef.current, interimTranscriptRef.current]
      .filter((part) => part.length > 0)
      .join(" ");
    onTranscriptRef.current?.(combined);
  }, []);

  const startRecording = useCallback(async () => {
    setError(null);
    cancelledRef.current = false;
    finalTranscriptRef.current = "";
    interimTranscriptRef.current = "";
    audioChunksRef.current = [];
    pendingChunksRef.current = [];
    wsConnectedRef.current = false;
    usingSpeechRecRef.current = false;

    try {
      // Request a short-lived Deepgram JWT for direct WebSocket streaming,
      // and check whether server-side Deepgram Nova-3 is configured.
      let tokenData: TokenGrantResponse | null = null;
      try {
        const tokenRes = await fetch("/api/transcribe/token", {
          method: "POST",
        });
        if (tokenRes.ok) {
          tokenData = (await tokenRes.json()) as TokenGrantResponse;
        }
      } catch {
        tokenData = null;
      }

      const canUseDeepgramWs = Boolean(tokenData?.token && !tokenData.fallback);
      const canUseDeepgramLive = Boolean(tokenData?.deepgramAvailable);

      // Path 1: Deepgram Nova-3 direct WebSocket streaming
      if (canUseDeepgramWs && tokenData?.token) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        streamRef.current = stream;

        const mimeType = getSupportedMimeType();
        mimeTypeRef.current = mimeType;

        const protocol = tokenData.scheme ?? "bearer";
        const ws = new WebSocket(DEEPGRAM_WS_URL, [protocol, tokenData.token]);
        wsRef.current = ws;

        ws.addEventListener("open", () => {
          wsConnectedRef.current = true;
          for (const chunk of pendingChunksRef.current) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(chunk);
            }
          }
          pendingChunksRef.current = [];

          keepAliveTimerRef.current = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "KeepAlive" }));
            }
          }, 8000);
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
          if (!wsConnectedRef.current) {
            cleanupLiveSocket();
          }
        });

        const mediaRecorder = new MediaRecorder(
          stream,
          mimeType ? { mimeType } : undefined,
        );
        mediaRecorderRef.current = mediaRecorder;

        mediaRecorder.ondataavailable = (event) => {
          if (event.data.size === 0) return;
          audioChunksRef.current.push(event.data);

          const activeWs = wsRef.current;
          if (activeWs) {
            if (activeWs.readyState === WebSocket.OPEN) {
              activeWs.send(event.data);
            } else if (activeWs.readyState === WebSocket.CONNECTING) {
              pendingChunksRef.current.push(event.data);
            }
          }
        };

        mediaRecorder.start(250);
        isRecordingRef.current = true;
        setEngine("deepgram-ws");
        setState("recording");
        startAudioMeter(stream);
        return;
      }

      // Path 2: Deepgram Nova-3 progressive live streaming via `/api/transcribe`
      // Used whenever DEEPGRAM_API_KEY is configured even if `/v1/auth/grant`
      // lacks Member scope — delivers real-time Deepgram Nova-3 accuracy &
      // punctuation without falling back to Chrome's native SpeechRecognition.
      if (canUseDeepgramLive) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        streamRef.current = stream;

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

        mediaRecorder.start(250);
        isRecordingRef.current = true;
        setEngine("deepgram-live");
        setState("recording");
        startAudioMeter(stream);

        liveDeepgramTimerRef.current = setInterval(() => {
          if (!isRecordingRef.current || cancelledRef.current) return;
          if (liveDeepgramInFlightRef.current) return;
          const chunkCount = audioChunksRef.current.length;
          if (
            chunkCount === 0 ||
            chunkCount === liveDeepgramLastChunkCountRef.current
          ) {
            return;
          }

          liveDeepgramInFlightRef.current = true;
          liveDeepgramLastChunkCountRef.current = chunkCount;
          const snapshotMime = mimeTypeRef.current || "audio/webm";
          const snapshotBlob = new Blob(audioChunksRef.current, {
            type: snapshotMime,
          });
          const controller = new AbortController();
          liveDeepgramAbortRef.current = controller;

          void transcribeBlobWithDeepgram(
            snapshotBlob,
            snapshotMime,
            controller.signal,
          )
            .then((result) => {
              if (!isRecordingRef.current || cancelledRef.current) return;
              if (result.ok && typeof result.text === "string") {
                const cleaned = result.text.trim();
                if (cleaned) {
                  finalTranscriptRef.current = cleaned;
                  interimTranscriptRef.current = "";
                  emitTranscript();
                }
              }
            })
            .catch(() => {
              // Ignore aborted or transient interim poll errors; final pass will run on stop
            })
            .finally(() => {
              if (liveDeepgramAbortRef.current === controller) {
                liveDeepgramAbortRef.current = null;
              }
              liveDeepgramInFlightRef.current = false;
            });
        }, LIVE_DEEPGRAM_POLL_INTERVAL_MS);

        return;
      }

      // Path 3: Native browser SpeechRecognition fallback (only if Deepgram is unconfigured)
      const SpeechRecognitionCtor = getBrowserSpeechRecognitionCtor();
      if (SpeechRecognitionCtor && onTranscriptRef.current) {
        const recognition = new SpeechRecognitionCtor();
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.lang = "en-US";
        speechRecRef.current = recognition;
        usingSpeechRecRef.current = true;

        recognition.addEventListener("result", (rawEvent) => {
          if (cancelledRef.current) return;
          const event = rawEvent as unknown as BrowserSpeechRecognitionEvent;
          let interim = "";
          for (let i = event.resultIndex; i < event.results.length; i += 1) {
            const result = event.results[i];
            const transcript = result?.[0]?.transcript?.trim() ?? "";
            if (!transcript) continue;
            if (result?.isFinal) {
              finalTranscriptRef.current = finalTranscriptRef.current
                ? `${finalTranscriptRef.current} ${transcript}`
                : transcript;
            } else {
              interim = interim ? `${interim} ${transcript}` : transcript;
            }
          }
          interimTranscriptRef.current = interim;
          emitTranscript();
        });

        recognition.addEventListener("error", (rawEvent) => {
          const errCode = (rawEvent as unknown as { error?: string }).error;
          if (errCode === "not-allowed" || errCode === "service-not-allowed") {
            isRecordingRef.current = false;
            stopAudioMeter();
            cleanupSpeechRecognition();
            setError(
              "Microphone access denied. Please allow microphone access to use voice input.",
            );
            setState("idle");
            setEngine(null);
          }
        });

        recognition.addEventListener("end", () => {
          if (isRecordingRef.current && speechRecRef.current === recognition) {
            try {
              recognition.start();
            } catch {
              // Ignore restart error if already stopping
            }
          }
        });

        recognition.start();
        isRecordingRef.current = true;
        setEngine("browser");
        setState("recording");
        startAudioMeter(null);
        return;
      }

      setError("Voice transcription is not available in this browser.");
      setState("idle");
    } catch (err) {
      isRecordingRef.current = false;
      stopAudioMeter();
      stopLiveDeepgramPoller();
      cleanupLiveSocket();
      cleanupSpeechRecognition();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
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
    cleanupSpeechRecognition,
    emitTranscript,
    startAudioMeter,
    stopAudioMeter,
    stopLiveDeepgramPoller,
  ]);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    isRecordingRef.current = false;
    stopAudioMeter();
    stopLiveDeepgramPoller();
    cleanupLiveSocket();
    cleanupSpeechRecognition();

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

    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    audioChunksRef.current = [];
    finalTranscriptRef.current = "";
    interimTranscriptRef.current = "";
    setElapsedSeconds(0);
    setEngine(null);
    setState("idle");
  }, [
    cleanupLiveSocket,
    cleanupSpeechRecognition,
    stopAudioMeter,
    stopLiveDeepgramPoller,
  ]);

  const stopRecording = useCallback(async (): Promise<string | null> => {
    if (state !== "recording") {
      return null;
    }

    isRecordingRef.current = false;
    stopAudioMeter();
    stopLiveDeepgramPoller();

    // If using live browser SpeechRecognition, stop immediately
    if (usingSpeechRecRef.current) {
      cleanupSpeechRecognition();
      setEngine(null);
      setState("idle");
      return null;
    }

    const mediaRecorder = mediaRecorderRef.current;
    if (!mediaRecorder) {
      setEngine(null);
      setState("idle");
      return null;
    }

    return new Promise((resolve) => {
      mediaRecorder.onstop = async () => {
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        mediaRecorderRef.current = null;

        if (cancelledRef.current) {
          cleanupLiveSocket();
          setEngine(null);
          setState("idle");
          resolve(null);
          return;
        }

        const usedLiveWs = wsConnectedRef.current;
        const ws = wsRef.current;

        if (usedLiveWs) {
          if (ws && ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: "CloseStream" }));
            } catch {
              // Ignore send error
            }
            await new Promise((resolve) => setTimeout(resolve, 350));
          }
          cleanupLiveSocket();
          setEngine(null);
          setState("idle");
          resolve(null);
          return;
        }

        // Final Deepgram Nova-3 pass on the full recorded audio to guarantee
        // the last words are captured with full punctuation.
        cleanupLiveSocket();
        setState("processing");

        const mimeType = mimeTypeRef.current || "audio/webm";
        const audioBlob = new Blob(audioChunksRef.current, {
          type: mimeType,
        });

        if (audioBlob.size === 0) {
          setEngine(null);
          setState("idle");
          resolve(null);
          return;
        }

        try {
          const result = await transcribeBlobWithDeepgram(audioBlob, mimeType);
          if (!result.ok) {
            // If we already streamed live Deepgram text, keep it instead of wiping
            if (!finalTranscriptRef.current) {
              setError(result.error ?? "Transcription failed");
            }
            setEngine(null);
            setState("idle");
            resolve(null);
            return;
          }

          const finalText = result.text?.trim() ?? "";
          if (finalText) {
            finalTranscriptRef.current = finalText;
            interimTranscriptRef.current = "";
            emitTranscript();
          }
          setEngine(null);
          setState("idle");
          resolve(null);
        } catch (err) {
          if (!finalTranscriptRef.current) {
            const message = err instanceof Error ? err.message : String(err);
            setError(`Transcription failed: ${message}`);
          }
          setEngine(null);
          setState("idle");
          resolve(null);
        }
      };

      try {
        mediaRecorder.stop();
      } catch {
        setEngine(null);
        setState("idle");
        resolve(null);
      }
    });
  }, [
    state,
    cleanupLiveSocket,
    cleanupSpeechRecognition,
    emitTranscript,
    stopAudioMeter,
    stopLiveDeepgramPoller,
  ]);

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
