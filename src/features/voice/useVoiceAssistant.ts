import { useCallback, useEffect, useRef, useState } from "react";
import { createSpeechRecognition } from "../../lib/speechRecognition";
import { StreamingTTSQueue, type VoiceSettings } from "../../lib/speechSynthesis";
import { apiRequest } from "../../lib/api";
import { getRandomId } from "../../lib/utils";
import type { AiProvider, Message, UserLocation } from "../../types/chat";
import { playListenChime, playTurnReadyChime } from "./audioChime";

export type VoiceAssistantStatus = "idle" | "listening" | "thinking" | "speaking";
export type MicPermissionState = "prompt" | "granted" | "denied" | "unavailable";

export interface UseVoiceAssistantOptions {
  chatId: string | null;
  aiName: string;
  provider: AiProvider;
  voiceSettings: VoiceSettings;
  userLocation?: UserLocation | null;
  soundEffectsEnabled?: boolean;
  mode?: "voice" | "call";
  onTurnComplete?: (userMsg: Message, assistantMsg: Message, chatId: string) => void;
  onCreateChat?: (firstMessage: string) => Promise<string>;
}

export function useVoiceAssistant({
  chatId,
  aiName,
  provider,
  voiceSettings,
  userLocation,
  soundEffectsEnabled = true,
  mode = "voice",
  onTurnComplete,
  onCreateChat,
}: UseVoiceAssistantOptions) {
  const [status, setStatus] = useState<VoiceAssistantStatus>("idle");
  const [transcript, setTranscript] = useState("");
  const [interimTranscript, setInterimTranscript] = useState("");
  const [lastAssistantReply, setLastAssistantReply] = useState("");
  const [error, setError] = useState("");
  const [muted, setMuted] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [audioBands, setAudioBands] = useState<number[]>([]);
  const [voiceTone, setVoiceTone] = useState(0.5);
  const [micPermission, setMicPermission] = useState<MicPermissionState>("prompt");

  const recognitionRef = useRef<ReturnType<typeof createSpeechRecognition> | null>(null);
  const ttsQueueRef = useRef<StreamingTTSQueue | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioSimTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const accumulatedSpeechRef = useRef("");
  const latestInterimRef = useRef("");
  const lastHeardTextRef = useRef("");
  const hasSpokenRef = useRef(false);
  const inFlightRef = useRef(false);
  const unmountedRef = useRef(false);
  const lastPromptRef = useRef("");
  const errorRef = useRef("");
  errorRef.current = error;
  const activeChatIdRef = useRef<string | null>(chatId);
  activeChatIdRef.current = chatId;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const micStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micMeterTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const statusRef = useRef<VoiceAssistantStatus>(status);
  statusRef.current = status;

  const stopMicMeter = useCallback(() => {
    if (micMeterTimerRef.current) {
      clearInterval(micMeterTimerRef.current);
      micMeterTimerRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    setAudioBands([]);
    setVoiceTone(0.5);
  }, []);

  const ensureMicMeter = useCallback(async () => {
    if (mode !== "call" || micStreamRef.current) return;
    // On mobile browsers, getUserMedia and SpeechRecognition contend for the hardware mic.
    // Let SpeechRecognition own the mic exclusively on mobile so transcripts are never starved.
    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isMobile) {
      setMicPermission("granted");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicPermission("unavailable");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (unmountedRef.current || mutedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      setMicPermission("granted");
      micStreamRef.current = stream;
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      const resumeOnGesture = () => {
        if (audioCtxRef.current && audioCtxRef.current.state === "suspended") {
          void audioCtxRef.current.resume().catch(() => {});
        }
        window.removeEventListener("pointerdown", resumeOnGesture);
        window.removeEventListener("keydown", resumeOnGesture);
      };
      if (ctx.state === "suspended") {
        window.addEventListener("pointerdown", resumeOnGesture, { once: true });
        window.addEventListener("keydown", resumeOnGesture, { once: true });
      }
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      const sampleRate = ctx.sampleRate || 48000;
      const binHz = sampleRate / analyser.fftSize;
      // Human voice fundamental + harmonics band (~85Hz to ~3800Hz)
      const minBin = Math.max(1, Math.floor(85 / binHz));
      const maxBin = Math.min(data.length - 1, Math.ceil(3800 / binHz));
      const bandCount = 16;

      micMeterTimerRef.current = setInterval(() => {
        if (unmountedRef.current || mutedRef.current || statusRef.current === "speaking") return;
        if (ctx.state === "suspended") {
          void ctx.resume().catch(() => {});
          return;
        }
        analyser.getByteFrequencyData(data);

        let speechSumSq = 0;
        let speechSum = 0;
        let weightedBinSum = 0;
        let totalSum = 0;
        for (let i = 0; i < data.length; i++) {
          totalSum += data[i];
        }
        const speechLen = Math.max(1, maxBin - minBin + 1);
        for (let i = minBin; i <= maxBin; i++) {
          const norm = data[i] / 255;
          speechSum += norm;
          speechSumSq += norm * norm;
          weightedBinSum += norm * ((i - minBin) / speechLen);
        }

        // Power (RMS) + Integrity (speech-band energy ratio above noise floor)
        const rms = Math.sqrt(speechSumSq / speechLen);
        const speechRatio = totalSum > 0 ? (speechSum * 255) / totalSum : 0;
        const integrity = Math.min(1, Math.max(0.25, speechRatio * 1.15));
        const gatedPower = rms < 0.03 ? 0.04 : Math.min(1, rms * 2.6 * integrity);

        // Spectral centroid (tone/pitch brightness 0..1)
        const tone = speechSum > 0.05 ? Math.min(1, Math.max(0, weightedBinSum / speechSum)) : 0.5;

        // Downsample speech bins into 16 reactive bands
        const bands: number[] = [];
        const step = Math.max(1, Math.floor(speechLen / bandCount));
        for (let b = 0; b < bandCount; b++) {
          let bandPeak = 0;
          const start = minBin + b * step;
          const end = Math.min(maxBin, start + step - 1);
          for (let j = start; j <= end; j++) {
            const v = data[j] / 255;
            if (v > bandPeak) bandPeak = v;
          }
          bands.push(Math.min(1, bandPeak * 1.35 * integrity));
        }

        setAudioLevel(gatedPower);
        setVoiceTone(tone);
        setAudioBands(bands);
      }, 50);
    } catch (err) {
      const errName = err instanceof Error ? err.name : "";
      if (errName === "NotAllowedError" || errName === "PermissionDeniedError") {
        setMicPermission("denied");
        setError("Microphone access was denied. Please allow microphone permission and try again.");
      } else if (errName === "NotFoundError" || errName === "DevicesNotFoundError") {
        setMicPermission("unavailable");
        setError("No microphone was detected on this device.");
      }
    }
  }, [mode]);

  // Audio level oscillation helper for reactive visualizer
  const startAudioSimulation = useCallback((intensity = 0.8) => {
    if (audioSimTimerRef.current) clearInterval(audioSimTimerRef.current);
    audioSimTimerRef.current = setInterval(() => {
      const base = 0.35 * intensity;
      const jitter = Math.random() * 0.65 * intensity;
      setAudioLevel(Math.min(1, Math.max(0.1, base + jitter)));
    }, 80);
  }, []);

  const stopAudioSimulation = useCallback(() => {
    if (audioSimTimerRef.current) {
      clearInterval(audioSimTimerRef.current);
      audioSimTimerRef.current = null;
    }
    setAudioLevel(0);
  }, []);

  // Dispatch speech to AI backend
  const sendSpeechToAi = useCallback(
    async (spokenPrompt: string) => {
      const prompt = spokenPrompt.trim();
      if (!prompt || inFlightRef.current) return;

      lastPromptRef.current = prompt;
      inFlightRef.current = true;
      setStatus("thinking");
      startAudioSimulation(0.4);
      setError("");
      setLastAssistantReply("");

      if (mode !== "call") {
        // Stop speech recognition while AI is thinking/speaking in standard voice mode
        try {
          recognitionRef.current?.stop();
        } catch {
          // ignore
        }
        recognitionRef.current = null;
      } else {
        // In call mode, keep recognition running for live barge-in, resetting current utterance buffer
        accumulatedSpeechRef.current = "";
        latestInterimRef.current = "";
        lastHeardTextRef.current = "";
        hasSpokenRef.current = false;
      }

      let targetChatId = activeChatIdRef.current;
      if (!targetChatId && onCreateChat) {
        try {
          targetChatId = await onCreateChat(prompt.slice(0, 100));
          activeChatIdRef.current = targetChatId;
        } catch (chatCreateErr) {
          if (unmountedRef.current) return;
          setError(
            chatCreateErr instanceof Error
              ? chatCreateErr.message
              : "Could not create conversation session.",
          );
          setStatus("idle");
          inFlightRef.current = false;
          stopAudioSimulation();
          return;
        }
      }

      if (unmountedRef.current || mutedRef.current) {
        inFlightRef.current = false;
        stopAudioSimulation();
        return;
      }

      if (!targetChatId) {
        setError("Conversation ID not available.");
        setStatus("idle");
        inFlightRef.current = false;
        stopAudioSimulation();
        return;
      }

      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      // Prepare TTS Queue
      ttsQueueRef.current?.stop();
      ttsQueueRef.current = new StreamingTTSQueue({
        ...voiceSettings,
        enabled: true, // Voice mode forces audio playback
      });

      let accumulatedContent = "";
      let hasStartedSpeaking = false;

      const userMessage: Message = {
        id: getRandomId(),
        role: "user",
        content: prompt,
        attachments: [],
      };

      const assistantMessage: Message = {
        id: getRandomId(),
        role: "assistant",
        content: "",
        attachments: [],
      };

      const handleToken = (token: string) => {
        accumulatedContent += token;
        setLastAssistantReply(accumulatedContent);

        if (!hasStartedSpeaking && accumulatedContent.trim().length > 0) {
          hasStartedSpeaking = true;
          setStatus("speaking");
          startAudioSimulation(0.9);
        }

        ttsQueueRef.current?.pushToken(token);
      };

      try {
        const clientTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        const endpoint = mode === "call" ? "call-turns" : "turns";
        const response = await fetch(`/api/chats/${targetChatId}/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId: targetChatId,
            message: userMessage,
            clientTimezone,
            clientLocation: userLocation,
            provider,
            aiName,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          let errMsg = `Failed to get voice reply (${response.status}).`;
          try {
            const errJson = (await response.json()) as { error?: string; detail?: string };
            if (errJson?.error) errMsg = errJson.error;
            else if (errJson?.detail) errMsg = errJson.detail;
          } catch {
            // ignore
          }
          throw new Error(errMsg);
        }

        if (!response.body) {
          throw new Error("Voice stream response was empty.");
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const processLine = (line: string) => {
          if (!line.trim()) return;
          let parsed: { token?: string; error?: string; detail?: string } | null = null;
          try {
            parsed = JSON.parse(line);
          } catch {
            return;
          }
          if (!parsed) return;
          if (parsed.error) {
            throw new Error(parsed.error);
          }
          if (parsed.detail) {
            throw new Error(parsed.detail);
          }
          if (typeof parsed.token === "string") {
            handleToken(parsed.token);
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          lines.forEach(processLine);
          if (done) break;
        }
        processLine(buffer);

        assistantMessage.content = accumulatedContent;
        if (onTurnComplete) {
          onTurnComplete(userMessage, assistantMessage, targetChatId);
        }

        // When TTS completes playback: play turn chime and re-trigger microphone
        const onSpeechFinish = () => {
          if (controller.signal.aborted) return;
          inFlightRef.current = false;
          stopAudioSimulation();
          setTranscript("");
          setInterimTranscript("");

          if (mode === "call") {
            if (!mutedRef.current) {
              setStatus("listening");
              if (!recognitionRef.current) {
                setTimeout(() => {
                  if (!controller.signal.aborted && !mutedRef.current && !inFlightRef.current) {
                    startListening();
                  }
                }, 150);
              }
            } else {
              setStatus("idle");
            }
            return;
          }

          setStatus("idle");
          if (!mutedRef.current) {
            setTimeout(() => {
              if (!controller.signal.aborted) {
                if (soundEffectsEnabled) playTurnReadyChime();
                startListening();
              }
            }, 350);
          }
        };

        if (ttsQueueRef.current) {
          ttsQueueRef.current.flush(onSpeechFinish);
        } else {
          onSpeechFinish();
        }
      } catch (reqError) {
        if (!controller.signal.aborted) {
          const errText =
            reqError instanceof Error ? reqError.message : "Voice request interrupted.";
          setError(errText);
          setStatus("idle");
          inFlightRef.current = false;
          stopAudioSimulation();
        }
      }
    },
    [aiName, mode, onCreateChat, onTurnComplete, provider, soundEffectsEnabled, userLocation, voiceSettings, startAudioSimulation, stopAudioSimulation],
  );

  // Start Speech Recognition
  const startListening = useCallback((force = false) => {
    if (mutedRef.current) return;
    if (mode !== "call" && inFlightRef.current) return;
    if (errorRef.current && !force) return;

    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }

    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }

    accumulatedSpeechRef.current = "";
    latestInterimRef.current = "";
    lastHeardTextRef.current = "";
    hasSpokenRef.current = false;
    setTranscript("");
    setInterimTranscript("");
    setError("");
    errorRef.current = "";
    if (!inFlightRef.current) {
      setStatus("listening");
    }
    if (mode === "call") {
      void ensureMicMeter();
    } else if (!inFlightRef.current) {
      startAudioSimulation(0.65);
    }

    if (soundEffectsEnabled && mode !== "call") {
      playListenChime();
    }

    try {
      const recognition = createSpeechRecognition(
        (finalChunk, interimChunk) => {
          // Live barge-in in call mode: if user speaks while AI is thinking/speaking, interrupt immediately
          if (
            mode === "call" &&
            inFlightRef.current &&
            (finalChunk.trim().length >= 2 || interimChunk.trim().length >= 2)
          ) {
            abortControllerRef.current?.abort();
            abortControllerRef.current = null;
            ttsQueueRef.current?.stop();
            inFlightRef.current = false;
            stopAudioSimulation();
            setStatus("listening");
          }

          if (finalChunk) {
            hasSpokenRef.current = true;
            accumulatedSpeechRef.current = accumulatedSpeechRef.current
              ? `${accumulatedSpeechRef.current.trim()} ${finalChunk.trim()}`
              : finalChunk.trim();
            setTranscript(accumulatedSpeechRef.current);
          }

          latestInterimRef.current = interimChunk.trim();
          if (interimChunk) {
            hasSpokenRef.current = true;
          }
          setInterimTranscript(interimChunk);

          const combinedNow = [
            accumulatedSpeechRef.current.trim(),
            latestInterimRef.current,
          ]
            .filter(Boolean)
            .join(" ");

          // Fallback reactive pulse if WebAudio is suspended or hardware mic is locked by SpeechRecognition
          if (
            mode === "call" &&
            (finalChunk || interimChunk) &&
            (!audioCtxRef.current || audioCtxRef.current.state !== "running")
          ) {
            const level = Math.min(1, 0.45 + Math.random() * 0.45);
            setAudioLevel(level);
            setVoiceTone(0.4 + Math.random() * 0.35);
            setAudioBands(
              Array.from({ length: 16 }, () => Math.min(1, 0.25 + Math.random() * 0.7)),
            );
          }

          // Only reset silence timer when new words actually arrive (prevents mobile duplicate-interim starvation)
          if (combinedNow && combinedNow !== lastHeardTextRef.current) {
            lastHeardTextRef.current = combinedNow;
            if (silenceTimerRef.current) {
              clearTimeout(silenceTimerRef.current);
              silenceTimerRef.current = null;
            }
            const silenceMs = mode === "call" ? 750 : 1400;
            silenceTimerRef.current = setTimeout(() => {
              const fullText = [
                accumulatedSpeechRef.current.trim(),
                latestInterimRef.current,
              ]
                .filter(Boolean)
                .join(" ");

              if (fullText) {
                void sendSpeechToAi(fullText);
              }
            }, silenceMs);
          }
        },
        (errMsg) => {
          if (/denied|not-allowed|permission/i.test(errMsg)) {
            setMicPermission("denied");
          }
          setError(errMsg);
          setStatus("idle");
          stopAudioSimulation();
        },
        () => {
          // On speech recognition end: dispatch accumulated final OR latest interim speech (critical for mobile)
          if (hasSpokenRef.current && !inFlightRef.current) {
            const fullText = [
              accumulatedSpeechRef.current.trim(),
              latestInterimRef.current,
            ]
              .filter(Boolean)
              .join(" ");
            if (fullText) {
              recognitionRef.current = null;
              void sendSpeechToAi(fullText);
              return;
            }
          }
          if (mode === "call" && !unmountedRef.current && !mutedRef.current && !errorRef.current) {
            // Keep always-listening alive in call mode if browser recognition timed out
            recognitionRef.current = null;
            if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
            restartTimerRef.current = setTimeout(() => {
              if (!unmountedRef.current && !mutedRef.current && !errorRef.current && !recognitionRef.current) {
                startListening();
              }
            }, 200);
          } else if (!inFlightRef.current && statusRef.current === "listening") {
            // Natural silence: keep ready
            stopAudioSimulation();
            setStatus("idle");
          }
        },
      );

      recognitionRef.current = recognition;
      recognition.start();
    } catch (startErr) {
      setError(
        startErr instanceof Error
          ? startErr.message
          : "Voice recognition is unavailable in this environment.",
      );
      setStatus("idle");
      stopAudioSimulation();
    }
  }, [ensureMicMeter, mode, sendSpeechToAi, soundEffectsEnabled, startAudioSimulation, stopAudioSimulation]);

  const stopListening = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore
    }
    recognitionRef.current = null;
    if (!inFlightRef.current) {
      stopAudioSimulation();
      setStatus("idle");
    }
  }, [stopAudioSimulation]);

  // Interrupt active speech / AI response and immediately listen to user
  const interrupt = useCallback(() => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    ttsQueueRef.current?.stop();
    inFlightRef.current = false;
    stopAudioSimulation();
    setLastAssistantReply("");
    startListening();
  }, [startListening, stopAudioSimulation]);

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (next) {
      if (restartTimerRef.current) {
        clearTimeout(restartTimerRef.current);
        restartTimerRef.current = null;
      }
      stopListening();
      if (mode === "call") {
        stopMicMeter();
      }
    } else {
      startListening(true);
    }
  }, [mode, startListening, stopListening, stopMicMeter]);

  // Cleanup on unmount
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
      if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
      if (audioSimTimerRef.current) clearInterval(audioSimTimerRef.current);
      stopMicMeter();
      recognitionRef.current?.abort();
      ttsQueueRef.current?.stop();
      abortControllerRef.current?.abort();
    };
  }, [stopMicMeter]);

  const retryLastPrompt = useCallback(() => {
    setError("");
    errorRef.current = "";
    if (lastPromptRef.current) {
      sendSpeechToAi(lastPromptRef.current);
    } else {
      startListening(true);
    }
  }, [sendSpeechToAi, startListening]);

  const clearError = useCallback(() => {
    setError("");
    errorRef.current = "";
  }, []);

  return {
    status,
    transcript,
    interimTranscript,
    lastAssistantReply,
    error,
    muted,
    audioLevel,
    audioBands,
    voiceTone,
    micPermission,
    startListening,
    stopListening,
    interrupt,
    toggleMute,
    sendManualPrompt: sendSpeechToAi,
    retryLastPrompt,
    clearError,
  };
}
