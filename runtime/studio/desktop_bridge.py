"""HuangGuaAI local studio adapter; no launcher UI, browser, or legacy user data.

The desktop passes bootstrap secrets over stdin. Only nonsecret provider handles
are stored in the engine database; actual credentials live in this process.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sys
import time
from urllib.parse import urlencode
from windows_compat import install_resume_paths, install_render_paths, install_download_paths, install_project_writes
from creative_profile import prepare_profile
from video_batch_results import VideoBatchChecks, batch_cards, retry_batch_media

install_resume_paths()

bootstrap = json.loads(sys.stdin.readline())
ROOT = Path(bootstrap["root"]).resolve()
DATA = Path(bootstrap["data"]).resolve()
TOKEN = bootstrap["token"]
SESSION = bootstrap["session"]
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
PORT = listener.getsockname()[1]
print(json.dumps({"port": PORT}), flush=True)
sys.stdout = open(os.devnull, "w")
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))
for key in list(os.environ):
    if key.startswith(("ANTHROPIC_", "OPENAI_", "ARCREEL_", "AUTH_")) or key in {"DATABASE_URL", "CLAUDE_CODE_EXECUTABLE", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME"}:
        os.environ.pop(key, None)
os.environ.update({
    "ARCREEL_DATA_DIR": str(DATA / "data"), "ARCREEL_PROFILE_DIR": str(prepare_profile(ROOT, DATA, Path(__file__).parent)),
    "ARCREEL_API_BASE": f"http://127.0.0.1:{PORT}/api/v1",
    "CLAUDE_CONFIG_DIR": str(DATA / "claude"), "AUTH_ENABLED": "true",
    "AUTH_TOKEN_SECRET": secrets.token_hex(32), "AUTH_PASSWORD": secrets.token_urlsafe(32),
    "DISABLE_AUTOUPDATER": "1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    # A lost stream may already have been accepted by the platform.
    "CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK": "1",
    "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8",
})
from shot_media import install_ratio_support, install_frame_ratios
install_ratio_support(ROOT)
# Project and rollback modules import the atomic writers by name.
install_project_writes()
import video_specs
import audio_workspace
import video_admission
from model_directory import image_directory
from task_scope import can_cancel_video, current_video_tasks, episode_video_bindings, project_busy, resolve_targets, task_episodes, video_setting, enable_project_video_schedule, use_video_scheduler
from media_staging import install_huanggua_staging, wrap_task_executor
from owned_services import install_owned_services, upstream_route
install_owned_services()
install_render_paths()
install_download_paths()
install_frame_ratios()
model_refs: dict[str, dict[str, str]] = {}
install_huanggua_staging(ROOT, lambda kind: model_refs.get(kind, {}))
video_specs.install_task_selection()

import httpx
import uvicorn
from fastapi import Request
from fastapi.responses import JSONResponse, FileResponse, StreamingResponse
from lib.db import protected_secret

secret_values: dict[str, str] = {}
def store_secret(self, value, dialect):
    if not value:
        return ""
    handle = "desktop-memory:" + hashlib.sha256(value.encode()).hexdigest()
    secret_values[handle] = value
    return handle
def read_secret(self, value, dialect):
    return secret_values.get(value, "")
protected_secret.ProtectedCredential.process_bind_param = store_secret
protected_secret.ProtectedCredential.process_result_value = read_secret

from server.services import audio_batch, audio_generation
from server.app import app
import server.app as engine_app
from account_worker import AccountBoundGenerationWorker
from server.auth import create_token, verify_token
from text_gateway import router as model_bridge, install_text_gateway
from server.routers.assistant import get_assistant_service
from lib.infra.data_root_layout import DataRootLayout

app.title = "HuangGuaAI Studio"
app.description = "黄瓜 AI 短剧工作区"
app.include_router(model_bridge, prefix="/huanggua-agent")
install_text_gateway()
engine_app.create_generation_worker = lambda: AccountBoundGenerationWorker(
    executor=wrap_task_executor(engine_app.execute_generation_task, lambda: video_account_scope),
    resume_executor=wrap_task_executor(engine_app.execute_resume_video_task, lambda: video_account_scope))
account_lock = asyncio.Lock()
batch_checks = VideoBatchChecks()
video_confirmation_proof = secrets.token_urlsafe(32)
video_budget_display = None
video_admission_supported = None
video_estimate_only = False
video_account_scope = None
try:
    from server.services.admission.video_schedule_authorization import install_video_batch_approver
except ModuleNotFoundError as exc:
    if exc.name != 'server.services.admission.video_schedule_authorization':
        raise
    install_video_batch_approver = None

async def confirm_video_budget(name, batch_id, approval):
    session = SESSION
    async with httpx.AsyncClient(timeout=20, trust_env=False) as remote:
        return await video_admission.confirm(remote, session, name, batch_id, approval)

engine_estimate_only = False
if install_video_batch_approver:
    from functools import partial
    from server.services.admission.shot_scheduling import VideoScheduleRequest, install_desktop_shot_validator
    engine_estimate_only = "billing_mode" in VideoScheduleRequest.model_fields
    from workspace_api import validate_desktop_shot

    install_video_batch_approver(confirm_video_budget, desktop_proof=video_confirmation_proof,
                                 account_scope_getter=lambda: video_account_scope)
    def pricing_for(model_ref, resolution):
        if video_estimate_only and video_account_scope:
            return video_specs.shot_pricing(model_ref, resolution, model_refs.get('video', {}), video_budget_display)

    install_desktop_shot_validator(partial(validate_desktop_shot, pricing_for=pricing_for))

audio_access = None

async def resolve_audio_access(project_name):
    await connect_account()
    return audio_access

audio_generation.install_audio_access(resolve_audio_access)

account_checked = 0.0
account_fingerprint = ""
models: dict[str, list[str]] = {}
image_display: dict[str, dict] = {}
image_directory_owner = None
image_directory_unavailable = False
# Historical saved preferences only. Account grants determine the selectable models.
legacy_media_ids = json.loads(Path(__file__).with_name("legacy-media-model-ids.json").read_text(encoding="utf-8"))
artifact_paths: dict[tuple[str, str], Path] = {}
artifact_pages: dict[str, tuple[str, list[dict]]] = {}
file_hashes: dict[str, tuple[int, int, str]] = {}
run_locks: dict[str, asyncio.Lock] = {}

@app.middleware("http")
async def desktop_boundary(request: Request, call_next):
    if not request.client or request.client.host not in {"127.0.0.1", "::1"}:
        return JSONResponse({"error": "studio_access_denied"}, status_code=403)
    path = request.url.path
    if upstream_route(path):
        return JSONResponse({"error": "studio_upstream_service_disabled"}, status_code=403)
    if path.startswith("/desktop/"):
        if request.headers.get("origin") or not hmac.compare_digest(request.headers.get("authorization", ""), "Bearer " + TOKEN):
            return JSONResponse({"error": "studio_access_denied"}, status_code=403)
    elif path.startswith("/huanggua-agent/"):
        pass  # Project-scoped model bridge validates its own current model key.
    elif path.startswith("/api/v1/"):
        if not verify_token(request.headers.get("authorization", "").removeprefix("Bearer ")):
            return JSONResponse({"error": "studio_access_denied"}, status_code=403)
    else:
        return JSONResponse({"error": "studio_access_denied"}, status_code=403)
    if path.startswith("/desktop/"):
        try:
            length = int(request.headers.get("content-length", "0"))
            if length < 0:
                raise ValueError()
        except ValueError:
            return JSONResponse({"error": "studio_invalid_request"}, status_code=400)
        if length > 2_000_000:
            return JSONResponse({"error": "studio_request_too_large"}, status_code=413)
    try:
        return await call_next(request)
    except Exception:
        # Never return raw exceptions, provider bodies, paths or request secrets.
        return JSONResponse({"error": "studio_execution_failed"}, status_code=500)

def local_client():
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=f"http://127.0.0.1:{PORT}/api/v1/",
                            headers={"Authorization": "Bearer " + create_token("admin"), "Accept-Language": "zh-CN"}, timeout=None)

async def checked(client, method, path, payload=None):
    response = await client.request(method, path, json=payload)
    if not response.is_success:
        if response.status_code == 409 and 'script-edits' in path:
            raise ValueError("studio_edit_conflict")
        raise ValueError("studio_engine_rejected")
    return response.json() if response.content else {}

async def connect_account(*, force=False, selected=None):
    global account_checked, account_fingerprint, models, model_refs, image_display, audio_access
    global image_directory_owner, image_directory_unavailable, video_admission_supported, video_budget_display, video_account_scope, video_estimate_only
    async with account_lock:
        if not force and time.monotonic() - account_checked < 40:
            return
        failure = "studio_account_unavailable"
        try:
            async with httpx.AsyncClient(timeout=20, trust_env=False) as remote:
                response = await remote.get("https://huanggua.my/api/arcreel/account", headers={"Authorization": "Bearer " + SESSION, "X-Huanggua-Audio-Capability": "1"})
                if response.status_code == 401:
                    raise ValueError("studio_login_required")
                if response.status_code == 403:
                    raise ValueError("studio_account_forbidden")
                response.raise_for_status()
                failure = "studio_account_invalid_response"
                envelope = response.json()
            if envelope.get("success") is not True:
                if envelope.get("error") == "invalid_session":
                    raise ValueError("studio_login_required")
                raise ValueError("studio_account_unavailable")
            account = envelope["data"]
            if account["expires_at"] <= time.time():
                raise ValueError("studio_login_required")
            services = account["services"]
            if not isinstance(services, dict):
                raise ValueError("studio_account_invalid_response")
            services = dict(services)
            audio = services.pop("audio", None)
            audio_access = None
            if audio:
                async with httpx.AsyncClient(timeout=8, trust_env=False) as remote:
                    audio_access = await audio_workspace.negotiate(remote, audio, is_account_bound_key)
            video = services.get("video") or {}
            entries = {}
            admission, budget_display, estimate_only = False, None, False
            next_video_scope = None
            if video.get("status") == "connected":
                allowed = video.get("models")
                if (video.get("base_url") != video_specs.ORIGIN or not is_account_bound_key("video", video.get("api_key"))
                        or not isinstance(allowed, list) or len(allowed) > 5000
                        or any(not isinstance(m, str) or not 0 < len(m) <= 300 for m in allowed)):
                    raise ValueError("studio_account_invalid_response")
                next_video_scope = video_admission.account_scope(video["api_key"])
                if next_video_scope != video_account_scope:
                    video_account_scope = None
                async with httpx.AsyncClient(timeout=12, trust_env=False) as remote:
                    entries = await video_specs.fetch(remote, video, selected)
                    if install_video_batch_approver:
                        admission, estimate_only = await video_admission.capabilities(remote, video)
                        estimate_only = estimate_only and engine_estimate_only
                        if admission:
                            budget_display = await video_admission.budget_display(remote)
                video_specs.describe_legacy(entries, json.loads((ROOT / "huanggua-models.json").read_text(encoding="utf-8"))["models"])
                # A price refresh updates the next quote without reconfiguring the account's providers.
                model_settings = {model: {k: v for k, v in entry.items() if k != 'base_unit_prices'}
                                  for model, entry in entries.items()}
                services = {**services, "video": {**video, "catalog": model_settings, "video_admission_v1": admission is True}}
            else:
                video_account_scope = None
            image_service = services.get("image") or {}
            image_rows = {}
            next_image_owner, image_unavailable = None, False
            if image_service.get("status") == "connected":
                allowed = image_service.get("models")
                if (image_service.get("base_url") != video_specs.ORIGIN
                        or not is_account_bound_key("image", image_service.get("api_key"))
                        or not isinstance(allowed, list) or len(allowed) > 5000
                        or any(not isinstance(m, str) or not 0 < len(m) <= 300 for m in allowed)):
                    raise ValueError("studio_account_invalid_response")
                # A detail lookup only refreshes the video selection, never the image menu.
                next_image_owner = hashlib.sha256(image_service['api_key'].encode()).digest()
                old_rows = {m: image_display[m] for m in allowed if m in image_display} if next_image_owner == image_directory_owner else {}
                if selected is None or next_image_owner != image_directory_owner:
                    async with httpx.AsyncClient(timeout=8, trust_env=False) as remote:
                        image_rows = await image_directory(remote, video_specs.ORIGIN, image_service)
                    if image_rows is None:
                        image_rows, image_unavailable = old_rows, True
                else:
                    image_rows, image_unavailable = old_rows, image_directory_unavailable
            fingerprint = hashlib.sha256(json.dumps(services, sort_keys=True).encode()).hexdigest()
            failure = "studio_model_configuration_failed"
            if fingerprint != account_fingerprint:
                await configure_models(services)
                account_fingerprint = fingerprint
            video_specs.catalog = entries
            video_admission_supported, video_budget_display, video_estimate_only = admission, budget_display, estimate_only
            video_account_scope = next_video_scope
            image_display = image_rows
            image_directory_owner, image_directory_unavailable = next_image_owner, image_unavailable
            failure = "studio_execution_failed"
            await app.state.generation_worker.start_authorized()
            account_checked = time.monotonic()
        except Exception as exc:
            account_checked = 0
            audio_access = None
            secret_values.clear()
            video_specs.catalog = {}
            video_admission_supported, video_budget_display, video_estimate_only = None, None, False
            video_account_scope = None
            image_display = {}
            image_directory_owner, image_directory_unavailable = None, False
            models, model_refs = {}, {}
            account_fingerprint = ""
            # Only fixed, nonsecret codes cross the native boundary. Network and
            # configuration errors do not imply that the login has expired.
            if isinstance(exc, ValueError) and str(exc) in {
                "studio_login_required", "studio_account_forbidden", "studio_account_unavailable",
                "studio_account_invalid_response", "studio_text_models_unavailable",
            }:
                failure = str(exc)
            raise ValueError(failure) from None

def is_account_bound_key(category, value):
    if category not in ("text", "image", "video", "audio") or not isinstance(value, str):
        return False
    return bool(re.fullmatch(rf"sk-ad1\.[0-9a-f]{{64}}\.{category}\.[0-9a-f]{{64}}", value))


async def configure_models(services):
    global models, model_refs
    text_service = services.get("text", {})
    if not isinstance(text_service, dict):
        raise ValueError("studio_account_invalid_response")
    if text_service.get("status") != "connected" or not text_service.get("models"):
        raise ValueError("studio_text_models_unavailable")
    preset = json.loads((ROOT / "huanggua-models.json").read_text(encoding="utf-8"))["models"]
    available, refs = {}, {}
    async with local_client() as client:
        providers = (await checked(client, "GET", "custom-providers"))["providers"]
        defaults = {}
        for category in ("text", "image", "video"):
            service = services.get(category, {})
            if service.get("status") != "connected":
                continue
            if service.get("base_url") != "https://huanggua.my" or not is_account_bound_key(category, service.get("api_key", "")):
                raise ValueError("studio_account_invalid_response")
            allowed = service["models"]
            if not isinstance(allowed, list) or len(allowed) > 5000 or any(not isinstance(m,str) or not 0 < len(m) <= 300 for m in allowed):
                raise ValueError("studio_account_invalid_response")
            if category == "text":
                # The text group is authoritative; Messages is shared across
                # Huanggua text models, including models without Responses support.
                items = [{"model_id": m, "display_name": m, "endpoint": "anthropic-messages", "is_default": i == 0,
                          "capability_overrides": {"image_input": True, "structured_output": True}}
                         for i, m in enumerate(allowed)]
            elif category == "image":
                presets = {m["model_id"]: m for m in preset if m["endpoint"] == "huanggua-images"}
                items = [dict(presets[m]) if m in presets else {
                    "model_id": m, "display_name": m, "endpoint": "huanggua-images",
                } for m in dict.fromkeys(allowed)]
            elif "catalog" in service:
                items = video_specs.provider_rows(preset, allowed, service["catalog"])
            else:
                items = [dict(m) for m in preset if m["model_id"] in allowed and m["endpoint"] == "huanggua-video"]
            if not items:
                # Existing receipts still need the category credential after withdrawal.
                if category in {'image', 'video'} and any(p['display_name'] == '黄瓜客户端 · ' + category for p in providers):
                    store_secret(None, service['api_key'], None)
                continue
            if not any(m.get("is_default") for m in items):
                items[0]["is_default"] = True
            name = "黄瓜客户端 · " + category
            old = next((p for p in providers if p["display_name"] == name), None)
            body = {"display_name": name, "base_url": "https://huanggua.my",
                    "api_key": service["api_key"], "models": items, "image_max_workers": 1, "video_max_workers": 2 if category == 'video' and service.get('video_admission_v1') else 1}
            provider = await checked(client, "PUT" if old else "POST", f"custom-providers/{old['id']}" if old else "custom-providers",
                                     body if old else {**body, "discovery_format": "openai"})
            refs[category] = {m["model_id"]: f"custom-{provider['id']}/{m['model_id']}" for m in items}
            available[category] = list(refs[category])
            selected = next(m for m in items if m.get("is_default"))
            ref = refs[category][selected["model_id"]]
            if category == "text":
                defaults.update(default_text_backend=ref, text_backend_simple=ref, text_backend_complex=ref)
                credentials = (await checked(client, "GET", "agent/credentials"))["credentials"]
                old_credential = next((c for c in credentials if c["display_name"] == "黄瓜客户端 Agent"), None)
                model = selected["model_id"]
                credential = {"display_name": "黄瓜客户端 Agent", "api_key": service["api_key"], "base_url": f"http://127.0.0.1:{PORT}/huanggua-agent",
                              "model": model, "haiku_model": model, "sonnet_model": model, "opus_model": model, "subagent_model": model}
                if old_credential:
                    cred = await checked(client, "PATCH", f"agent/credentials/{old_credential['id']}", credential)
                    await checked(client, "POST", f"agent/credentials/{cred['id']}/activate")
                else:
                    await checked(client, "POST", "agent/credentials", {**credential, "preset_id": "__custom__", "activate": True})
            elif category == "image":
                defaults.update(default_image_backend=ref, default_image_backend_t2i=ref, default_image_backend_i2i=ref)
            else:
                defaults.update(default_video_backend=ref, default_video_backend_i2v=ref, default_video_backend_r2v=ref)
        if "text" not in refs:
            raise ValueError("studio_text_models_unavailable")
        await checked(client, "PATCH", "system/config", defaults)
    models, model_refs = available, refs

def project_name(body, *, allow_deleted=False):
    from project_scope import resolve_scope, legacy_name
    name, number, _, mapping = resolve_scope(DATA, DataRootLayout.current().projects_dir, body)
    if mapping.get('deleted') and not allow_deleted:
        raise ValueError('studio_invalid_project')
    body['_source_projects'] = mapping.get('merged_sources', [])
    body['_episode'] = number
    body['_binding'] = legacy_name(body['projectId'], body['episodeId'])
    body['_data_root'] = DATA
    return name

def binding_path(project):
    folder = DATA / "bindings"
    folder.mkdir(exist_ok=True)
    return folder / (project + ".json")

async def delete_studio_project(name, body, client):
    from project_scope import resolve_scope, save_scope
    from workspace_api import uploads
    _, _, path, mapping = resolve_scope(DATA, DataRootLayout.current().projects_dir, body)
    if mapping.get('deleted'):
        return {'ok': True}
    # Active agents can still write files, so require the user to stop them first.
    service = get_assistant_service()
    if await service.list_sessions(project_name=name, status='running', limit=1):
        raise ValueError('studio_session_busy')
    response = await client.delete(f'projects/{name}')
    if not response.is_success and response.status_code != 404:
        raise ValueError('studio_engine_rejected')
    # Keep the stable mapping, including merged legacy sources. A persistent
    # tombstone blocks late requests and makes a lost deletion response retryable.
    save_scope(path, {**mapping, 'deleted': True})
    for key, entry in list(uploads.items()):
        if entry.get('project') == name:
            entry['file'].close()
            uploads.pop(key, None)
    return {'ok': True}

def read_binding(project):
    try:
        return json.loads(binding_path(project).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}

def write_binding(project, value):
    path = binding_path(project)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value), encoding="utf-8")
    temp.replace(path)

def artifacts(project):
    root = (DataRootLayout.current().projects_dir / project).resolve()
    rows = []
    kinds = {"png":"image", "jpg":"image", "jpeg":"image", "webp":"image", "mp4":"video", "mov":"video", "m4v":"video", "webm":"video", "wav":"audio", "mp3":"audio", "m4a":"audio", "ogg":"audio", "txt":"text", "md":"text", "json":"text"}
    kinds.update(zip="file", srt="text", vtt="text", pdf="file", docx="file", epub="file")
    def _record_file(path: Path):
        ext = path.suffix.lower().lstrip(".")
        if ext not in kinds or not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(root) or any(p.startswith(".") for p in path.relative_to(root).parts):
            return
        stat = path.stat()
        if not 0 < stat.st_size <= 1024**3:
            return
        previous = file_hashes.get(str(path))
        if previous and previous[:2] == (stat.st_mtime_ns, stat.st_size):
            digest = previous[2]
        else:
            with path.open("rb") as handle:
                digest = hashlib.file_digest(handle, "sha256").hexdigest()
            file_hashes[str(path)] = (stat.st_mtime_ns, stat.st_size, digest)
        artifact_paths[(project, digest)] = path
        rows.append({"id": digest, "name": path.relative_to(root).as_posix(), "kind": kinds[ext], "size": stat.st_size})
    style_path = root / "style_reference.png"
    if style_path.is_file():
        _record_file(style_path)
    for folder in ("characters", "scenes", "props", "products", "storyboards", "end_frames", "grids", "videos", "reference_videos", "uploads", "audio", "bgm", "renders", "source", "output", "scripts", "subtitles", "presentations", "versions"):
        directory = root / folder
        if not directory.is_dir() or directory.is_symlink():
            continue
        for path in directory.rglob("*"):
            ext = path.suffix.lower().lstrip(".")
            if folder == 'renders' and path.name.endswith('.render.json'):
                continue  # Engine bookkeeping is not a user resource.
            if folder == 'versions' and ext not in {'png', 'jpg', 'jpeg', 'webp', 'mp4', 'mov', 'm4v', 'webm', 'wav', 'mp3'}:
                continue
            _record_file(path)
    return rows

def artifact_page(binding: str, rows: list[dict]) -> dict:
    """Keep a stable snapshot across bounded responses; one snapshot per episode."""
    import uuid
    page, remaining = rows[:200], rows[200:]
    cursor = uuid.uuid4().hex if remaining else None
    if cursor:
        artifact_pages[binding] = (cursor, remaining)
    else:
        artifact_pages.pop(binding, None)
    return {"artifacts": page, "artifactCursor": cursor}


@app.post("/desktop/{operation}")
async def desktop_operation(operation: str, request: Request):
    body = await request.json()
    try:
        if operation == "status":
            await connect_account(force=True)
            return {"ready": True, "models": models, "modelDirectory": {"image": image_display, "video": video_specs.catalog},
                    "imageDirectoryUnavailable": image_directory_unavailable, "videoSpecs": video_specs.catalog, "videoModelsByMode": {
                mode: [m['model_id'] for m in compatible_video_models(mode)]
                for mode in ('storyboard', 'reference_video')
            }}
        if operation == 'workspace' and body.get('action') == 'video_spec':
            selected = body.get('id')
            if not isinstance(selected, str) or not 0 < len(selected) <= 300:
                raise ValueError('studio_invalid_request')
            await connect_account(force=True, selected=selected)
            return {'spec': video_specs.catalog.get(selected)}
        if operation == 'workspace' and body.get('action') in {'legacy_preview', 'legacy_merge'}:
            from legacy_merge import merge_workspace, inventory
            from contextlib import AsyncExitStack
            # Serializes migrations and normal bridge requests; engine active work
            # is independently checked before staging and source hashes before commit.
            async with run_locks.setdefault('desktop-legacy-merge', asyncio.Lock()):
                preview, _, _ = await asyncio.to_thread(inventory, DATA, DataRootLayout.current().projects_dir, body)
                async with AsyncExitStack() as stack:
                    for source in sorted(preview['sources'], key=lambda s: s['name']):
                        await stack.enter_async_context(run_locks.setdefault(source['name'], asyncio.Lock()))
                    scope_path = DATA / 'project-scopes' / (body['projectId'] + '.json')
                    if scope_path.exists() and json.loads(scope_path.read_text(encoding='utf-8')).get('deleted'):
                        raise ValueError('studio_invalid_project')
                    async with local_client() as client:
                        return await merge_workspace(DATA, DataRootLayout.current().projects_dir, body, client, get_assistant_service())
        deleting = operation == 'workspace' and body.get('action') == 'project_delete'
        name = project_name(body, allow_deleted=deleting)
        if operation == "run":
            await connect_account()
            async with run_locks.setdefault(name, asyncio.Lock()):
                if project_name(body) != name:
                    raise ValueError('studio_edit_conflict')
                return await run_episode(name, body)
        if operation == "workspace" and body.get("action") in audio_workspace.ACTIONS:
            from lib.project.project_manager import get_project_manager
            # Audio orders own their receipt locks. A slow download must not block chat
            # or unrelated edits behind the project's general-purpose workspace lock.
            return await audio_workspace.workspace(audio_generation, get_project_manager(), name, body,
                read_binding(body['_binding']).get('session_id'), get_assistant_service(), batches=audio_batch)
        if operation == "workspace":
            from workspace_api import SCHEDULE_ACTIONS, review_video_schedule, workspace
            async with run_locks.setdefault(name, asyncio.Lock()):
                if project_name(body, allow_deleted=deleting) != name:
                    raise ValueError('studio_edit_conflict')
                if deleting:
                    async with local_client() as client:
                        return await delete_studio_project(name, body, client)
                if body.get('action') == 'message_attachments':
                    from conversation_api import is_synthetic_user_text, queued_display
                    session = read_binding(body['_binding']).get('session_id')
                    service = get_assistant_service()
                    meta = await service.get_session(session) if session else None
                    if not meta or meta.project_name != name:
                        raise ValueError('studio_invalid_session')
                    entries = (await service.list_session_entries(session))['entries']
                    entry = next(
                        (
                            e for e in entries
                            if e.get('uuid') == body.get('id')
                            and e.get('type') == 'user'
                            and not e.get('parent_tool_use_id')
                            and e.get('subtype') not in {'compact_summary', 'question_answer'}
                        ),
                        None,
                    )
                    if not entry:
                        raise ValueError('studio_invalid_request')
                    displayed = queued_display(DATA, body['_binding'], {**entry, 'id': entry['uuid']})
                    if not displayed.get('attachments') and is_synthetic_user_text(displayed.get('text', '')):
                        raise ValueError('studio_invalid_request')
                    return displayed
                if body.get('action') in ('video_batch_recover', 'video_batch_recheck'):
                    if not video_account_scope:
                        raise ValueError('studio_login_required')
                    action = body['action']
                    files = {}
                    if action == 'video_batch_recheck':
                        files = {a['name']: a for a in await asyncio.to_thread(artifacts, name)}
                    async with local_client() as client:
                        return await retry_batch_media(action, body.get('data'), read_binding(body['_binding']),
                            video_account_scope, name, DataRootLayout.current().projects_dir / name, files, batch_checks, client)
                if body.get('action') == 'video_schedule_plan':
                    return await plan_video_shots(name, body)
                if body.get('action') in SCHEDULE_ACTIONS:
                    if not video_account_scope:
                        await connect_account()
                    if install_video_batch_approver is not None and video_admission_supported is True:
                        from lib.project.project_manager import get_project_manager
                        from lib.infra.async_thread import run_sync_transaction
                        await run_sync_transaction(enable_project_video_schedule, get_project_manager(), name, video_estimate_only)
                    async with local_client() as client:
                        async def origin_for(request_id):
                            current = read_binding(body['_binding'])
                            pending = await pending_video(client, name, body['_episode'], current.get('session_id'))
                            if not pending or pending.get('request_id') != request_id:
                                pending = (current.get('videoDrafts') or {}).get(video_account_scope)
                                if not pending or pending.get('request_id') != request_id:
                                    pending = None
                            session = pending.get('origin_session_id') if pending else current.get('session_id')
                            if not session:
                                return {'sessionId': None}
                            if session != current.get('session_id'):
                                raise ValueError('studio_invalid_session')
                            service = get_assistant_service()
                            meta = await service.get_session(session)
                            if not meta or meta.project_name != name or meta.superseded_by:
                                raise ValueError('studio_invalid_session')
                            origin = video_origin(session, pending)
                            if not origin.get('anchorEntryId') and pending and pending.get('origin_client_key'):
                                entry = await service.event_log_store.find_by_client_key(session, pending['origin_client_key'])
                                if entry:
                                    origin['anchorEntryId'] = entry.get('uuid')
                            return origin

                        return await review_video_schedule(name, body, client, connect_account, ensure_project, read_binding,
                            write_binding, budget_display=lambda: video_budget_display, account_scope=lambda: video_account_scope,
                            confirmation_proof=video_confirmation_proof, estimate_only=lambda: video_estimate_only, origin_for=origin_for)
                if body.get("action") == "initialize":
                    await connect_account()
                    await ensure_project(name, body)
                    return {"ok": True}
                if body.get("action") in {"plan_generate", "prompts_generate", "timeline_render", "timeline_draft", 'queue_resend', 'queue_now', 'ad_generate', 'reference_generate', 'reference_batch', 'reference_precheck', 'reference_batch_preview', 'shot_precheck', 'shot_generate', 'shot_recover', 'asset_generate'}:
                    await connect_account()
                    if body.get('action') in {'plan_generate', 'prompts_generate', 'ad_generate', 'reference_generate', 'reference_batch', 'reference_precheck', 'reference_batch_preview', 'shot_precheck', 'shot_generate', 'asset_generate'}:
                        await ensure_project(name, body)
                async with local_client() as client:
                    result = await workspace(name, body, client, checked, get_assistant_service(),
                                             lambda _: read_binding(body['_binding']), lambda _, v: write_binding(body['_binding'], v))
                    if body.get('action') in ('reference_precheck', 'reference_batch_preview') and isinstance(result, dict):
                        result.update(reviewedModel=body['models'].get('video'), reviewedResolution=body.get('_video_resolution'))
                    return result
        binding = read_binding(body['_binding'])
        session_id = binding.get("session_id")
        service = get_assistant_service()
        if operation == 'chat_stream':
            from contextlib import aclosing
            from conversation_api import studio_chat_frames
            limit = body.get('historyLimit', 100)
            if type(limit) is not int or not 1 <= limit <= 1000:
                raise ValueError('studio_invalid_request')
            meta = await service.get_session(session_id) if session_id and session_id == body.get('sessionId') else None
            if not meta or meta.project_name != name or meta.superseded_by:
                raise ValueError('studio_invalid_session')

            def current():
                return read_binding(body['_binding']).get('session_id') == session_id

            async def lines():
                async with aclosing(studio_chat_frames(service, session_id, meta, limit, current, chat_redactions)) as frames:
                    async for frame in frames:
                        if not current():
                            return
                        yield json.dumps(frame, ensure_ascii=False) + '\n' if frame is not None else '\n'

            return StreamingResponse(lines(), media_type='application/x-ndjson', headers={'Cache-Control': 'no-store'})
        if operation == "poll":
            cursor = body.get('artifactCursor')
            if cursor is not None:
                saved = artifact_pages.get(body['_binding'])
                if not saved or not isinstance(cursor, str) or cursor != saved[0]:
                    raise ValueError('studio_artifact_cursor_expired')
                return artifact_page(body['_binding'], saved[1])
            from conversation_api import normalize_chat_draft, normalize_session_entries, queued_display
            result = await service.list_session_entries(session_id) if session_id else {"status":"idle", "entries":[], "draft":None}
            meta = await service.get_session(session_id) if session_id else None
            result['supersededBy'] = ('legacy-archive' if meta.project_name != name else meta.superseded_by) if meta else None
            limit = body.get('historyLimit', 100)
            if type(limit) is not int or not 1 <= limit <= 1000:
                raise ValueError('studio_invalid_request')
            redactions = chat_redactions()
            clean_entries = normalize_session_entries(result.get('entries', []), redactions)
            result['hasOlder'] = len(clean_entries) > limit
            result['entries'] = clean_entries[-limit:]
            result['draft'] = normalize_chat_draft(result.get('draft'), redactions)
            result["questions"] = await service.session_manager.get_pending_questions_snapshot(session_id) if session_id else []
            result['queued'] = [queued_display(DATA, body['_binding'], q) for q in service.session_manager.get_queued_messages_snapshot(session_id)] if session_id else []
            async with local_client() as client:
                tasks = await checked(client, "GET", f"projects/{name}/tasks?page_size=100") if (DataRootLayout.current().projects_dir / name / "project.json").is_file() else {"items":[]}
                timeline_episodes = {}
                if any(t.get('payload', {}).get('timeline_id') for t in tasks.get('items', [])):
                    timelines = await checked(client, 'GET', f'projects/{name}/edit-timelines')
                    timeline_episodes = {t['id']: t['episode'] for t in timelines.get('timelines', [])}
            # Return only display fields, never task credentials/payload or native paths.
            from lib.episode.episode_ids import episode_ids_in_record
            scoped_tasks = []
            for task in tasks.get('items', []):
                episode_ids = episode_ids_in_record(task)
                timeline_episode = timeline_episodes.get(task.get('payload', {}).get('timeline_id'))
                if timeline_episode:
                    episode_ids.add(timeline_episode)
                if not episode_ids or body['_episode'] in episode_ids:
                    scoped_tasks.append(task)
            result["artifacts"] = await asyncio.to_thread(artifacts, name)
            from lib.project.project_manager import get_project_manager
            files = {a['name']: a for a in result['artifacts']}
            selection = await asyncio.to_thread(episode_video_bindings, get_project_manager(), name, body['_episode'], files)
            script = selection.script
            scheduling = use_video_scheduler(install_video_batch_approver is not None, video_admission_supported, selection.scheduling)
            result['videoScheduling'] = scheduling
            result['videoEstimateOnly'] = scheduling and video_estimate_only
            if scheduling and video_account_scope and script:
                async with local_client() as client:
                    pending = await pending_video(client, name, body['_episode'], session_id)
                if pending and pending.get('episode') == body['_episode']:
                    result['pendingVideo'] = {k: pending[k] for k in ('kind', 'request_id', 'ids', 'force', 'plan_revision', 'confirmed_request_durations',
                                             'expected_revision', 'max_total_units', 'actual_cost_shots', 'waiting_shots') if k in pending}
                    pending_card = result['pendingVideo']
                    if pending.get('billing_mode') == 'estimate_only' or (video_estimate_only and pending.get('kind') != 'budget_amendment'):
                        pending_card['billing_mode'] = 'estimate_only'
                        source = pending.get('origin_session_id')
                        if source and source != session_id:
                            del result['pendingVideo']
                        else:
                            pending_card.update(video_origin(source, pending))
            local_draft = (binding.get('videoDrafts') or {}).get(video_account_scope)
            if scheduling and local_draft and 'pendingVideo' not in result:
                if local_draft.get('origin_session_id') in (None, session_id):
                    result['pendingVideo'] = dict(local_draft)
                    if local_draft.get('billing_mode') == 'estimate_only':
                        result['pendingVideo'].update(video_origin(local_draft.get('origin_session_id'), local_draft))
            local_commit = (binding.get('videoCommits') or {}).get(video_account_scope)
            if local_commit and install_video_batch_approver is not None:
                result['pendingVideo'] = {k: local_commit[k] for k in ('request_id', 'ids', 'force') if k in local_commit}
                result['pendingVideo']['resumeConfirmed'] = True
                if local_commit.get('billing_mode') == 'estimate_only':
                    origin = local_commit.get('origin') or {'sessionId': None}
                    if origin['sessionId'] in (None, session_id):
                        result['pendingVideo'].update(origin, billing_mode='estimate_only')
                    else:
                        result.pop('pendingVideo', None)
            if video_account_scope and binding.get('videoBatchHistory'):
                cards = await batch_cards(binding, video_account_scope, session_id, name,
                    DataRootLayout.current().projects_dir / name, files, batch_checks, bound=selection.bound)
                result['videoBatches'] = [c for c in cards if not result['supersededBy'] or not c.get('sessionId')]
            result['tasks'] = await current_video_tasks(name, selection, video_account_scope, files)
            result['tasks'].extend({k: t.get(k) for k in ('task_id', 'task_type', 'status', 'resource_id', 'progress')}
                                   for t in scoped_tasks if t.get('task_type') not in ('video', 'reference_video'))
            result['artifacts'] = [a for a in result['artifacts'] if not (a['name'].startswith('scripts/') and a['name'].endswith('.json'))
                                   or a['name'] == 'scripts/' + script]
            result.update(artifact_page(body['_binding'], result['artifacts']))
            from media_staging import reference_warnings
            result['referenceWarnings'] = reference_warnings(name)
            result['episodeNumber'] = body['_episode']
            result["project"] = name
            result["sessionId"] = session_id
            result["uncertain"] = bool(binding.get("pending"))
            return result
        if operation == "cancel_task":
            from lib.episode.episode_ids import episode_ids_in_record
            from workspace_api import segment
            task_id = segment(body.get('taskId'))
            async with local_client() as client:
                detail = await checked(client, "GET", f"tasks/{task_id}")
                task = detail.get('task') or detail
                if task.get('project_name') != name:
                    raise ValueError('studio_invalid_task')
                if task.get('script_file'):
                    from lib.project.project_manager import find_episode, get_project_manager
                    current = await asyncio.to_thread(get_project_manager().load_project, name)
                    expected = (find_episode(current, body['_episode']) or {}).get('script_file') or ''
                    if expected.removeprefix('./').removeprefix('scripts/') != task['script_file'].removeprefix('./').removeprefix('scripts/'):
                        raise ValueError('studio_invalid_task')
                else:
                    episodes = episode_ids_in_record(task)
                    if episodes and body['_episode'] not in episodes:
                        raise ValueError('studio_invalid_task')
                if task.get('status') == 'cancelled':
                    return {'cancelled': True}
                if task.get('task_type') in ('video', 'reference_video') and not can_cancel_video(
                        task.get('status'), task.get('wait_reason'), task.get('provider_job_id'),
                        (task.get('payload') or {}).get('video_authorization'), video_account_scope):
                    raise ValueError('studio_task_not_cancellable')
                response = await client.post(f"tasks/{task_id}/cancel")
                if response.status_code == 409:
                    raise ValueError('studio_task_not_cancellable')
                if not response.is_success:
                    raise ValueError('studio_engine_rejected')
                result = response.json()
                if not any(row.get('task_id') == body['taskId'] and row.get('status') == 'cancelled'
                           for row in result.get('cancelled', []) + result.get('skipped_terminal', [])):
                    raise ValueError('studio_task_not_cancellable')
                return {'cancelled': True}
        if not session_id:
            raise ValueError("studio_session_missing")
        if operation == "interrupt":
            return await service.interrupt_session(session_id)
        if operation == "answer":
            return await service.answer_user_question(session_id, body["questionId"], body["answers"])
        raise ValueError("studio_operation_denied")
    except OSError:
        return JSONResponse({'error': 'studio_project_storage_unavailable'}, status_code=409)
    except audio_generation.AudioGenerationError as exc:
        return JSONResponse({"error": exc.code}, status_code=409)
    except Exception as exc:
        message = str(exc)
        return JSONResponse({"error": message if re.fullmatch(r"studio_[a-z_]+", message) else "studio_execution_failed"}, status_code=409)

def chat_redactions():
    return (SESSION, TOKEN, *secret_values.values(), *((audio_access['api_key'],) if audio_access else ()))


def display_entry(entry):
    from conversation_api import normalize_session_entries
    items = normalize_session_entries([entry], (SESSION, TOKEN, *secret_values.values()))
    return items[0] if items else {"uuid": entry.get("uuid"), "type": entry.get("type"), "content": []}

async def pending_video(client, project, episode, session):
    query = {'episode': episode}
    if session:
        query['session_id'] = session
    response = await checked(client, 'GET', f'projects/{project}/videos/scheduling/pending?' + urlencode(query))
    return response.get('pending')


def video_origin(session, pending):
    origin = {'sessionId': session}
    if session and pending and pending.get('origin_entry_id'):
        origin['anchorEntryId'] = pending['origin_entry_id']
    return origin


async def plan_video_shots(name, body):
    data = body.get('data') or {}
    request_id = data.get('request_id')
    plan_key = data.get('planRequestId')
    if (not isinstance(request_id, str) or not 1 <= len(request_id) <= 128
            or not isinstance(plan_key, str) or not re.fullmatch(r'[a-f0-9-]{36}', plan_key)):
        raise ValueError('studio_invalid_request')
    ids = data.get('ids')
    if ids is not None and (not isinstance(ids, list) or not 0 < len(ids) <= 1000 or
            any(not isinstance(i, str) or not re.fullmatch(r'[\w.-]{1,100}', i) for i in ids)):
        raise ValueError('studio_invalid_request')
    key = body['_binding']
    binding = read_binding(key)
    if 'expectedSessionId' in data and data['expectedSessionId'] != binding.get('session_id'):
        raise ValueError('studio_invalid_session')
    await connect_account()
    if not video_account_scope:
        raise ValueError('studio_login_required')
    if (binding.get('videoCommits') or {}).get(video_account_scope):
        raise ValueError('studio_video_commit_pending')
    binding.setdefault('videoDrafts', {})[video_account_scope] = {
        k: data[k] for k in ('request_id', 'ids', 'force', 'supersedes_request_id') if k in data}
    write_binding(key, binding)
    target = '、'.join(ids) if ids else '本集需要补齐的镜头'
    content = (f'请检查第 {body["_episode"]} 集 {target} 的接拍关系，使用 get_workflow_plan 和 save_video_dependency_plan 保存逐镜计划。'
               '保留我选的素材。有不明确的镜头，只问对应的问题。计划保存后我会回到费用确认，本条消息仅授权规划。')
    if video_estimate_only:
        content = content.replace('费用确认', '本批估价')
    result = await run_episode(name, {**body, 'requestId': plan_key, 'attachments': [], 'content': content})
    session = result.get('session_id')
    if video_estimate_only and session:
        current = read_binding(key)
        draft = (current.get('videoDrafts') or {}).get(video_account_scope)
        if draft and draft.get('request_id') == request_id:
            draft.update(billing_mode='estimate_only', origin_session_id=session,
                         origin_entry_id=current.get('lastEntryId') if current.get('lastRequest') == plan_key else None,
                         origin_client_key=plan_key)
            write_binding(key, current)
    return result


async def run_episode(name, body):
    binding_key = body['_binding']
    binding = read_binding(binding_key)
    client_key = body.get("requestId", "")
    if not re.fullmatch(r"[a-f0-9-]{36}", client_key):
        raise ValueError("studio_invalid_request")
    if binding.get("lastRequest") == client_key:
        return {"session_id":binding["session_id"], "project":name, "status":"accepted"}
    content = body.get("content", "").strip()
    if not content or len(content) > 300000:
        raise ValueError("studio_invalid_content")
    if binding.get("pending") and binding["pending"] != client_key:
        raise ValueError("studio_submission_uncertain")
    service = get_assistant_service()
    session_id = binding.get("session_id")
    meta = await service.get_session(session_id) if session_id else None
    if meta and meta.project_name != name:
        raise ValueError('studio_session_superseded')
    if meta and meta.superseded_by and not (binding.get('pending') == client_key and body.get('rewriteAnchor')):
        raise ValueError('studio_session_superseded')
    try:
        body['_targets'] = task_episodes(body)
        await ensure_project(name, body)
    except ValueError as exc:
        # Only a request that never reached the engine can be safely released.
        # An earlier attempt with this key may already have been accepted.
        if str(exc) == 'studio_run_models_busy' and not binding.get('pending'):
            return {'status': 'deferred', 'requestId': client_key}
        if str(exc) in {'studio_image_directory_unavailable', 'studio_variant_required', 'studio_task_range_invalid', 'studio_video_model_incompatible', 'studio_model_unavailable', 'studio_style_required', 'studio_video_specs_unavailable', 'studio_video_resolution_conflict'} and not binding.get('pending'):
            return {'status': 'rejected', 'error': str(exc), 'requestId': client_key}
        raise
    from conversation_api import describe_local_attachments, load_images
    images = load_images(DATA, binding_key, body.get('attachments', []))
    local_media_note = describe_local_attachments(DATA, binding_key, body.get('attachments', []))
    numbers = '、'.join(str(target['_episode']) for target in body['_targets'])
    content = (f"本次制作的正式分集编号：{numbers}。只编辑上述分集的脚本与时间线，角色、场景、道具为全剧共享。\n"
               "先读取项目内容类型。广告项目沿用广告 brief 到正式脚本的专用流程；以下原创原文路径仅用于短剧。"
               "本地客户端已提供 original-story Skill 与 write-original-story 子智能体。若短剧用户要求从创意写故事/剧本，"
               "逐一核对目标分集，先使用该 Skill 创作并通过 edit_source_text 登记对应分集原文，再以 generate_script_plan 拆分镜；"
               "episode_source_missing 不表示不能原创。已有故事、规划或正式脚本请读取后接续，不覆盖或重复创建。\n\n") + local_media_note + content
    if body.get('_video_plan'):
        content = body['_video_plan'] + "\n\n" + content
    binding["pending"] = client_key
    write_binding(binding_key, binding)
    if body.get('rewriteAnchor'):
        response = await service.rewrite_message(name, session_id, anchor_entry_uuid=body['rewriteAnchor'], content=content, images=images, locale='zh-CN', client_key=client_key)
    else:
        response = await service.send_or_create(name, content, session_id=session_id, images=images, locale="zh-CN", client_key=client_key)
    sessions = list(dict.fromkeys([*binding.get('sessions', []), *([session_id] if session_id else []), response['session_id']]))
    titles = dict(binding.get('titles', {}))
    titles.setdefault(response['session_id'], content.split('本轮制作要求：', 1)[-1].strip()[:60])
    binding.pop("pending", None)
    write_binding(binding_key, {**binding, "session_id": response["session_id"], "lastRequest":client_key, 'sessions': sessions, 'titles': titles})
    return {"session_id":response["session_id"], "project":name, "status":"accepted"}

def compatible_video_models(mode):
    preset = json.loads((ROOT / 'huanggua-models.json').read_text(encoding='utf-8'))['models']
    if video_specs.catalog:
        preset = video_specs.provider_rows(preset, list(video_specs.catalog), video_specs.catalog)
    rows = [m for m in preset if m['model_id'] in model_refs.get('video', {}) and (
        m.get('capability_overrides', {}).get('max_reference_images', 0) > 0
        if mode == 'reference_video' else m.get('capability_overrides', {}).get('first_frame'))]
    return sorted(rows, key=lambda row: not row.get('is_default', False))


def available_model(saved, allowed, directory=None):
    if saved in allowed:
        return saved
    successor = legacy_media_ids.get(saved)
    if successor in allowed:
        return successor
    directory = directory or {}
    if saved and any(entry.get('governed') for entry in directory.values()):
        return None
    return next((m for m in allowed if not directory.get(m, {}).get('family')
                 or directory[m]['family'].get('recommended')), None)


async def ensure_project(name, body):
    selection = body.get("models", {})
    if not isinstance(selection, dict) or any(
        selection.get(kind) is not None and not isinstance(selection[kind], str) for kind in ('text', 'image', 'video')
    ):
        raise ValueError('studio_invalid_request')
    mode = body.get('generationMode', 'storyboard')
    action = body.get('action')
    targets = body.get('_targets') or [body]
    frozen = body.get('targets') is not None and '_targets' in body
    explicit = body.get('explicitModels') or {}
    if not isinstance(explicit, dict):
        raise ValueError('studio_invalid_request')
    shot = action in {'shot_precheck', 'shot_generate'}
    image_shot = shot and (body.get('data') or {}).get('kind') == 'image'
    needs_image = image_shot or action == 'asset_generate'
    if image_directory_unavailable and (needs_image or (frozen and selection.get('image'))) and selection.get('image') not in image_display:
        raise ValueError('studio_image_directory_unavailable')
    if action == 'asset_generate':
        # Assets already belong to a project. Only bind the image backend that the queue freezes.
        image_id = available_model(selection.get('image'), models.get('image', []), image_display)
        if not image_id or (selection.get('image') and selection['image'] != image_id):
            raise ValueError('studio_model_unavailable')
        from lib.infra.async_thread import run_sync_transaction
        from lib.project.project_manager import get_project_manager
        manager = get_project_manager()
        ref = model_refs['image'][image_id]
        fields = dict(default_image_backend=ref, image_provider_t2i=ref, image_provider_i2i=ref)
        project = await asyncio.to_thread(manager.load_project, name)
        if project.get('desktop_image_unavailable') or any(project.get(k) != ref for k in fields):
            if project_busy(get_assistant_service(), name):
                raise ValueError('studio_run_models_busy')
            def bind_image(p):
                p.update(fields)
                p.pop('desktop_image_unavailable', None)
            await run_sync_transaction(lambda: manager.update_project(name, bind_image))
        return
    needs_video = (shot and not image_shot) or action in {
        'plan_generate', 'reference_precheck', 'reference_generate', 'reference_batch_preview', 'reference_batch',
        'video_schedule_preview', 'video_schedule_commit',
    }
    compatible = compatible_video_models(mode)
    requested_video = available_model(selection.get('video'), [m['model_id'] for m in compatible], video_specs.catalog)
    if frozen and compatible and not requested_video and not selection.get('video'):
        raise ValueError('studio_variant_required')
    sending_video = needs_video and action in {'shot_generate', 'reference_generate', 'reference_batch', 'video_schedule_commit'}
    if (sending_video or frozen or (needs_video and explicit.get('video'))) and selection.get('video') and selection['video'] != requested_video:
        # The submitted model must still match the one the user just reviewed.
        raise ValueError('studio_model_unavailable')
    if requested_video and (needs_video or frozen):
        await connect_account(force=True, selected=requested_video)
        compatible = compatible_video_models(mode)
    spec = video_specs.catalog.get(requested_video or selection.get('video'))
    chosen = next((m for m in compatible if m['model_id'] == requested_video), None)
    video_error = None
    if not chosen:
        if spec and spec.get('spec_status') == 'unknown':
            video_error = 'studio_video_specs_unavailable'
        elif requested_video and requested_video not in model_refs.get('video', {}):
            video_error = 'studio_model_unavailable'
        else:
            video_error = 'studio_video_model_incompatible'
    resolved = {kind: pick for kind, ids in models.items() if kind != 'video' and ids
                and (pick := available_model(selection.get(kind), ids, image_display if kind == 'image' else None))}
    if frozen and models.get('image') and not resolved.get('image') and not selection.get('image'):
        raise ValueError('studio_variant_required')
    if frozen and any(selection.get(k) and selection[k] != resolved.get(k) for k in ('image', 'text')):
        raise ValueError('studio_model_unavailable')
    if image_shot and ('image' not in resolved or (
        (action == 'shot_generate' or explicit.get('image')) and selection.get('image') and selection['image'] != resolved['image']
    )):
        raise ValueError('studio_model_unavailable')
    if chosen and not video_error:
        resolved['video'] = chosen['model_id']
    body['models'] = resolved
    selected_refs = {kind: model_refs[kind][value] for kind, value in resolved.items()}
    settings = [video_setting(target, chosen, spec, selected_refs.get('video'), video_error) for target in targets]
    if spec and spec.get('input_variants'):
        for setting in settings:
            if setting and 'unavailable' not in setting:
                setting['input_variants'] = spec['input_variants']
    if len(settings) == 1 and settings[0]:
        body['_video_resolution'] = settings[0].get('resolution')
    if action in ('shot_generate', 'reference_generate', 'reference_batch', 'video_schedule_commit'):
        review = body.get('data') or {}
        expected = review.get('reviewedModel')
        if expected and (resolved.get('image' if image_shot else 'video') != expected or (
                not image_shot and body.get('_video_resolution') and review.get('reviewedResolution')
                and body['_video_resolution'] != review['reviewedResolution'])):
            raise ValueError('studio_model_review_changed')
    for entry in settings:
        if entry and 'unavailable' in entry and (needs_video or (frozen and selection.get('video'))):
            raise ValueError(entry['unavailable'])
    if all(setting and 'unavailable' in setting for setting in settings):
        resolved.pop('video', None)
        selected_refs.pop('video', None)
    if 'video' in selected_refs and chosen and spec and spec.get('spec_status') == 'available':
        body['_video_model'] = requested_video
    config = {"default_text_backend":selected_refs["text"], "text_backend_simple":selected_refs["text"], "text_backend_complex":selected_refs["text"]}
    if "image" in selected_refs:
        config.update(default_image_backend=selected_refs["image"], image_provider_t2i=selected_refs["image"], image_provider_i2i=selected_refs["image"])
    if "video" in selected_refs:
        config.update(video_backend=selected_refs["video"], video_provider_i2v=selected_refs["video"], video_provider_r2v=selected_refs["video"])
        if body.get('generationMode') == 'reference_video' and not chosen.get('capability_overrides', {}).get('first_frame'):
            fallback = next(iter(compatible_video_models('storyboard')), None)
            if fallback:
                config['video_provider_i2v'] = model_refs['video'][fallback['model_id']]
    style_tpl = body.get('styleTemplateId') if isinstance(body.get('styleTemplateId'), str) and body.get('styleTemplateId') else None
    from shot_media import CUSTOM_RESOLUTION_FIELD, is_valid_studio_ratio, normalize_custom_resolution
    init_ratio = body.get('aspectRatio') if is_valid_studio_ratio(body.get('aspectRatio')) else None
    async with local_client() as client:
        if frozen:
            resolve_targets(DATA, DataRootLayout.current().projects_dir, name, targets)
        existing = await client.get(f"projects/{name}")
        if existing.status_code == 404:
            content, generation = body.get('contentMode', 'drama'), body.get('generationMode', 'storyboard')
            if content not in {'drama', 'ad'} or generation not in {'storyboard', 'reference_video'}:
                raise ValueError('studio_invalid_request')
            await checked(client, "POST", "projects", {
                "name": name,
                "title": body["title"][:100],
                "content_mode": content,
                "generation_mode": generation,
                **({"style_template_id": style_tpl} if style_tpl else {}),
                **({"aspect_ratio": init_ratio} if init_ratio else {}),
                **config,
            })
            if body.get('customResolution') is not None:
                norm_res = normalize_custom_resolution(body.get('customResolution'))
                if norm_res:
                    from lib.project.project_manager import get_project_manager
                    from lib.infra.async_thread import run_sync_transaction
                    pm = get_project_manager()
                    await run_sync_transaction(lambda: pm.update_project(name, lambda p: p.__setitem__(CUSTOM_RESOLUTION_FIELD, norm_res)))
        elif not existing.is_success:
            raise ValueError("studio_project_unavailable")
        else:
            current_proj = (existing.json() or {}).get("project") or {}
            previous = current_proj.get('desktop_episode_video', {})
            changes = any(current_proj.get(k) != v for k, v in config.items()) or any(
                previous.get(str(target['_episode'])) != setting for target, setting in zip(targets, settings))
            changes |= bool(current_proj.get('desktop_image_unavailable')) != ('image' not in selected_refs)
            if len(settings) == 1 and settings[0] and settings[0].get('resolution'):
                row = settings[0]
                changes |= current_proj.get('model_settings', {}).get(row['ref'], {}).get('resolution') != row['resolution']
            if changes and project_busy(get_assistant_service(), name):
                # Opening another editor must not reconfigure a running Harness turn.
                if action == 'initialize':
                    from project_scope import ensure_episode
                    await ensure_episode(body, client, checked)
                    return
                raise ValueError('studio_run_models_busy')
            has_style = bool(current_proj.get("style_template_id") or (current_proj.get("style") or "").strip() or current_proj.get("style_image"))
            patch_body = {**config, **({"style_template_id": style_tpl} if (not has_style and style_tpl) else {})}
            await checked(client, "PATCH", f"projects/{name}", patch_body)
        from project_scope import ensure_episode
        for target in targets:
            await ensure_episode(target, client, checked)
        from lib.infra.async_thread import run_sync_transaction
        from lib.project.project_manager import get_project_manager
        pm = get_project_manager()
        def save_video_selection(project):
            if video_admission_supported is not None:
                project['desktop_video_admission_v1'] = video_admission_supported
                project['desktop_video_estimate_only_v1'] = video_estimate_only
            entries = project.setdefault('desktop_episode_video', {})
            if 'image' in selected_refs:
                project.pop('desktop_image_unavailable', None)
            else:
                project['desktop_image_unavailable'] = True
            for target, setting in zip(targets, settings):
                number = str(target['_episode'])
                if setting:
                    entries[number] = setting
                else:
                    entries.pop(number, None)
            if len(settings) == 1 and settings[0] and 'resolution' in settings[0]:
                row = settings[0]
                project.setdefault('model_settings', {}).setdefault(row['ref'], {})['resolution'] = row['resolution']
        await run_sync_transaction(lambda: pm.update_project(name, save_video_selection))
        if body.get('_video_model'):
            body['_video_plan'] = '\n'.join(
                f"第 {target['_episode']} 集使用 {requested_video}，素材分辨率 {setting['resolution']}。请按剧情逐镜选择时长，可用秒数为 {spec['seconds_by_resolution'][setting['resolution']]}。"
                for target, setting in zip(targets, settings) if setting and setting.get('managed'))
    if body.get("action") != "initialize":
        from lib.project.project_manager import get_project_manager
        from lib.infra.async_thread import run_sync_transaction
        pm = get_project_manager()
        proj = await asyncio.to_thread(pm.load_project, name)
        if not (proj.get("style_template_id") or (proj.get("style") or "").strip() or proj.get("style_image")):
            raise ValueError("studio_style_required")
        if proj.get("style_image") and not (proj.get("style_description") or "").strip():
            style_file = pm.get_project_path(name) / str(proj["style_image"])
            if style_file.is_file():
                try:
                    from lib.backends.providers import CallPurpose
                    from lib.backends.text_backends.base import ImageInput, TextGenerationRequest, TextTaskType
                    from lib.backends.text_generator import TextGenerator
                    from lib.prompts.prompt_templates.builtin import builtin_templates
                    generator = await TextGenerator.create(TextTaskType.STYLE_ANALYSIS, name, purpose=CallPurpose.STYLE_ANALYSIS)
                    analyzed = await generator.generate(
                        TextGenerationRequest(prompt=builtin_templates.render("text/style_analysis"), images=[ImageInput(path=style_file)]),
                        project_name=name,
                    )
                    if analyzed.text and analyzed.text.strip():
                        await run_sync_transaction(lambda: pm.update_project(name, lambda p: p.__setitem__("style_description", analyzed.text.strip())))
                except Exception:
                    pass

@app.get("/desktop/artifact/{project}/{artifact}")
async def read_artifact(project: str, artifact: str):
    path = artifact_paths.get((project, artifact))
    root = (DataRootLayout.current().projects_dir / project).resolve()
    if not path or path.is_symlink() or not path.resolve().is_relative_to(root):
        return JSONResponse({"error":"studio_invalid_artifact"}, status_code=404)
    def current_digest():
        with path.open("rb") as stream:
            return hashlib.file_digest(stream, "sha256").hexdigest()
    try:
        if await asyncio.to_thread(current_digest) != artifact:
            return JSONResponse({"error":"studio_artifact_changed"}, status_code=409)
    except OSError:
        return JSONResponse({"error":"studio_invalid_artifact"}, status_code=404)
    return FileResponse(path, headers={"x-studio-extension":path.suffix.lower().lstrip(".")})

uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=PORT, access_log=False, log_level="error")).run(sockets=[listener])
