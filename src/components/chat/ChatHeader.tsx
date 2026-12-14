import { ArrowDown, Palette, PanelLeftClose, PanelLeftOpen, Phone, Radio, Settings } from "lucide-react";
import { Button } from "../ui/button";
import { DazzMark } from "./DazzMark";
import type { AiProvider } from "../../types/chat";

type ChatHeaderProps = {
  sidebarOpen: boolean;
  aiName: string;
  provider: AiProvider;
  onToggleSidebar: () => void;
  onScrollLatest: () => void;
  onOpenVoiceMode?: () => void;
  onOpenCallMode?: () => void;
  onOpenSettings?: () => void;
};

export function ChatHeader({
  sidebarOpen,
  aiName,
  provider,
  onToggleSidebar,
  onScrollLatest,
  onOpenVoiceMode,
  onOpenCallMode,
  onOpenSettings,
}: ChatHeaderProps) {
  return (
    <header className="chat-header">
      <div className="header-leading">
        <Button
          variant="ghost"
          size="icon"
          className="sidebar-toggle"
          aria-label={sidebarOpen ? "Close sidebar" : "Open sidebar"}
          aria-expanded={sidebarOpen}
          onClick={onToggleSidebar}
        >
          {sidebarOpen ? <PanelLeftClose size={19} /> : <PanelLeftOpen size={19} />}
        </Button>
        <button
          type="button"
          className="header-identity header-identity-btn header-ai-badge"
          onClick={onToggleSidebar}
          aria-label={sidebarOpen ? "Close sidebar menu" : "Open sidebar menu"}
          title="Toggle sidebar menu"
        >
          <span className="header-logo"><DazzMark /></span>
          <div>
            <h1 className="header-ai-name">{aiName}</h1>
          </div>
        </button>
      </div>
      <div className="header-trailing">
        {onOpenSettings && (
          <Button
            variant="ghost"
            size="icon"
            className="header-settings-btn"
            aria-label="Settings and Themes"
            title="Settings & Themes"
            onClick={onOpenSettings}
          >
            <Palette size={18} className="desktop-only" />
            <Settings size={18} className="mobile-only" />
          </Button>
        )}
        {onOpenCallMode && (
          <Button
            variant="outline"
            className="header-call-mode-btn"
            aria-label={`Call ${aiName}`}
            title={`Call ${aiName} (Live human-like voice call)`}
            onClick={onOpenCallMode}
          >
            <Phone size={14} className="header-call-icon" />
            <span className="header-call-label">Call {aiName}</span>
          </Button>
        )}
        {onOpenVoiceMode && (
          <Button
            variant="outline"
            className="header-voice-mode-btn"
            aria-label="Enter Voice Mode"
            title="Enter Voice Mode (Hands-free voice assistant)"
            onClick={onOpenVoiceMode}
          >
            <Radio size={13} className="header-voice-icon" />
            <span>Voice Mode</span>
          </Button>
        )}
        <span className="model-pill">
          <span /> {aiName} · {provider === "groq" ? "Groq" : "OpenRouter"}
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="scroll-latest"
          aria-label="Scroll to latest"
          onClick={onScrollLatest}
        >
          <ArrowDown size={17} />
        </Button>
      </div>
    </header>
  );
}
