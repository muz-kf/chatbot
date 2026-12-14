import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RotateCcw,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { JarvisArcReactor } from "../voice/JarvisArcReactor";
import { useVoiceAssistant, type VoiceAssistantStatus } from "../voice/useVoiceAssistant";
import { playDeactivationChime, playJarvisStartupSweep } from "../voice/audioChime";
import type { VoiceSettings } from "../../lib/speechSynthesis";
import type { AiProvider, Message, UserLocation } from "../../types/chat";

export interface CallModeViewProps {
  chatId: string | null;
  aiName: string;
  provider: AiProvider;
  voiceSettings: VoiceSettings;
  theme?: string;
  userLocation?: UserLocation | null;
  onExit: () => void;
  onTurnComplete?: (userMsg: Message, assistantMsg: Message, chatId: string) => void;
  onCreateChat?: (firstMessage: string) => Promise<string>;
}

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
  userLocation,
  onExit,
  onTurnComplete,
  onCreateChat,
}: CallModeViewProps) {
  const [soundEffectsEnabled, setSoundEffectsEnabled] = useState(true);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const subtitleContainerRef = useRef<HTMLDivElement>(null);

  const {
    status,
    transcript,
    interimTranscript,
    lastAssistantReply,
    error,
    muted,
    audioLevel,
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
    soundEffectsEnabled,
    mode: "call",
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
    if (soundEffectsEnabled) {
      playJarvisStartupSweep();
    }
    const timer = window.setTimeout(() => {
      startListening();
    }, 450);

    return () => {
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (subtitleContainerRef.current) {
      subtitleContainerRef.current.scrollTop = subtitleContainerRef.current.scrollHeight;
    }
  }, [transcript, interimTranscript, lastAssistantReply]);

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
    if (soundEffectsEnabled) {
      playDeactivationChime();
    }
    onExit();
  };

  const getStatusLabel = (s: VoiceAssistantStatus) => {
    if (error) return "Connection issue";
    if (muted) return "Call muted";
    switch (s) {
      case "listening":
        return "Live · Listening";
      case "thinking":
        return "Thinking...";
      case "speaking":
        return `${aiName} is speaking`;
      default:
        return "Connected";
    }
  };

  const hasAiResponse = Boolean(lastAssistantReply);
  const hasUserSpeech = Boolean(transcript || interimTranscript);

  return (
    <div
      className={`jarvis-voice-mode-root call-mode-root theme-${theme}`}
      data-theme={theme}
      role="dialog"
      aria-label={`Live call with ${aiName}`}
      aria-modal="true"
    >
      <div className="jarvis-grid-backdrop" aria-hidden="true" />
      <div className="jarvis-radial-vignette" aria-hidden="true" />

      <header className="jarvis-hud-header">
        <div className="jarvis-hud-brand">
          <div className="jarvis-status-beacon" data-status={muted ? "muted" : status} />
          <div className="jarvis-brand-text">
            <span className="jarvis-system-id">
              <Phone size={11} className="inline mr-1.5 opacity-80" />
              {aiName.toUpperCase()} LIVE CALL · {formatCallDuration(elapsedSeconds)}
            </span>
            <span className="jarvis-provider-tag">
              {provider === "groq" ? "GROQ // REALTIME" : "OPENROUTER // LIVE"}
            </span>
          </div>
        </div>

        <div className="jarvis-header-actions">
          <button
            type="button"
            className="jarvis-icon-btn"
            onClick={() => setSoundEffectsEnabled((prev) => !prev)}
            title={soundEffectsEnabled ? "Mute call chimes" : "Enable call chimes"}
            aria-label={soundEffectsEnabled ? "Mute call chimes" : "Enable call chimes"}
          >
            {soundEffectsEnabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
          </button>

          <button
            type="button"
            className="jarvis-exit-btn call-end-btn"
            onClick={handleExit}
            title="End Call (Esc)"
            aria-label="End Call"
          >
            <PhoneOff size={16} />
            <span>End Call</span>
          </button>
        </div>
      </header>

      <main className={`jarvis-hud-stage ${hasAiResponse ? "has-response" : "is-centered"}`}>
        <div className="jarvis-reactor-panel">
          <JarvisArcReactor
            status={error ? "idle" : muted ? "idle" : status}
            audioLevel={muted ? 0 : audioLevel}
            aiName={aiName}
            theme={theme}
          />
          <div className="jarvis-status-badge" data-status={error ? "error" : muted ? "muted" : status}>
            <span className="status-dot" />
            <span className="status-label">{getStatusLabel(status)}</span>
          </div>

          {error && (
            <div className="jarvis-error-banner" role="alert">
              <AlertTriangle size={14} className="shrink-0" />
              <span className="error-message-text">{error}</span>
              <div className="error-banner-actions">
                <button
                  type="button"
                  className="error-retry-btn"
                  onClick={retryLastPrompt}
                  title="Retry previous query"
                  aria-label="Retry previous query"
                >
                  <RotateCcw size={12} />
                  <span>Retry</span>
                </button>
                <button
                  type="button"
                  className="error-dismiss-btn"
                  onClick={clearError}
                  title="Dismiss error"
                  aria-label="Dismiss error"
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          )}
        </div>

        <div
          ref={subtitleContainerRef}
          className={`jarvis-subtitle-card jarvis-speech-stream ${hasAiResponse ? "has-content" : "is-new-chat"} ${hasUserSpeech ? "has-transcription" : ""} ${error ? "has-stream-error" : ""}`}
          aria-live="polite"
        >
          {(transcript || interimTranscript) && (
            <div className="subtitle-turn user-turn">
              <span className="turn-label">YOU</span>
              <p className="turn-text">
                {transcript}
                {interimTranscript && (
                  <span className="interim-text"> {interimTranscript}</span>
                )}
                <span className="hud-cursor" />
              </p>
            </div>
          )}

          {error && (
            <div className="subtitle-turn error-turn" role="alert">
              <span className="turn-label">CALL NOTICE</span>
              <div className="voice-error-card">
                <AlertTriangle size={16} className="error-card-icon" />
                <div className="error-card-body">
                  <p className="error-card-text">{error}</p>
                  <span className="error-card-hint">
                    Check network connection or tap retry.
                  </span>
                </div>
                <button
                  type="button"
                  className="error-card-retry"
                  onClick={retryLastPrompt}
                  aria-label="Retry query"
                >
                  <RotateCcw size={13} />
                  <span>Retry</span>
                </button>
              </div>
            </div>
          )}

          {lastAssistantReply && (
            <div className="subtitle-turn assistant-turn">
              <span className="turn-label">{aiName.toUpperCase()}</span>
              <p className="turn-text">
                {lastAssistantReply}
                {status === "speaking" && <span className="hud-cursor" />}
              </p>
            </div>
          )}
        </div>
      </main>

      <footer className="jarvis-control-deck">
        <div className="hud-corner-mark bottom-left" aria-hidden="true">
          <span className="hud-bracket" />
          <span className="hud-code">CALL // LIVE VOICE</span>
        </div>

        <div className="control-cluster">
          {status === "speaking" ? (
            <button
              type="button"
              className="jarvis-pill-button btn-interrupt"
              onClick={interrupt}
              aria-label="Tap to interrupt AI and speak"
            >
              <Mic size={18} />
              <span>Tap to Interrupt</span>
              <kbd>Space</kbd>
            </button>
          ) : (
            <button
              type="button"
              className={`jarvis-pill-button btn-mic ${muted ? "is-muted" : "is-active"} ${error ? "has-error-state" : ""}`}
              onClick={() => {
                if (error) {
                  clearError();
                  startListening(true);
                } else {
                  toggleMute();
                }
              }}
              aria-label={error ? "Tap to try again" : muted ? "Unmute microphone (M)" : "Mute microphone (M)"}
            >
              {muted ? <MicOff size={18} /> : <Mic size={18} />}
              <span>{error ? "Tap to Try Again" : muted ? "Microphone Muted" : "Listening Active"}</span>
              <kbd>{error ? "R" : "M"}</kbd>
            </button>
          )}
        </div>

        <div className="hud-corner-mark bottom-right" aria-hidden="true">
          <span className="hud-bracket" />
          <span className="hud-code">DUPLEX AUDIO // LOW LATENCY</span>
        </div>
      </footer>
    </div>
  );
}
