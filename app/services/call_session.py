import asyncio
import json
import logging
from typing import Any
from uuid import uuid4

from fastapi import WebSocket

from ..db.models import PublicChat
from ..db.session import SessionLocal
from ..schemas.chat import ChatMessage
from .chat_service import ChatService

logger = logging.getLogger(__name__)


class _WsRequestAdapter:
    """Minimal Request-compatible adapter for stream_chat_turn over WebSocket."""

    def __init__(self, session: "CallSession") -> None:
        self._session = session

    async def is_disconnected(self) -> bool:
        return self._session.closed


class CallSession:
    """Manages a persistent full-duplex WebSocket Call AI session with live interjection pivoting."""

    def __init__(
        self,
        websocket: WebSocket,
        chat_id: str,
        email: str,
        initial_history: list[dict[str, Any]],
        chat_service: ChatService,
    ) -> None:
        self.websocket = websocket
        self.chat_id = chat_id
        self.email = email
        self.history: list[dict[str, Any]] = list(initial_history)
        self.chat_service = chat_service

        self.provider: str | None = None
        self.ai_name: str = "DAZZ"
        self.client_timezone: str | None = None
        self.client_location: Any | None = None

        self.active_task: asyncio.Task[None] | None = None
        self.active_turn_id: str | None = None
        self.closed = False
        self._send_lock = asyncio.Lock()

    async def send_json(self, payload: dict[str, Any]) -> None:
        if self.closed:
            return
        async with self._send_lock:
            if self.closed:
                return
            try:
                await self.websocket.send_json(payload)
            except Exception:
                self.closed = True

    def configure(self, data: dict[str, Any]) -> None:
        if isinstance(data.get("provider"), str) and data["provider"].strip():
            self.provider = data["provider"].strip()
        if isinstance(data.get("aiName"), str) and data["aiName"].strip():
            self.ai_name = data["aiName"].strip()
        if isinstance(data.get("clientTimezone"), str) and data["clientTimezone"].strip():
            self.client_timezone = data["clientTimezone"].strip()
        if data.get("clientLocation") is not None:
            self.client_location = data["clientLocation"]

    def _persist_messages(self, extra_messages: list[dict[str, Any]]) -> None:
        if SessionLocal is None or not extra_messages:
            return
        try:
            with SessionLocal() as db:
                chat = (
                    db.query(PublicChat)
                    .filter(PublicChat.id == self.chat_id, PublicChat.email == self.email)
                    .with_for_update()
                    .first()
                )
                if chat:
                    chat.messages = [*chat.messages, *extra_messages]
                    db.commit()
        except Exception as err:
            logger.exception("Failed to persist WebSocket call messages for %s: %s", self.chat_id, err)

    async def handle_user_input(
        self,
        text: str,
        turn_id: str,
        is_interjection: bool = False,
        spoken_assistant_text: str = "",
    ) -> None:
        clean_text = text.strip()
        if not clean_text:
            return

        cancelled_turn_id: str | None = None
        if self.active_task and not self.active_task.done():
            cancelled_turn_id = self.active_turn_id
            self.active_task.cancel()
            try:
                await self.active_task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass

        to_persist: list[dict[str, Any]] = []
        if cancelled_turn_id is not None:
            await self.send_json(
                {
                    "type": "pivot",
                    "cancelledTurnId": cancelled_turn_id,
                    "newTurnId": turn_id,
                }
            )
            spoken_clean = spoken_assistant_text.strip()
            if spoken_clean:
                partial_msg = {
                    "id": str(uuid4()),
                    "role": "assistant",
                    "content": f"{spoken_clean} [interrupted]",
                }
                self.history.append(partial_msg)
                to_persist.append(partial_msg)

        user_content = (
            f"[LIVE CALL NOTIFICATION — User spoke while you were talking]: "
            f'User responded: "{clean_text}". '
            "Immediately review this and pivot your answer to their latest request without repeating what you already said."
            if is_interjection
            else clean_text
        )
        user_msg = {
            "id": str(uuid4()),
            "role": "user",
            "content": user_content,
            "attachments": [],
        }
        self.history.append(user_msg)
        to_persist.append(user_msg)
        self._persist_messages(to_persist)

        self.active_turn_id = turn_id
        self.active_task = asyncio.create_task(self._stream_turn(turn_id))

    async def _stream_turn(self, turn_id: str) -> None:
        await self.send_json({"type": "turn_start", "turnId": turn_id})
        current_messages = [
            ChatMessage.model_validate(msg) for msg in self.history[-40:]
        ]
        full_text = ""
        try:
            async for raw_line in self.chat_service.stream_chat_turn(
                request=_WsRequestAdapter(self),  # type: ignore[arg-type]
                chat_id=self.chat_id,
                email=self.email,
                current_messages=current_messages,
                client_timezone=self.client_timezone,
                client_location=self.client_location,
                provider=self.provider,
                ai_name=self.ai_name,
                mode="call",
            ):
                if not raw_line.strip():
                    continue
                event = json.loads(raw_line)
                if isinstance(event.get("token"), str):
                    token = event["token"]
                    full_text += token
                    await self.send_json(
                        {"type": "token", "turnId": turn_id, "token": token}
                    )
                elif isinstance(event.get("error"), str):
                    await self.send_json(
                        {
                            "type": "error",
                            "turnId": turn_id,
                            "message": event["error"],
                            "recoverable": True,
                        }
                    )

            if full_text.strip():
                self.history.append(
                    {
                        "id": str(uuid4()),
                        "role": "assistant",
                        "content": full_text.strip(),
                    }
                )
            await self.send_json(
                {"type": "turn_end", "turnId": turn_id, "fullText": full_text}
            )
        except asyncio.CancelledError:
            raise
        except Exception as err:
            logger.exception("WebSocket call turn %s failed: %s", turn_id, err)
            await self.send_json(
                {
                    "type": "error",
                    "turnId": turn_id,
                    "message": str(err) or "Live call stream failed.",
                    "recoverable": True,
                }
            )

    async def close(self) -> None:
        self.closed = True
        if self.active_task and not self.active_task.done():
            self.active_task.cancel()
            try:
                await self.active_task
            except (asyncio.CancelledError, Exception):
                pass
