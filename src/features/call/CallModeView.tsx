import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bluetooth,
  Headphones,
  MessageSquareText,
  Mic,
  MicOff,
  PhoneOff,
  RotateCcw,
  Volume2,
  X,
} from "lucide-react";
import { JarvisArcReactor } from "../voice/JarvisArcReactor";
import { useVoiceAssistant, type VoiceAssistantStatus } from "../voice/useVoiceAssistant";
import { playDeactivationChime, playJarvisStartupSweep } from "../voice/audioChime";
import type { VoiceSettings } from "../../lib/speechSynthesis";
import type { AiProvider, CallEngine, Message, UserLocation } from "../../types/chat";

export interface CallModeViewProps {
  chatId: string | null;
  aiName: string;
  provider: AiProvider;
  voiceSettings: VoiceSettings;
  theme?: string;
  callEngine?: CallEngine;
  userLocation?: UserLocation | null;
  onExit: () => void;
  onTurnComplete?: (userMsg: Message, assistantMsg: Message, chatId: string) => void;
  onCreateChat?: (firstMessage: string) => Promise<string>;
}

type AudioRoute = "speaker" | "handsfree" | "bluetooth";

const AUDIO_ROUTES: AudioRoute[] = ["speaker", "handsfree", "bluetooth"];

const AUDIO_ROUTE_META: Record<AudioRoute, { label: string }> = {
  speaker: { label: "Speaker" },
  handsfree: { label: "Handsfree" },
  bluetooth: { label: "Bluetooth" },
};

function formatCallDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function CallModeView({
  chatId,
  aiName,
  provider,
  voiceSettings,
  theme = "dazz",
  callEngine = "rest",
  userLocation,
  onExit,
  onTurnComplete,
  onCreateChat,
}: CallModeViewProps) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioRoute, setAudioRoute] = useState<AudioRoute>("speaker");
  const [showTranscript, setShowTranscript] = useState(false);
  const transcriptRef = useRef<HTMLDivElement>(null);

  const {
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
    interrupt,
    toggleMute,
    retryLastPrompt,
    clearError,
  } = useVoiceAssistant({
    chatId,
    aiName,
    provider,
    voiceSettings,
    userLocation,
    soundEffectsEnabled: false,
    mode: "call",
    callEngine,
    onTurnComplete,
    onCreateChat,
  });

  useEffect(() => {
    const timer = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  useEffect(() => {
    if (showTranscript && transcriptRef.current) {
      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
    }
  }, [showTranscript, transcript, interimTranscript, lastAssistantReply]);

  useEffect(() => {
    playJarvisStartupSweep();
    startListening();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleExit();
      } else if (e.key === " " && e.target === document.body) {
        e.preventDefault();
        if (status === "speaking") {
          interrupt();
        } else {
          toggleMute();
        }
      } else if (e.key === "m" || e.key === "M") {
        if (e.target === document.body) {
          e.preventDefault();
          toggleMute();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const handleExit = () => {
    playDeactivationChime();
    onExit();
  };

  const handleCycleAudioRoute = async () => {
    const nextIdx = (AUDIO_ROUTES.indexOf(audioRoute) + 1) % AUDIO_ROUTES.length;
    const nextRoute = AUDIO_ROUTES[nextIdx];
    setAudioRoute(nextRoute);

    // Use browser audio output picker when available (e.g., Bluetooth / external headset)
    const mediaDevices = navigator.mediaDevices as MediaDevices & {
      selectAudioOutput?: () => Promise<MediaDeviceInfo>;
    };
    if ((nextRoute === "bluetooth" || nextRoute === "handsfree") && mediaDevices?.selectAudioOutput) {
      try {
        await mediaDevices.selectAudioOutput();
      } catch {
        // User dismissed or browser denied; keep visual route state
      }
    }
  };

  const getStatusLabel = (s: VoiceAssistantStatus) => {
    if (micPermission === "denied") return "Mic blocked";
    if (micPermission === "unavailable") return "No mic found";
    if (error) return "Connection issue";
    if (muted) return "Muted";
    switch (s) {
      case "listening":
        return "Listening";
      case "thinking":
        return "Thinking...";
      case "speaking":
        return "Speaking";
      default:
        return "Connected";
    }
  };

  const renderAudioRouteIcon = () => {
    if (audioRoute === "bluetooth") return <Bluetooth size={22} />;
    if (audioRoute === "handsfree") return <Headphones size={22} />;
    return <Volume2 size={22} />;
  };

  return (
    <div
      className={`jarvis-voice-mode-root call-screen-root theme-${theme}`}
      data-theme={theme}
      role="dialog"
      aria-label={`Live call with ${aiName}`}
      aria-modal="true"
    >
      <div className="jarvis-grid-backdrop" aria-hidden="true" />
      <div className="jarvis-radial-vignette" aria-hidden="true" />

      {/* Top Caller Info & Call Timer */}
      <header className="call-screen-header">
        <div className="call-caller-badge">
          <span className="call-live-dot" data-status={error ? "error" : muted ? "muted" : status} />
          <span className="call-provider-chip">
            {provider === "groq" ? "Groq Live" : "OpenRouter Live"}
            {callEngine === "socket" ? " · WS" : ""}
          </span>
        </div>
        <h1 className="call-caller-name">{aiName}</h1>
        <div className="call-meta-row">
          <span className="call-timer">{formatCallDuration(elapsedSeconds)}</span>
          <span className="call-meta-sep" aria-hidden="true">·</span>
          <span className="call-status-text">{getStatusLabel(status)}</span>
        </div>
      </header>

      {/* Center Animated Circle Orb */}
      <main className="call-screen-stage">
        <div className="call-orb-frame">
          <JarvisArcReactor
            status={error ? "idle" : muted ? "idle" : status}
            audioLevel={muted ? 0 : audioLevel}
            audioBands={muted ? undefined : audioBands}
            voiceTone={voiceTone}
            aiName={aiName}
            theme={theme}
            onClick={() => {
              if (error) {
                clearError();
                startListening(true);
              } else if (status === "speaking") {
                interrupt();
              } else {
                toggleMute();
              }
            }}
          />
        </div>

        {showTranscript && (
          <section
            ref={transcriptRef}
            className="call-transcript-drawer"
            aria-label="Live call transcript"
            aria-live="polite"
          >
            {(transcript || interimTranscript) && (
              <div className="call-transcript-line is-user">
                <span className="call-transcript-who">You</span>
                <p>
                  {transcript}
                  {interimTranscript && <span className="interim-text"> {interimTranscript}</span>}
                </p>
              </div>
            )}
            {lastAssistantReply ? (
              <div className="call-transcript-line is-ai">
                <span className="call-transcript-who">{aiName}</span>
                <p>
                  {lastAssistantReply}
                  {status === "speaking" && <span className="hud-cursor" />}
                </p>
              </div>
            ) : (
              !(transcript || interimTranscript) && (
                <p className="call-transcript-empty">
                  Live captions active — speak to see real-time responses.
                </p>
              )
            )}
          </section>
        )}

        {error && (
          <div className="jarvis-error-banner call-error-banner" role="alert">
            <AlertTriangle size={14} className="shrink-0" />
            <span className="error-message-text">{error}</span>
            <div className="error-banner-actions">
              <button
                type="button"
                className="error-retry-btn"
                onClick={retryLastPrompt}
                title="Retry"
                aria-label="Retry"
              >
                <RotateCcw size={12} />
                <span>Retry</span>
              </button>
              <button
                type="button"
                className="error-dismiss-btn"
                onClick={clearError}
                title="Dismiss"
                aria-label="Dismiss"
              >
                <X size={12} />
              </button>
            </div>
          </div>
        )}
      </main>

      {/* Bottom Phone-Call Control Dock */}
      <footer className="call-screen-dock">
        <div className="call-dock-item">
          <button
            type="button"
            className={`call-circle-btn ${muted ? "is-active-muted" : ""}`}
            onClick={toggleMute}
            aria-label={muted ? "Unmute microphone" : "Mute microphone"}
            title={muted ? "Unmute (M)" : "Mute (M)"}
          >
            {muted ? <MicOff size={22} /> : <Mic size={22} />}
          </button>
          <span className="call-dock-label">{muted ? "Unmute" : "Mute"}</span>
        </div>

        <div className="call-dock-item">
          <button
            type="button"
            className={`call-circle-btn ${audioRoute !== "speaker" ? "is-active-route" : ""}`}
            onClick={() => void handleCycleAudioRoute()}
            aria-label={`Audio output: ${AUDIO_ROUTE_META[audioRoute].label}. Tap to switch`}
            title={`Audio output: ${AUDIO_ROUTE_META[audioRoute].label}`}
          >
            {renderAudioRouteIcon()}
          </button>
          <span className="call-dock-label">{AUDIO_ROUTE_META[audioRoute].label}</span>
        </div>

        <div className="call-dock-item">
          <button
            type="button"
            className={`call-circle-btn ${showTranscript ? "is-active-route" : ""}`}
            onClick={() => setShowTranscript((prev) => !prev)}
            aria-label={showTranscript ? "Hide live AI response" : "Show live AI response"}
            aria-pressed={showTranscript}
            title={showTranscript ? "Hide live text" : "Show live text"}
          >
            <MessageSquareText size={22} />
          </button>
          <span className="call-dock-label">Text</span>
        </div>

        <div className="call-dock-item">
          <button
            type="button"
            className="call-circle-btn is-end-call"
            onClick={handleExit}
            aria-label="End call"
            title="End call (Esc)"
          >
            <PhoneOff size={22} />
          </button>
          <span className="call-dock-label">End</span>
        </div>
      </footer>
    </div>
  );
}
