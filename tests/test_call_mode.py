import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from starlette.websockets import WebSocketDisconnect

import app.api.routes.chats as chats_route
import app.services.chat_service as chat_service_module
from app.api.dependencies import get_current_user_email
from app.db.session import get_db
from app.main import app
from app.schemas.chat import ChatMessage
from app.services.chat_service import ChatService

ROOT = Path(__file__).resolve().parents[1]


def test_build_system_prompt_call_mode_uses_human_spoken_guidelines() -> None:
    service = ChatService(api_key="test-key")
    prompt = service.build_system_prompt(
        client_timezone="UTC",
        ai_name="Nova",
        mode="call",
    )
    assert "Nova" in prompt
    assert "live voice call" in prompt
    assert "NEVER use markdown formatting" in prompt
    assert "<iframe" not in prompt


def test_call_turns_requires_authentication() -> None:
    client = TestClient(app)
    chat_id = str(uuid4())
    response = client.post(
        f"/api/chats/{chat_id}/call-turns",
        headers={"Origin": "http://testserver"},
        json={
            "chatId": chat_id,
            "message": {
                "id": str(uuid4()),
                "role": "user",
                "content": "Hey there",
                "attachments": [],
            },
        },
    )
    assert response.status_code == 401


def test_call_turns_streams_call_mode_response(monkeypatch: pytest.MonkeyPatch) -> None:
    chat_id = str(uuid4())
    fake_chat = SimpleNamespace(
        id=chat_id,
        email="user@example.com",
        messages=[],
    )

    class FakeQuery:
        def filter(self, *args, **kwargs):
            return self

        def with_for_update(self):
            return self

        def first(self):
            return fake_chat

    class FakeDb:
        def query(self, *args, **kwargs):
            return FakeQuery()

        def commit(self):
            return None

    captured_kwargs: dict = {}

    async def fake_stream_chat_turn(**kwargs):
        captured_kwargs.update(kwargs)
        yield json.dumps({"token": "Hey! "}) + "\n"
        yield json.dumps({"token": "Doing great."}) + "\n"

    monkeypatch.setattr(chats_route.chat_service, "get_provider_config", lambda **_: ("groq", "https://api.groq.com/openai/v1", "test-key", "llama-3.3-70b-versatile"))
    monkeypatch.setattr(chats_route.chat_service, "stream_chat_turn", fake_stream_chat_turn)

    app.dependency_overrides[get_current_user_email] = lambda: "user@example.com"
    app.dependency_overrides[get_db] = lambda: FakeDb()
    try:
        client = TestClient(app)
        response = client.post(
            f"/api/chats/{chat_id}/call-turns",
            headers={"Origin": "http://testserver"},
            json={
                "chatId": chat_id,
                "message": {
                    "id": str(uuid4()),
                    "role": "user",
                    "content": "Hey how are you?",
                    "attachments": [],
                },
                "aiName": "Jarvis",
                "provider": "groq",
            },
        )
        assert response.status_code == 200
        assert captured_kwargs["mode"] == "call"
        assert captured_kwargs["ai_name"] == "Jarvis"
        lines = [json.loads(line) for line in response.text.strip().splitlines() if line.strip()]
        assert lines == [{"token": "Hey! "}, {"token": "Doing great."}]
        assert len(fake_chat.messages) == 1
        assert fake_chat.messages[0]["content"] == "Hey how are you?"
    finally:
        app.dependency_overrides.clear()


def test_stream_chat_turn_coalesces_interrupted_consecutive_user_turns(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_messages: list[dict] = []

    async def fake_create(**kwargs):
        captured_messages.extend(kwargs["messages"])

        async def empty_stream():
            if False:
                yield None

        return empty_stream()

    fake_client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=AsyncMock(side_effect=fake_create))),
        close=AsyncMock(),
    )
    monkeypatch.setattr(chat_service_module, "AsyncOpenAI", lambda **_: fake_client)
    monkeypatch.setattr(chat_service_module, "SessionLocal", None)

    service = ChatService(api_key="test-key")
    monkeypatch.setattr(
        service,
        "get_provider_config",
        lambda **_: ("groq", "https://api.groq.com/openai/v1", "test-key", "llama-3.3-70b-versatile"),
    )

    fake_request = SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
    turns = [
        ChatMessage(id=uuid4(), role="user", content="what's the distance to location pot"),
        ChatMessage(id=uuid4(), role="user", content="sorry location feyt, in a car"),
    ]

    async def run_stream() -> None:
        async for _ in service.stream_chat_turn(
            request=fake_request,
            chat_id=str(uuid4()),
            email="user@example.com",
            current_messages=turns,
            mode="call",
        ):
            pass

    asyncio.run(run_stream())

    user_msgs = [m for m in captured_messages if m["role"] == "user"]
    assert len(user_msgs) == 1
    combined = " ".join(
        part["text"] for part in user_msgs[0]["content"] if part.get("type") == "text"
    )
    assert "location pot" in combined
    assert "[User interrupted/clarified]:" in combined
    assert "sorry location feyt, in a car" in combined


def test_mobile_sidebar_toggle_hidden_and_call_ui_contracts() -> None:
    index_css = (ROOT / "src/index.css").read_text(encoding="utf-8")
    assert "/* Hide sidebar toggle on mobile (open via DAZZ logo tap or left-edge swipe) */" in index_css
    assert ".sidebar-toggle {\n    display: none !important;\n  }" in index_css

    hook_src = (ROOT / "src/features/voice/useVoiceAssistant.ts").read_text(encoding="utf-8")
    assert "micPermission" in hook_src
    assert "audioBands" in hook_src
    assert "voiceTone" in hook_src
    # Ensure toggleMute updates mutedRef synchronously before startListening and never stops TTS playback
    assert "mutedRef.current = next;" in hook_src
    toggle_mute_block = hook_src.split("const toggleMute = useCallback(() => {", 1)[1].split("}, [mode", 1)[0]
    assert "ttsQueueRef.current?.stop()" not in toggle_mute_block

    call_view_src = (ROOT / "src/features/call/CallModeView.tsx").read_text(encoding="utf-8")
    assert "showTranscript" in call_view_src
    assert "audioBands={muted ? undefined : audioBands}" in call_view_src
    assert "voiceTone={voiceTone}" in call_view_src
    assert "AUDIO_ROUTES" in call_view_src
    assert "callEngine" in call_view_src

    settings_src = (ROOT / "src/components/chat/SettingsDialog.tsx").read_text(encoding="utf-8")
    assert "call-engine-select" in settings_src
    assert 'value="socket"' in settings_src

    tts_src = (ROOT / "src/lib/speechSynthesis.ts").read_text(encoding="utf-8")
    assert "getSpokenText()" in tts_src


def test_call_websocket_rejects_unauthenticated() -> None:
    client = TestClient(app)
    chat_id = str(uuid4())
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect(f"/api/chats/{chat_id}/call-ws"):
            pass
    assert exc_info.value.code == 4401


def test_call_websocket_streams_and_pivots_on_interjection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat_id = str(uuid4())
    fake_chat = SimpleNamespace(
        id=chat_id,
        email="user@example.com",
        messages=[],
    )

    class FakeQuery:
        def filter(self, *args, **kwargs):
            return self

        def first(self):
            return fake_chat

    class FakeDb:
        def get(self, model, key):
            if key == "user@example.com":
                return SimpleNamespace(email="user@example.com")
            return None

        def query(self, *args, **kwargs):
            return FakeQuery()

    recorded_turns: list[list[ChatMessage]] = []

    async def fake_stream_chat_turn(**kwargs):
        msgs = kwargs["current_messages"]
        recorded_turns.append(msgs)
        if len(recorded_turns) == 1:
            yield json.dumps({"token": "Sure, "}) + "\n"
            await asyncio.sleep(0.25)
            yield json.dumps({"token": "never reached"}) + "\n"
        else:
            yield json.dumps({"token": "Got it, by car it takes 15 minutes."}) + "\n"

    monkeypatch.setattr(chats_route, "authenticated_email", lambda ws: "user@example.com")
    monkeypatch.setattr(chats_route.chat_service, "stream_chat_turn", fake_stream_chat_turn)
    monkeypatch.setattr("app.services.call_session.SessionLocal", None)

    app.dependency_overrides[get_db] = lambda: FakeDb()
    try:
        client = TestClient(app)
        with client.websocket_connect(f"/api/chats/{chat_id}/call-ws") as ws:
            ready = ws.receive_json()
            assert ready == {"type": "ready", "chatId": chat_id}

            ws.send_json({"type": "session_init", "provider": "groq", "aiName": "Jarvis"})
            ws.send_json({"type": "user_speech", "turnId": "t1", "text": "distance to pot"})

            assert ws.receive_json() == {"type": "turn_start", "turnId": "t1"}
            assert ws.receive_json() == {"type": "token", "turnId": "t1", "token": "Sure, "}

            ws.send_json(
                {
                    "type": "user_interjection",
                    "turnId": "t2",
                    "text": "sorry location feyt, by car",
                    "spokenAssistantText": "Sure,",
                }
            )

            frames = []
            while True:
                frame = ws.receive_json()
                frames.append(frame)
                if frame.get("type") == "turn_end" and frame.get("turnId") == "t2":
                    break

            assert any(f.get("type") == "pivot" and f.get("newTurnId") == "t2" for f in frames)
            assert any(
                f.get("type") == "token" and "15 minutes" in f.get("token", "")
                for f in frames
            )
            # Second turn history includes spoken partial reply + live call notification
            second_turn_contents = [m.content for m in recorded_turns[1]]
            assert any("Sure, [interrupted]" in c for c in second_turn_contents)
            assert any(
                "User responded: \"sorry location feyt, by car\"" in c
                for c in second_turn_contents
            )
    finally:
        app.dependency_overrides.clear()
