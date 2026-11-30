"""Account text models use Huanggua's shared Messages API, without brand filters.

Keep the SDK's text, images and tool exchanges in their native format.
The gateway adapts the wire protocol for each model; generation is never retried.
"""
import hmac
import json
import logging
import re
from contextlib import AsyncExitStack

import anyio
import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

router = APIRouter()
UPSTREAM = "https://huanggua.my/v1/messages"

_THINKING_FIELDS = {"thinking": "signature", "redacted_thinking": "data"}


async def stored_replay_blocks(project_name, session_id):
    from lib.agent.agent_session_store import make_project_key
    from lib.db.engine import async_session_factory
    from lib.project.project_manager import get_project_manager
    from sqlalchemy import text

    project_key = make_project_key(get_project_manager().get_project_path(project_name))
    # Rewriting a failed input forks just before the error. Follow the SDK
    # lineage so its recovery also works after an edit or a desktop restart.
    # Healthy forks have no rejection and keep all of their signed history.
    query = text("""
        WITH RECURSIVE lineage(id) AS (
            SELECT sdk_session_id FROM agent_sessions
            WHERE project_name = :name AND sdk_session_id = :session
            UNION
            SELECT s.fork_parent_session_id FROM agent_sessions s JOIN lineage ON s.sdk_session_id = lineage.id
            WHERE s.project_name = :name AND s.fork_parent_session_id IS NOT NULL
        ), rejection AS (
            SELECT e.session_id, max(e.seq) AS seq
            FROM lineage JOIN agent_session_entries e ON e.session_id = lineage.id
            WHERE e.project_key = :project AND e.subpath = '' AND e.entry_type = 'assistant'
              AND json_extract(payload, '$.isApiErrorMessage') = 1
              AND json_extract(payload, '$.message.model') = '<synthetic>'
              AND instr(lower(json_extract(payload, '$.message.content[0].text')),
                        'invalid `signature` in `thinking` block') > 0
            GROUP BY e.session_id
        )
        SELECT json_extract(block.value, '$.type'), coalesce(CASE json_extract(block.value, '$.type')
                   WHEN 'thinking' THEN json_extract(block.value, '$.signature')
                   WHEN 'redacted_thinking' THEN json_extract(block.value, '$.data')
               END, '')
        FROM rejection JOIN agent_session_entries e ON e.session_id = rejection.session_id AND e.seq < rejection.seq
        JOIN json_each(e.payload, '$.message.content') AS block
        WHERE e.project_key = :project AND e.subpath = '' AND e.entry_type = 'assistant'
          AND block.type = 'object' AND json_extract(block.value, '$.type') IN ('thinking', 'redacted_thinking')
    """)
    async with async_session_factory() as session:
        rows = await session.execute(query, {"project": project_key, "name": project_name, "session": session_id})
        return set(rows.tuples())


def thinking_id(block):
    kind = block.get("type") if isinstance(block, dict) else None
    if isinstance(kind, str) and kind in _THINKING_FIELDS:
        value = block.get(_THINKING_FIELDS[kind]) or ""
        if isinstance(value, str):
            return kind, value
    return None


async def recover_history(messages, project_name, session_id):
    if not session_id:
        return messages
    # A tool result can share a user message with text/images. Its assistant
    # thinking is still part of the active tool round, even across system notices.
    boundary = 0
    pending_tools = set()
    for index, message in enumerate(messages):
        if not isinstance(message, dict):
            return messages
        content = message.get("content")
        blocks = content if isinstance(content, list) else []
        if message.get("role") == "assistant":
            pending_tools.update(b["id"] for b in blocks if isinstance(b, dict)
                                 and b.get("type") == "tool_use" and isinstance(b.get("id"), str))
        elif message.get("role") == "user":
            results = [b.get("tool_use_id") for b in blocks if isinstance(b, dict) and b.get("type") == "tool_result"]
            if results:
                pending_tools.difference_update(r for r in results if isinstance(r, str))
            elif content and not pending_tools:
                boundary = index

    recovered = []
    stored = None
    for message in messages[:boundary]:
        content = message.get("content")
        if message.get("role") == "assistant" and isinstance(content, list) and any(map(thinking_id, content)):
            if stored is None:
                stored = await stored_replay_blocks(project_name, session_id)
                if not stored:
                    return messages
            kept = [block for block in content if thinking_id(block) not in stored]
            if not kept:
                continue
            message = {**message, "content": kept}
        recovered.append(message)
    return recovered + messages[boundary:] if stored else messages


def messages_request(body):
    # Claude Code adds provider-hosted context management and beta fields.
    # Short-drama tools execute locally: send the common Messages contract,
    # as the previous Responses adapter did, rather than requesting hosted tools.
    payload = {key: body[key] for key in (
        "model", "messages", "max_tokens", "stream", "system", "tool_choice",
        "temperature", "top_p", "top_k", "stop_sequences",
    ) if key in body}
    if "tools" in body:
        payload["tools"] = []
        for tool in body["tools"]:
            if not isinstance(tool, dict) or not isinstance(tool.get("input_schema"), dict) or not tool.get("name"):
                raise ValueError("unsupported hosted tool")
            payload["tools"].append({key: tool[key] for key in ("name", "description", "input_schema") if key in tool})
    return payload


async def project_agent_model(project_name):
    from server.agent_runtime import huanggua_model as engine

    provider_id, model_id = await engine.ConfigResolver(engine.async_session_factory).agent_text_backend(project_name)
    if not engine.is_custom_provider(provider_id):
        raise ValueError("请在项目设置中选择黄瓜 AI 文本模型。")
    async with engine.async_session_factory() as session:
        repo = engine.CustomProviderRepository(session)
        provider = await repo.get_provider(engine.parse_provider_id(provider_id))
        model = await repo.get_model_by_ids(engine.parse_provider_id(provider_id), model_id)
        if provider is None or provider.base_url.rstrip("/") != "https://huanggua.my" or not provider.api_key:
            raise ValueError("项目文本服务不可用，请刷新黄瓜 AI 模型列表。")
        if model is None or not model.is_enabled or model.endpoint != "anthropic-messages":
            raise ValueError("项目文本模型不可用，请刷新列表后重新选择。")
        return engine.ProjectAgentModel(model=model.model_id, api_key=provider.api_key)


def install_text_gateway():
    from server.agent_runtime import huanggua_model
    # The SDK environment and the HTTP bridge must resolve the same project model.
    huanggua_model.project_agent_model = project_agent_model


def error(message, status, *, headers=None):
    return JSONResponse({"type": "error", "error": {"type": "api_error", "message": message}},
                        status_code=status, headers=headers)


def stream_error(message):
    return "event: error\ndata: " + json.dumps({"type": "error", "error": {"type": "api_error", "message": message}}) + "\n\n"


@router.post("/v1/messages")
@router.post("/projects/{project_name}/v1/messages")
async def messages(request: Request, project_name: str | None = None):
    if not request.client or request.client.host not in {"127.0.0.1", "::1"} or request.headers.get("origin"):
        return error("本地文本服务不接受此来源的请求。", 403)
    key = request.headers.get("x-api-key") or request.headers.get("authorization", "").removeprefix("Bearer ")
    if not key:
        return error("缺少文本服务凭据。", 401)
    try:
        body = await request.json()
        if not isinstance(body, dict) or not isinstance(body.get("messages"), list):
            return error("文本请求格式无效。", 400)
        body = messages_request(body)
        if project_name is not None:
            selected = await project_agent_model(project_name)
            if not hmac.compare_digest(key, selected.api_key):
                return error("项目凭据已更新，请重新连接 Agent。", 401)
            body["model"] = selected.model
            body["messages"] = await recover_history(body["messages"], project_name,
                                                     request.headers.get("x-claude-code-session-id"))
        if not isinstance(body.get("model"), str) or not body["model"]:
            return error("请选择文本模型。", 400)
        identity = f"Runtime API model selection: {body['model']}. Report this API identifier when asked. The provider's underlying implementation is not independently verified."
        system = body.get("system", "")
        if isinstance(system, str):
            body["system"] = system + "\n\n" + identity
        elif isinstance(system, list):
            body["system"] = [*system, {"type": "text", "text": identity}]
        else:
            return error("文本请求格式无效。", 400)
    except (ValueError, KeyError, TypeError):
        return error("项目文本配置不可用，请刷新模型列表后重试。", 400)

    return TextRelayResponse(body, key)


class TextRelayResponse(Response):
    def __init__(self, payload, key):
        super().__init__()
        self.payload = payload
        self.key = key

    async def __call__(self, scope, receive, send):
        async with AsyncExitStack() as resources:
            client = await resources.enter_async_context(httpx.AsyncClient(timeout=None, trust_env=False, follow_redirects=False))
            async with anyio.create_task_group() as exchange:
                async def forward():
                    reply = await platform_response(client, resources, self.payload, self.key)
                    try:
                        if isinstance(reply, StreamingResponse):
                            await reply.stream_response(send)
                        else:
                            await reply(scope, receive, send)
                    except OSError:
                        # ASGI may report a closed SDK socket on write before delivering http.disconnect.
                        pass
                    finally:
                        exchange.cancel_scope.cancel()

                exchange.start_soon(forward)
                # The route has consumed the request body. Watch the SDK from dispatch
                # through the last response byte, including while platform headers are pending.
                while (await receive())["type"] != "http.disconnect":
                    continue
                exchange.cancel_scope.cancel()
        if self.background is not None:
            await self.background()


async def platform_response(client, resources, body, key):
    try:
        response = await client.send(client.build_request("POST", UPSTREAM, json=body, headers={
            "x-api-key": key, "anthropic-version": "2023-06-01", "User-Agent": "HuangGuaAI-Studio/1.0",
        }), stream=bool(body.get("stream")))
    except httpx.HTTPError:
        return error("文本服务连接中断，原请求状态未确认，请核对后重试。", 502,
                     headers={"X-Should-Retry": "false"})
    resources.push_async_callback(response.aclose)
    receipt = response.headers.get("X-Smart-Request-Id", "")
    if not re.fullmatch(r"sr_[0-9a-f]{48}", receipt):
        receipt = ""
    receipt_headers = {"X-Smart-Request-Id": receipt} if receipt else {}
    receipt_note = f" 原请求回执 {receipt}。" if receipt else ""
    if not response.is_success:
        status = response.status_code if response.is_error else 502
        logging.getLogger(__name__).warning("Text request rejected: HTTP %s, fields=%s, tool_count=%s", status, sorted(body), len(body.get("tools", [])))
        headers = receipt_headers
        retry = response.headers.get("X-Should-Retry")
        # A proxy can send a 5xx without knowing whether the platform accepted
        # the POST. Replay only when the platform explicitly permits it.
        if status == 409 or ((receipt or status >= 500) and retry != "true"):
            retry = "false"
        if retry in {"true", "false"}:
            headers["X-Should-Retry"] = retry
        retry_after = response.headers.get("Retry-After", "")
        if retry == "true" and retry_after and retry_after.isascii():
            headers["Retry-After"] = retry_after
        detail = ""
        try:
            await response.aread()
            value = response.json().get("error", {}).get("message", "")
            if isinstance(value, str):
                detail = re.sub(r"sk-[A-Za-z0-9._-]+", "[REDACTED]", value.replace(key, "[REDACTED]"))[:400]
        except (ValueError, AttributeError, httpx.HTTPError):
            pass
        message = f"黄瓜 AI 文本服务返回 HTTP {status}。" + (f" {detail}" if detail else "")
        return error(message + receipt_note, status, headers=headers)
    if not body.get("stream"):
        try:
            raw = response.json()
            if raw.get("type") != "message" or not isinstance(raw.get("content"), list):
                return error("文本服务返回格式无效。", 502)
            return JSONResponse(raw)
        except (ValueError, AttributeError):
            return error("文本服务返回格式无效。", 502)

    async def events():
        frame = []
        try:
            async for line in response.aiter_lines():
                if line:
                    frame.append(line)
                    continue
                data = "\n".join(part[5:].lstrip(" ") for part in frame if part.startswith("data:"))
                event = json.loads(data) if data else {}
                terminal = event.get("type") in {"message_stop", "error"}
                yield ("\n".join(frame) + "\n\n").replace(key, "[REDACTED]")
                frame.clear()
                if terminal:
                    return
            yield stream_error("文本流提前中断，请核对结果后重试。" + receipt_note)
        except (httpx.HTTPError, ValueError, AttributeError):
            yield stream_error("文本流中断，请核对结果后重试。" + receipt_note)

    return StreamingResponse(events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", **receipt_headers})
