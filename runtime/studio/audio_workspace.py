"""Optional Huanggua audio service. The renderer receives catalog and order data only."""
from __future__ import annotations

from decimal import Decimal, InvalidOperation

import httpx

ORIGIN = "https://huanggua.my"
ACTIONS = {"audio_catalog", "audio_model_preference", "audio_narration_units", "audio_preview", "audio_orders",
           "audio_confirm", "audio_place", "audio_batch_confirm", "audio_batch_decline"}


async def negotiate(remote, service, valid_key):
    if (not isinstance(service, dict) or service.get("status") != "connected"
            or service.get("base_url") != ORIGIN or not valid_key("audio", service.get("api_key"))
            or not isinstance(service.get("models"), list) or not isinstance(service.get("catalog"), list)):
        return None
    allowed = {item for item in service["models"] if isinstance(item, str)}
    catalog = []
    for row in service["catalog"]:
        if not isinstance(row, dict) or not isinstance(row.get("id"), str) or row["id"] not in allowed:
            continue
        kind = row.get("kind")
        if (kind not in ("music", "speech") or row.get("currency") != "CNY"
                or row.get("unit") != ("request" if kind == "music" else "second")
                or type(row.get("unit_quota")) is not int or row["unit_quota"] <= 0):
            continue
        try:
            price = Decimal(str(row["unit_price"]))
        except (KeyError, ValueError, InvalidOperation):
            continue
        if not price.is_finite() or price <= 0:
            continue
        # Only public display fields leave the Python process.
        public = {key: row[key] for key in ("id", "kind", "unit", "currency", "unit_quota")}
        public.update(unit_price=str(price), default=row.get("default") is True,
                      display_name=row.get("display_name") if isinstance(row.get("display_name"), str) else row["id"])
        if isinstance(row.get("voices"), list):
            public["voices"] = [voice for voice in row["voices"] if isinstance(voice, str) and voice]
        catalog.append(public)
    # Keep the original credential available for receipts even when new orders are disabled.
    try:
        response = await remote.get(ORIGIN + "/v1/media/submissions/capabilities",
                                    headers={"Authorization": "Bearer " + service["api_key"]}, follow_redirects=False)
        response.raise_for_status()
        enabled = response.json().get("audio_generation_v1") is True
    except (httpx.HTTPError, ValueError, AttributeError):
        enabled = False
    return {"base_url": ORIGIN, "api_key": service["api_key"], "catalog": catalog if enabled else []}


async def workspace(engine, manager, name, body, session, assistant, *, batches=None):
    action = body["action"]
    if action == "audio_catalog":
        return await engine.audio_catalog(manager, name)
    if action == "audio_model_preference":
        data = body.get("data")
        if not isinstance(data, dict) or set(data) != {"kind", "model"} or data["kind"] not in ("speech", "music"):
            raise ValueError("studio_invalid_request")
        model = data["model"]
        if model is not None and (not isinstance(model, str) or not 0 < len(model) <= 256
                                  or model.strip() != model or not model.isprintable()):
            raise ValueError("studio_invalid_request")
        return await engine.set_audio_model_preference(manager, name, data["kind"], model)
    episode = body["_episode"]
    if not isinstance(episode, int) or episode < 1:
        if action == "audio_orders":
            return {"orders": []}
        raise ValueError("studio_script_required")
    if action == "audio_narration_units":
        return await engine.narration_units(manager, name, episode)
    expected = (body.get("data") or {}).get("origin_session", body.get("id") if action == "audio_orders" else None)
    if expected and expected != session:
        raise ValueError("studio_invalid_session")
    if session:
        meta = await assistant.get_session(session)
        if not meta or meta.project_name != name or (meta.superseded_by and action != "audio_orders"):
            raise ValueError("studio_invalid_session")
    if action in {"audio_batch_confirm", "audio_batch_decline"}:
        data = body.get("data") or {}
        if not session or expected != session:
            raise ValueError("studio_invalid_session")
        if set(data) != {"origin_session"} or not isinstance(body.get("id"), str) or not body["id"]:
            raise ValueError("studio_invalid_request")
        if action == "audio_batch_decline":
            return await batches.audio_batch_decline(manager, name, body["id"], session_id=session)
        return await batches.audio_batch_confirm(manager, name, body["id"], session_id=session)
    if action == "audio_preview":
        payload = dict(body.get("data") or {})
        payload.pop("origin_session", None)
        payload.update(episode=episode, session_id=session)
        return await engine.audio_preview(manager, name, payload)
    # Chat sees only its own proposals. An unbound edit-room draft remains accessible
    # from the timeline even after the first conversation is created.
    chat_history = action == "audio_orders" and expected
    visible_sessions = (session,) if chat_history else (session, None)
    orders = await engine.audio_orders(manager, name, episode=episode, allowed_sessions=visible_sessions,
                                      order_id=None if action == "audio_orders" else body.get("id"))
    scoped = [row for row in orders["orders"] if row.get("episode") == episode and row.get("session_id") in visible_sessions]
    if action == "audio_orders":
        if chat_history:
            # A chat can own one production batch spanning more than its opening episode.
            result = await batches.audio_batches(manager, name, session_id=session, refresh=not meta.superseded_by)
            return {"orders": scoped, "batches": result["batches"]}
        return {"orders": scoped}
    order_id = body.get("id")
    if not any(order["id"] == order_id for order in scoped):
        raise ValueError("studio_invalid_session")
    if action == "audio_confirm":
        return await engine.audio_confirm(manager, name, order_id)
    if action == "audio_place":
        data = body.get("data") or {}
        if type(data.get("index")) is not int or type(data.get("loop", False)) is not bool:
            raise ValueError("studio_invalid_request")
        return await engine.audio_place(manager, name, order_id, data["index"], loop=data.get("loop", False),
                                       revision=data.get("revision"), volume=data.get("volume", 0.25), timeline_id=data.get("timeline_id"))
    raise ValueError("studio_invalid_request")
