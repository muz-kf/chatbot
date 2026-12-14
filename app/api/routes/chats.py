import json
import logging
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from ...core.config import (
    OPENROUTER_API_KEY,
    OPENROUTER_MODEL,
    OPENROUTER_MULTIMODAL_MODEL,
)
from ...core.security import authenticated_email
from ...db.models import PublicChat, User
from ...db.session import SessionLocal, get_db
from ...schemas.chat import (
    ChatCreatedResponse,
    ChatListResponse,
    ChatMessage,
    ChatResponse,
    ChatTurnRequest,
    CreateChatRequest,
)
from ...services.call_session import CallSession
from ...services.chat_service import ChatService, to_openrouter_message
from ..dependencies import get_current_user_email

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/chats", tags=["chats"])
chat_service = ChatService()


@router.get("", response_model=ChatListResponse)
def list_chats(
    email: str = Depends(get_current_user_email),
    db: Session = Depends(get_db),
) -> dict:
    chats = (
        db.query(PublicChat)
        .filter(PublicChat.email == email)
        .order_by(PublicChat.updated_at.desc())
        .all()
    )
    return {
        "chats": [
            {"id": item.id, "title": item.title, "updatedAt": item.updated_at}
            for item in chats
        ]
    }


@router.post("", status_code=201, response_model=ChatCreatedResponse)
def create_chat(
    data: CreateChatRequest,
    email: str = Depends(get_current_user_email),
    db: Session = Depends(get_db),
) -> dict:
    chat = PublicChat(id=str(uuid4()), email=email, title=data.title, messages=[])
    db.add(chat)
    db.commit()
    db.refresh(chat)
    return {
        "chat": {"id": chat.id, "title": chat.title, "updatedAt": chat.updated_at}
    }


@router.get("/{chat_id}", response_model=ChatResponse)
def get_chat(
    chat_id: str,
    email: str = Depends(get_current_user_email),
    db: Session = Depends(get_db),
) -> dict:
    chat = (
        db.query(PublicChat)
        .filter(PublicChat.id == chat_id, PublicChat.email == email)
        .first()
    )
    if not chat:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    return {
        "chat": {
            "id": chat.id,
            "title": chat.title,
            "chats": chat.messages,
            "updatedAt": chat.updated_at,
        }
    }


def _run_chat_turn(
    chat_id: str,
    data: ChatTurnRequest,
    request: Request,
    email: str,
    db: Session,
    mode: str = "chat",
) -> StreamingResponse:
    """Validate, persist user turn, and stream AI response for chat or call mode."""
    if str(data.chatId) != chat_id:
        raise HTTPException(status_code=400, detail="Invalid chat message.")

    user_message = data.message
    uses_attachments = any(
        attachment.data or attachment.frames
        for attachment in user_message.attachments
    )
    provider, base_url, api_key, model = chat_service.get_provider_config(
        requested_provider=data.provider,
        requested_model=data.model,
        uses_attachments=uses_attachments,
    )
    if not api_key:
        key_name = "GROQ_API_KEY" if provider == "groq" else "OPENROUTER_API_KEY"
        raise HTTPException(
            status_code=500,
            detail=f"{key_name} is missing from the server environment.",
        )

    chat = (
        db.query(PublicChat)
        .filter(PublicChat.id == chat_id, PublicChat.email == email)
        .with_for_update()
        .first()
    )
    if not chat:
        raise HTTPException(status_code=404, detail="Conversation not found.")
    history = [*chat.messages, user_message.persistent()]
    chat.messages = history
    db.commit()
    current_messages = [
        ChatMessage.model_validate(message) for message in history[-41:-1]
    ]
    current_messages.append(user_message)
    return StreamingResponse(
        chat_service.stream_chat_turn(
            request=request,
            chat_id=chat_id,
            email=email,
            current_messages=current_messages,
            model=model,
            client_timezone=data.clientTimezone,
            client_location=data.clientLocation,
            provider=provider,
            ai_name=data.aiName,
            mode="call" if mode == "call" else "chat",
        ),
        media_type="application/x-ndjson",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/{chat_id}/turns")
async def create_turn(
    chat_id: str,
    data: ChatTurnRequest,
    request: Request,
    email: str = Depends(get_current_user_email),
    db: Session = Depends(get_db),
):
    return _run_chat_turn(chat_id, data, request, email, db, mode="chat")


@router.post("/{chat_id}/call-turns")
async def create_call_turn(
    chat_id: str,
    data: ChatTurnRequest,
    request: Request,
    email: str = Depends(get_current_user_email),
    db: Session = Depends(get_db),
):
    return _run_chat_turn(chat_id, data, request, email, db, mode="call")


@router.websocket("/{chat_id}/call-ws")
async def call_websocket(
    websocket: WebSocket,
    chat_id: str,
    db: Session = Depends(get_db),
):
    email = authenticated_email(websocket)  # type: ignore[arg-type]
    if email is None or db.get(User, email) is None:
        await websocket.close(code=4401, reason="Sign-in required.")
        return

    chat = (
        db.query(PublicChat)
        .filter(PublicChat.id == chat_id, PublicChat.email == email)
        .first()
    )
    if not chat:
        await websocket.close(code=4404, reason="Conversation not found.")
        return

    await websocket.accept()
    session = CallSession(
        websocket=websocket,
        chat_id=chat_id,
        email=email,
        initial_history=list(chat.messages or []),
        chat_service=chat_service,
    )
    await session.send_json({"type": "ready", "chatId": chat_id})

    try:
        while True:
            payload = await websocket.receive_json()
            if not isinstance(payload, dict):
                continue
            msg_type = payload.get("type")
            if msg_type == "session_init":
                session.configure(payload)
            elif msg_type in ("user_speech", "user_interjection"):
                text = str(payload.get("text") or "").strip()
                turn_id = str(payload.get("turnId") or uuid4())
                spoken_text = str(payload.get("spokenAssistantText") or "")
                await session.handle_user_input(
                    text=text,
                    turn_id=turn_id,
                    is_interjection=(msg_type == "user_interjection"),
                    spoken_assistant_text=spoken_text,
                )
            elif msg_type == "end_call":
                break
    except WebSocketDisconnect:
        pass
    finally:
        await session.close()
