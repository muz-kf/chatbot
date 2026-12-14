import json
import logging
import re
from typing import Any, AsyncGenerator, Literal
from uuid import uuid4

from fastapi import Request
from openai import AsyncOpenAI

from ..core import config
from ..core.time_utils import get_system_datetime_context
from ..db.models import PublicChat
from ..db.session import SessionLocal
from ..schemas.chat import ChatMessage
from .tools import tool_registry

logger = logging.getLogger(__name__)


def to_openrouter_message(message: ChatMessage) -> dict[str, Any]:
    """Convert ChatMessage schema to OpenRouter / OpenAI message structure."""
    if message.role == "assistant":
        return {"role": "assistant", "content": message.content}

    text_parts = [message.content.strip()] if message.content.strip() else []
    content: list[dict[str, Any]] = []
    for attachment in message.attachments:
        text_parts.append(f"Attached file: {attachment.name} ({attachment.mimeType}).")
        if attachment.transcript:
            text_parts.append(f"Voice transcript: {attachment.transcript}")
        if attachment.text:
            text_parts.append(f"Extracted text from {attachment.name}:\n{attachment.text}")
        if (
            attachment.mimeType.startswith(("image/", "audio/", "video/"))
            and not attachment.data
            and not attachment.frames
        ):
            text_parts.append(
                f"The media content of {attachment.name} is not included in this turn."
            )
    content.append({"type": "text", "text": "\n\n".join(text_parts)})
    for attachment in message.attachments:
        if attachment.data and attachment.mimeType.startswith("image/"):
            content.append(
                {
                    "type": "image_url",
                    "image_url": {
                        "url": f"data:{attachment.mimeType};base64,{attachment.data}"
                    },
                }
            )
        if attachment.data and attachment.format:
            content.append(
                {
                    "type": "input_audio",
                    "input_audio": {
                        "data": attachment.data,
                        "format": attachment.format,
                    },
                }
            )
        for index, frame in enumerate(attachment.frames, start=1):
            content.extend(
                [
                    {
                        "type": "text",
                        "text": f"Video frame {index} from {attachment.name}:",
                    },
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/jpeg;base64,{frame}"},
                    },
                ]
            )
    return {"role": "user", "content": content}


def parse_text_tool_call(content: str) -> tuple[str, dict[str, Any]] | None:
    """Parse JSON or markdown-wrapped tool calls emitted as text by some free LLM models."""
    if not content:
        return None

    # Pattern 1: ```tool_call ... ``` or ```json ... ```
    match = re.search(r"```(?:tool_call|json)?\s*(\{.*?\})\s*```", content, re.DOTALL)
    candidate_strs = [match.group(1)] if match else []

    # Pattern 2: Raw JSON object with "tool" or "function" or "name"
    if not candidate_strs:
        match_raw = re.search(r"\{[^{}]*(?:tool|function|name)[^{}]*\}", content, re.DOTALL)
        if match_raw:
            candidate_strs.append(match_raw.group(0))

    for candidate in candidate_strs:
        try:
            data = json.loads(candidate)
            name = data.get("tool") or data.get("function") or data.get("name")
            args = data.get("arguments") or data.get("parameters") or {}
            if name and isinstance(name, str) and tool_registry.get(name):
                if isinstance(args, str):
                    try:
                        args = json.loads(args)
                    except Exception:
                        args = {}
                return name, args if isinstance(args, dict) else {}
        except Exception:
            continue

    return None


class ChatService:
    """Service to orchestrate chat turns, tool calling execution loop, and response streaming."""

    def __init__(self, api_key: str | None = None) -> None:
        self.api_key = api_key or config.OPENROUTER_API_KEY
        self.base_url = "https://openrouter.ai/api/v1"

    def get_provider_config(
        self,
        requested_provider: str | None = None,
        requested_model: str | None = None,
        uses_attachments: bool = False,
    ) -> tuple[str, str, str, str]:
        """Return (provider_name, base_url, api_key, resolved_model)."""
        active_provider = (requested_provider or config.AI_PROVIDER or "auto").strip().lower()
        if active_provider == "auto":
            active_provider = "groq" if config.GROQ_API_KEY else "openrouter"

        if active_provider == "groq":
            default_model = (
                config.GROQ_MULTIMODAL_MODEL if uses_attachments else config.GROQ_MODEL
            )
            return (
                "groq",
                config.GROQ_BASE_URL,
                config.GROQ_API_KEY,
                requested_model or default_model,
            )

        default_model = (
            config.OPENROUTER_MULTIMODAL_MODEL if uses_attachments else config.OPENROUTER_MODEL
        )
        return (
            "openrouter",
            self.base_url,
            self.api_key or config.OPENROUTER_API_KEY,
            requested_model or default_model,
        )

    def build_system_prompt(
        self,
        client_timezone: str | None = None,
        client_location: Any | None = None,
        ai_name: str | None = None,
        mode: Literal["chat", "call"] = "chat",
    ) -> str:
        """Inject current system date, time, weekday, timezone, live location, custom AI persona, and tool instructions into system prompt."""
        name = (ai_name or "DAZZ").strip() or "DAZZ"
        tz_to_use = client_timezone or config.DEFAULT_TIMEZONE or None
        time_context = get_system_datetime_context(tz_to_use)
        tools = tool_registry.get_all()
        tool_descriptions = "\n".join(
            f"- `{t.name}`: {t.description}" for t in tools
        )

        location_context = ""
        if client_location:
            lat = getattr(client_location, "latitude", None) or (
                client_location.get("latitude") if isinstance(client_location, dict) else None
            )
            lon = getattr(client_location, "longitude", None) or (
                client_location.get("longitude") if isinstance(client_location, dict) else None
            )
            if lat is not None and lon is not None:
                location_context = (
                    f"User's Live Location:\n"
                    f"- Coordinates: Latitude {lat:.5f}, Longitude {lon:.5f}\n"
                    f"- The user has shared their live device GPS location with {name}. You know their exact current position.\n"
                    f"- Use these coordinates when the user asks 'where am I?', requests weather for their current area, "
                    f"or requests directions/routes/traffic from 'here' or 'my location' without asking them for their location.\n\n"
                )

        if mode == "call":
            return (
                f"You are {name}, speaking with the user on a live voice call—like a real, warm, perceptive human friend.\n\n"
                f"{time_context}\n\n"
                f"{location_context}"
                "You have access to real-time tools:\n"
                f"{tool_descriptions}\n\n"
                "Live Call Guidelines:\n"
                "1. Speak naturally like a real human on a phone call: use contractions, natural rhythm, brief acknowledgements, and direct answers.\n"
                "2. Keep responses concise and spoken—usually 1 to 3 short sentences—unless the user explicitly asks for a deeper explanation.\n"
                "3. NEVER use markdown formatting, bullet lists, numbered lists, headers, code blocks, emojis, asterisks, or raw URLs/HTML/iframes, because your words are read aloud verbatim.\n"
                "4. When answering questions about current weather, news, live facts, or routes, call the appropriate tool silently and summarize the answer in plain spoken language.\n"
                "5. If current date or time is asked, answer naturally using the system date and time provided above.\n"
                "6. If a tool fails, never mention technical errors—respond naturally and helpfully like a human would.\n"
                f"7. Identity: Your name is {name}. If the user asks you to call them a specific name or adopt a new name for yourself, accept it naturally in conversation."
            )

        return (
            f"You are a helpful, accurate personal AI assistant named {name}.\n\n"
            f"{time_context}\n\n"
            f"{location_context}"
            "You have access to real-time tools:\n"
            f"{tool_descriptions}\n\n"
            "Guidelines:\n"
            "1. When answering questions regarding current weather, temperature, or forecasts, call `get_weather`. If the user asks for weather 'here' or 'my area', use 'current_location'.\n"
            "2. When answering questions regarding current news, events after your training cutoff, live facts, or searching the web, call `web_search`.\n"
            "3. Only call `get_route_or_map` when the user explicitly asks for driving directions, navigation, routes, travel duration/distance between places, traffic, or an interactive map visualizer. DO NOT call `get_route_or_map` for general conversational text, recommendations, cultural inquiries, or general questions that merely mention a city or location.\n"
            "4. If current date or time is asked, use the system date and time provided above.\n"
            "5. If a tool returns an error or coordinates cannot be resolved, NEVER output a raw error message to the user. Instead, respond helpfully and conversationally using your general knowledge, or politely ask for clarification if necessary.\n"
            "6. Always synthesize tool outputs into a clear, natural-language response for the user. When a route or location map is returned, include the interactive map iframe directly (e.g. `<iframe src=\"<map_embed_url>\" width=\"100%\" height=\"350\"></iframe>`) along with the full-screen route link.\n"
            f"7. Identity: Your default name is {name}. If the user asks you to call them a specific name (e.g. 'call me Alex'), acknowledge and address them by that name. If the user tells you to call yourself something or adopt a new name (e.g. 'call yourself Jarvis', 'your name is Jarvis'), happily accept that name as your persona."
        )

    async def stream_chat_turn(
        self,
        request: Request,
        chat_id: str,
        email: str,
        current_messages: list[ChatMessage],
        model: str | None = None,
        client_timezone: str | None = None,
        client_location: Any | None = None,
        provider: str | None = None,
        ai_name: str | None = None,
        mode: Literal["chat", "call"] = "chat",
    ) -> AsyncGenerator[str, None]:
        """Execute chat turn with multi-turn tool calling loop and stream NDJSON response to client."""
        uses_attachments = any(
            attachment.data or attachment.frames
            for message in current_messages
            for attachment in message.attachments
        )
        active_provider, base_url, api_key, resolved_model = self.get_provider_config(
            requested_provider=provider,
            requested_model=model,
            uses_attachments=uses_attachments,
        )

        name = (ai_name or "DAZZ").strip() or "DAZZ"
        headers: dict[str, str] = {}
        if active_provider == "openrouter":
            headers = {
                "HTTP-Referer": "http://localhost:5173",
                "X-Title": name,
            }

        client = AsyncOpenAI(
            base_url=base_url,
            api_key=api_key,
            default_headers=headers if headers else None,
        )
        assistant_content = ""
        saved_to_db = False

        def persist_assistant_message(content: str) -> None:
            nonlocal saved_to_db
            clean_content = content.strip() if content else ""
            if saved_to_db or not clean_content:
                return
            if SessionLocal is None:
                return
            try:
                with SessionLocal() as stream_db:
                    latest = (
                        stream_db.query(PublicChat)
                        .filter(
                            PublicChat.id == chat_id,
                            PublicChat.email == email,
                        )
                        .with_for_update()
                        .first()
                    )
                    if latest:
                        latest.messages = [
                            *latest.messages,
                            {
                                "id": str(uuid4()),
                                "role": "assistant",
                                "content": clean_content,
                            },
                        ]
                        stream_db.commit()
                        saved_to_db = True
                        logger.info("Successfully persisted assistant response for chat %s (%d chars)", chat_id, len(clean_content))
            except Exception as db_err:
                logger.exception("Failed to persist assistant response to DB for chat %s: %s", chat_id, db_err)

        try:
            system_prompt = self.build_system_prompt(client_timezone, client_location, ai_name=name, mode=mode)
            formatted_history = [to_openrouter_message(msg) for msg in current_messages]
            if mode == "call":
                merged_history: list[dict[str, Any]] = []
                for entry in formatted_history:
                    if merged_history and entry.get("role") == "user" and merged_history[-1].get("role") == "user":
                        prev_content = merged_history[-1].get("content")
                        curr_content = entry.get("content")
                        if isinstance(prev_content, str) and isinstance(curr_content, str):
                            merged_history[-1]["content"] = (
                                f"{prev_content}\n[User interrupted/clarified]: {curr_content}"
                            )
                        elif isinstance(prev_content, list) and isinstance(curr_content, list):
                            merged_parts = [
                                *prev_content,
                                {"type": "text", "text": "\n[User interrupted/clarified]:"},
                                *curr_content,
                            ]
                            merged_history[-1]["content"] = merged_parts
                        else:
                            merged_history.append(entry)
                    else:
                        merged_history.append(entry)
                formatted_history = merged_history

            messages: list[dict[str, Any]] = [
                {"role": "system", "content": system_prompt},
                *formatted_history,
            ]

            tools = tool_registry.to_openai_tools()
            max_turns = 5
            turn = 0
            supports_native_tools = True

            while turn < max_turns:
                turn += 1
                disconnected = await request.is_disconnected()

                tool_calls_acc: dict[int, dict[str, str]] = {}
                text_acc = ""

                try:
                    stream = await client.chat.completions.create(
                        model=resolved_model,
                        messages=messages,
                        tools=tools if (supports_native_tools and tools) else None,
                        tool_choice="auto" if (supports_native_tools and tools) else None,
                        stream=True,
                    )
                except Exception as exc:
                    exc_str = str(exc).lower()
                    provider_name = "Groq" if active_provider == "groq" else "OpenRouter"
                    key_name = "GROQ_API_KEY" if active_provider == "groq" else "OPENROUTER_API_KEY"
                    if "429" in exc_str or "rate limit" in exc_str:
                        logger.warning("%s rate limit 429 encountered: %s", provider_name, exc)
                        if not disconnected:
                            yield json.dumps({
                                "error": f"{provider_name} rate limit reached. Please wait a few seconds and try again."
                            }) + "\n"
                        return
                    if "401" in exc_str or "auth" in exc_str or "invalid token" in exc_str:
                        logger.error("%s auth error: %s", provider_name, exc)
                        if not disconnected:
                            yield json.dumps({
                                "error": f"{provider_name} authentication failed. Please verify your {key_name}."
                            }) + "\n"
                        return
                    # If model fails on tools parameter (400 or unsupported), fall back to non-tool call
                    if "tool" in exc_str or "unsupported" in exc_str or "400" in exc_str:
                        logger.warning("Model '%s' does not support native tools (%s). Switching to fallback.", resolved_model, exc)
                        supports_native_tools = False
                        continue
                    raise

                if hasattr(stream, "choices") and stream.choices:
                    # Non-streaming response (e.g. unit test mock)
                    choice = stream.choices[0]
                    msg = choice.message
                    if getattr(msg, "tool_calls", None):
                        for idx, tc in enumerate(msg.tool_calls):
                            tool_calls_acc[idx] = {
                                "id": tc.id or "",
                                "name": tc.function.name or "",
                                "arguments": tc.function.arguments or "",
                            }
                    if getattr(msg, "content", None):
                        text_acc = msg.content
                        if not tool_calls_acc:
                            assistant_content = text_acc
                            if not disconnected:
                                yield json.dumps({"token": text_acc}) + "\n"
                else:
                    # Streaming chunks from AsyncStream
                    async for chunk in stream:
                        disconnected = await request.is_disconnected()
                        if not chunk.choices:
                            continue
                        delta = chunk.choices[0].delta
                        if not delta:
                            continue

                        # Handle native tool calls in stream chunks
                        if getattr(delta, "tool_calls", None):
                            for tc in delta.tool_calls:
                                idx = getattr(tc, "index", 0)
                                fn = getattr(tc, "function", None)
                                fn_name = getattr(fn, "name", "") or ""
                                fn_args = getattr(fn, "arguments", "") or ""
                                tc_id = getattr(tc, "id", "") or ""
                                if idx not in tool_calls_acc:
                                    tool_calls_acc[idx] = {
                                        "id": tc_id,
                                        "name": fn_name,
                                        "arguments": fn_args,
                                    }
                                else:
                                    if tc_id:
                                        tool_calls_acc[idx]["id"] += tc_id
                                    if fn_name:
                                        tool_calls_acc[idx]["name"] += fn_name
                                    if fn_args:
                                        tool_calls_acc[idx]["arguments"] += fn_args

                        # Handle text content in stream chunks
                        content = getattr(delta, "content", None)
                        if content:
                            text_acc += content
                            # Stream live token to UI if no tool calls detected
                            if not tool_calls_acc:
                                assistant_content += content
                                if not disconnected:
                                    try:
                                        yield json.dumps({"token": content}) + "\n"
                                    except Exception:
                                        pass

                # If native tool calls were received, execute them and continue to next turn
                if tool_calls_acc:
                    tool_call_dicts = [
                        {
                            "id": tc["id"] or str(uuid4()),
                            "type": "function",
                            "function": {
                                "name": tc["name"],
                                "arguments": tc["arguments"],
                            },
                        }
                        for tc in tool_calls_acc.values()
                    ]
                    messages.append({
                        "role": "assistant",
                        "content": text_acc or "",
                        "tool_calls": tool_call_dicts,
                    })

                    # Execute all tools with live client context
                    for tc in tool_calls_acc.values():
                        func_name = tc["name"]
                        func_args = tc["arguments"]
                        logger.info("Executing tool '%s' with args: %s", func_name, func_args)
                        tool_output = await tool_registry.execute_tool(
                            func_name,
                            func_args,
                            client_location=client_location,
                        )
                        messages.append({
                            "role": "tool",
                            "tool_call_id": tc["id"],
                            "content": json.dumps(tool_output),
                        })

                    # Reset assistant_content in case any partial text was buffered before tool call
                    assistant_content = ""
                    continue

                # Check if model produced a text-formatted tool call (fallback format)
                parsed = parse_text_tool_call(text_acc)
                if parsed:
                    tool_name, tool_args = parsed
                    logger.info("Executing text-parsed tool '%s' with args: %s", tool_name, tool_args)
                    tool_output = await tool_registry.execute_tool(
                        tool_name,
                        tool_args,
                        client_location=client_location,
                    )
                    messages.append({"role": "assistant", "content": text_acc})
                    messages.append({
                        "role": "user",
                        "content": (
                            f"[Tool Result for '{tool_name}']:\n{json.dumps(tool_output)}\n\n"
                            "Please answer my original question using this information."
                        ),
                    })
                    assistant_content = ""
                    continue

                # Generation is complete and already streamed to the frontend
                break

            # Save the final assistant response to the database
            persist_assistant_message(assistant_content)

            if not await request.is_disconnected():
                yield json.dumps({"done": True}) + "\n"

        except Exception as e:
            logger.exception("Chat turn processing failed: %s", e)
            provider_name = "Groq" if active_provider == "groq" else "OpenRouter"
            key_name = "GROQ_API_KEY" if active_provider == "groq" else "OPENROUTER_API_KEY"
            error_text = "The assistant could not complete this response. Please try again."
            e_str = str(e).lower()
            if "429" in e_str or "rate limit" in e_str:
                error_text = f"Rate limit reached from {provider_name}. Please wait a moment before trying again."
            elif "401" in e_str or "auth" in e_str or "invalid token" in e_str:
                error_text = f"{provider_name} authentication failed. Please verify the {key_name}."
            elif "timeout" in e_str or "timed out" in e_str:
                error_text = f"Request timed out while waiting for a response from {provider_name}. Please try again."

            try:
                yield json.dumps({"error": error_text}) + "\n"
            except Exception:
                pass

        finally:
            persist_assistant_message(assistant_content)
            await client.close()

