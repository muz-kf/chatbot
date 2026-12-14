import { ArrowDown, PanelLeftClose, PanelLeftOpen, Phone, Radio, Settings } from "lucide-react";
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
            aria-label="Settings"
            title="Settings"
            onClick={onOpenSettings}
          >
            <Settings size={17} />
          </Button>
        )}
        {onOpenCallMode && (
          <Button
            variant="outline"
            size="icon"
            className="header-call-mode-btn"
            aria-label={`Call ${aiName}`}
            title={`Call ${aiName} (Live voice call)`}
            onClick={onOpenCallMode}
          >
            <Phone size={15} className="header-call-icon" />
          </Button>
        )}
        {onOpenVoiceMode && (
          <Button
            variant="outline"
            size="icon"
            className="header-voice-mode-btn"
            aria-label="Enter Voice Mode"
            title="Enter Voice Mode (Hands-free voice assistant)"
            onClick={onOpenVoiceMode}
          >
            <Radio size={15} className="header-voice-icon" />
          </Button>
        )}
        <span className="model-pill">
          <span /> {provider === "groq" ? "Groq" : "OpenRouter"}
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
