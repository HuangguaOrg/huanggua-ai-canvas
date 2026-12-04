"""Scoped image and video attachments. Renderer stores opaque references, never native paths."""
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import tempfile
from PIL import Image, ImageOps


def image_bytes(stream):
    with Image.open(stream) as image:
        if image.format not in {'PNG', 'JPEG', 'WEBP'} or image.width * image.height > 40_000_000:
            raise ValueError('studio_invalid_attachment')
        image.load()
        image = ImageOps.exif_transpose(image).convert('RGB')
        image.thumbnail((2048, 2048))
        for quality in (88, 75, 60, 40):
            buffer = io.BytesIO()
            image.save(buffer, format='JPEG', quality=quality)
            raw = buffer.getvalue()
            if len(raw) <= 1536 * 1024:
                return raw
        raise ValueError('studio_upload_size')


def _safe_stem(filename: str | None, fallback: str) -> str:
    stem = Path(filename or fallback).stem
    cleaned = re.sub(r'[^0-9A-Za-z_\-\u4e00-\u9fff]+', '_', stem).strip('_')[:48]
    return cleaned or fallback


def _persist_project_record(project_dir: Path | None, subdir: str, filename: str | None, ext: str, raw_or_path) -> str | None:
    if not project_dir or not project_dir.is_dir():
        raise ValueError('studio_project_storage_unavailable')
    if isinstance(raw_or_path, Path):
        with raw_or_path.open('rb') as handle:
            digest = hashlib.file_digest(handle, 'sha256').hexdigest()[:12]
    else:
        digest = hashlib.sha256(raw_or_path).hexdigest()[:12]
    stem = _safe_stem(filename, 'media')
    rel = f'uploads/{subdir}/{stem}_{digest}{ext}'
    dest = project_dir / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.exists():
        tmp = dest.with_suffix(dest.suffix + '.tmp')
        if isinstance(raw_or_path, Path):
            shutil.copyfile(raw_or_path, tmp)
        else:
            tmp.write_bytes(raw_or_path)
        tmp.replace(dest)
    return rel


def _cache_image_preview(data_root, binding, raw):
    identity = hashlib.sha256(raw).hexdigest()
    folder = data_root / 'attachments' / binding
    folder.mkdir(parents=True, exist_ok=True)
    destination = folder / (identity + '.jpg')
    if not destination.exists():
        temporary = destination.with_suffix('.tmp')
        temporary.write_bytes(raw)
        temporary.replace(destination)
    return identity, folder


def save_attachment(data_root, binding, stream, *, filename=None, project_dir: Path | None = None):
    if not project_dir or not project_dir.is_dir():
        raise ValueError('studio_project_storage_unavailable')
    ext = Path(filename or '').suffix.lower()
    if ext in {'.mp4', '.mov', '.m4v', '.webm'}:
        return _save_video_attachment(data_root, binding, stream, filename=filename, project_dir=project_dir)
    stream.seek(0)
    original_bytes = stream.read()
    raw = image_bytes(io.BytesIO(original_bytes))
    img_ext = ext if ext in {'.png', '.jpg', '.jpeg', '.webp'} else '.jpg'
    project_rel = _persist_project_record(project_dir, 'images', filename, img_ext, original_bytes)
    identity, folder = _cache_image_preview(data_root, binding, raw)
    if project_rel:
        meta_path = folder / (identity + '.meta.json')
        meta_path.write_text(json.dumps({'kind': 'image', 'name': filename or '对话附图.jpg', 'project_path': project_rel}, ensure_ascii=False), encoding='utf-8')
    return {'id': identity, 'size': len(raw), 'kind': 'image', 'projectPath': project_rel}


def _save_video_attachment(data_root, binding, stream, *, filename=None, project_dir: Path | None = None):
    from media_staging import convert_video_to_mp4_sync, extract_video_keyframes_sync
    ext = Path(filename or 'video.mp4').suffix.lower()
    if ext not in {'.mp4', '.mov', '.m4v', '.webm'}:
        raise ValueError('studio_invalid_attachment')
    staging_dir = Path(tempfile.mkdtemp(prefix='hg-chat-vid-'))
    try:
        staged = staging_dir / ('input' + ext)
        stream.seek(0)
        total = 0
        with staged.open('wb') as out:
            while True:
                chunk = stream.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > 128 * 1024 * 1024:
                    raise ValueError('studio_upload_size')
                out.write(chunk)
        if total <= 0:
            raise ValueError('studio_invalid_attachment')
        frames = extract_video_keyframes_sync(staged, count=2)
        if not frames:
            raise ValueError('studio_invalid_attachment')
        with staged.open('rb') as handle:
            identity = hashlib.file_digest(handle, 'sha256').hexdigest()
        normalized = staged
        out_ext = ext
        if ext in {'.mov', '.m4v', '.webm'}:
            normalized = convert_video_to_mp4_sync(staged, staging_dir / 'normalized.mp4')
            out_ext = '.mp4'
        project_rel = _persist_project_record(project_dir, 'videos', filename, out_ext, normalized)
        folder = data_root / 'attachments' / binding
        folder.mkdir(parents=True, exist_ok=True)
        # Store keyframe JPEG at {identity}.jpg so attachment_path & preview work uniformly.
        thumb_bytes = image_bytes(io.BytesIO(frames[0]))
        destination = folder / (identity + '.jpg')
        if not destination.exists():
            tmp = destination.with_suffix('.tmp')
            tmp.write_bytes(thumb_bytes)
            tmp.replace(destination)
        if len(frames) > 1:
            second_bytes = image_bytes(io.BytesIO(frames[1]))
            second_dest = folder / (identity + '.frame2.jpg')
            if not second_dest.exists():
                second_dest.write_bytes(second_bytes)
        meta_path = folder / (identity + '.meta.json')
        meta_path.write_text(
            json.dumps({'kind': 'video', 'name': filename or '本地视频.mp4', 'project_path': project_rel, 'size': total}, ensure_ascii=False),
            encoding='utf-8',
        )
        return {'id': identity, 'size': total, 'kind': 'video', 'projectPath': project_rel}
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


def attachment_path(data_root, binding, identity):
    if not isinstance(identity, str) or not re.fullmatch('[a-f0-9]{64}', identity):
        raise ValueError('studio_invalid_attachment')
    path = data_root / 'attachments' / binding / (identity + '.jpg')
    if not path.is_file() or path.is_symlink():
        raise ValueError('studio_invalid_attachment')
    return path


def attachment_meta(data_root, binding, identity) -> dict:
    attachment_path(data_root, binding, identity)
    meta_file = data_root / 'attachments' / binding / (identity + '.meta.json')
    if meta_file.is_file() and not meta_file.is_symlink():
        try:
            return json.loads(meta_file.read_text(encoding='utf-8'))
        except Exception:
            return {}
    return {}


def load_images(data_root, binding, references):
    from server.routers.assistant import ImageAttachment
    if not isinstance(references, list) or len(references) > 5:
        raise ValueError('studio_invalid_attachment')
    result = []
    for ref in references:
        main_jpg = attachment_path(data_root, binding, ref['id'])
        result.append(ImageAttachment(data=base64.b64encode(main_jpg.read_bytes()).decode(), media_type='image/jpeg'))
        second_jpg = data_root / 'attachments' / binding / (ref['id'] + '.frame2.jpg')
        if second_jpg.is_file() and not second_jpg.is_symlink() and len(result) < 8:
            result.append(ImageAttachment(data=base64.b64encode(second_jpg.read_bytes()).decode(), media_type='image/jpeg'))
    return result


def describe_local_attachments(data_root, binding, references) -> str:
    if not isinstance(references, list) or not references:
        return ''
    lines = []
    for idx, ref in enumerate(references, 1):
        try:
            info = attachment_meta(data_root, binding, ref['id'])
        except Exception:
            continue
        rel = info.get('project_path')
        kind_label = '本地视频' if info.get('kind') == 'video' else '本地图片'
        display = info.get('name') or ref.get('name') or f'附件{idx}'
        if rel:
            lines.append(f'- {kind_label} #{idx}（{display}）：已保存在当前项目本地路径 `{rel}`')
        else:
            lines.append(f'- {kind_label} #{idx}（{display}）')
    if not lines:
        return ''
    return '用户本轮上传的本地媒体记录（已保存在本地项目目录，可在资产/分镜/参考单元中复用）：\n' + '\n'.join(lines) + '\n\n'


def thumbnail(source):
    try:
        if source.get('type') != 'base64' or len(source.get('data', '')) > 8 * 1024 * 1024:
            return None
        raw = base64.b64decode(source['data'], validate=True)
        with Image.open(io.BytesIO(raw)) as image:
            image.thumbnail((180, 180))
            buffer = io.BytesIO()
            image.convert('RGB').save(buffer, 'JPEG', quality=65)
        return 'data:image/jpeg;base64,' + base64.b64encode(buffer.getvalue()).decode()
    except Exception:
        return None


def queued_display(data_root, binding, message):
    content = message.get('content', [])
    if isinstance(content, str):
        content = [{'type': 'text', 'text': content}]
    text = '\n'.join(b.get('text', '') for b in content if b.get('type') == 'text')
    if '本轮制作要求：' in text:
        text = text.split('本轮制作要求：', 1)[1].strip()
    attachments = []
    for block in content:
        if block.get('type') == 'image':
            source = block.get('source', {})
            if source.get('type') == 'base64':
                raw = base64.b64decode(source.get('data', ''), validate=True)
                # Queue content contains previews, not the original uploaded media.
                identity = hashlib.sha256(raw).hexdigest()
                try:
                    attachment_path(data_root, binding, identity)
                except ValueError:
                    identity, _ = _cache_image_preview(data_root, binding, image_bytes(io.BytesIO(raw)))
                attachments.append({'id': identity, 'name': '对话附图.jpg'})
    return {'id': message['id'], 'state': message.get('state', 'queued'), 'text': text[:30000], 'attachments': attachments}


_CUTOFF_RETRY_PREFIX = 'your response above was cut off mid-stream'
_SYNTHETIC_USER_PREFIXES = (
    _CUTOFF_RETRY_PREFIX,
    'this session is being continued from a previous conversation',
    'base directory for this skill:',
    'skill content:',
    '[request interrupted',
    '<command-message>',
    '<command-name>',
    '<local-command-stdout>',
    '<local-command-caveat>',
    '<task-notification>',
)


def is_stream_cutoff_retry(text: str) -> bool:
    stripped = (text or '').strip().lower()
    return stripped.startswith(_CUTOFF_RETRY_PREFIX)


def is_synthetic_user_text(text: str) -> bool:
    stripped = (text or '').strip()
    if not stripped:
        return True
    if '本轮制作要求：' in stripped:
        return False
    lowered = stripped.lower()
    if any(lowered.startswith(prefix) for prefix in _SYNTHETIC_USER_PREFIXES):
        return True
    without_reminders = re.sub(r'<system-reminder>[\s\S]*?</system-reminder>', '', stripped, flags=re.IGNORECASE).strip()
    return not without_reminders


def clean_user_text(text: str) -> tuple[str, bool]:
    had_brief_marker = '本轮制作要求：' in (text or '')
    cleaned = text.split('本轮制作要求：', 1)[1] if had_brief_marker else (text or '')
    cleaned = re.sub(r'<system-reminder>[\s\S]*?</system-reminder>', '', cleaned, flags=re.IGNORECASE).strip()
    if cleaned == '请查看附图。':
        cleaned = ''
    return cleaned, had_brief_marker


def _redact_text(text: str, secrets: tuple[str, ...] = ()) -> str:
    result = (text or '')[:30000]
    for secret in secrets:
        if secret:
            result = result.replace(secret, '[REDACTED]')
    return result


def summarize_tool_input(name: str, tool_input: object, secrets: tuple[str, ...] = ()) -> str | None:
    if not isinstance(tool_input, dict):
        return None
    short_name = (name or '').removeprefix('mcp__arcreel__')
    raw_detail: str | None = None
    if short_name in {'Task', 'Agent'}:
        desc = str(tool_input.get('description') or '').strip()
        subagent = str(tool_input.get('subagent_type') or '').strip()
        raw_detail = desc or subagent or None
    elif short_name in {'create_character', 'create_scene', 'create_prop', 'create_product', 'update_character', 'update_scene', 'update_prop', 'update_product'}:
        target = str(tool_input.get('name') or tool_input.get('character_name') or tool_input.get('scene_name') or '').strip()
        if target:
            raw_detail = target[:24]
    elif short_name in {'generate_videos', 'generate_storyboards', 'generate_reference_videos', 'generate_narration_audio'}:
        ids = (
            tool_input.get('scene_ids')
            or tool_input.get('shot_ids')
            or tool_input.get('unit_ids')
            or ([tool_input['scene_id']] if tool_input.get('scene_id') else None)
            or ([tool_input['unit_id']] if tool_input.get('unit_id') else None)
        )
        if isinstance(ids, list):
            clean_ids = [str(item).strip() for item in ids if str(item).strip() and '/' not in str(item) and '\\' not in str(item)]
            if clean_ids:
                head = ', '.join(clean_ids[:3])
                raw_detail = f'{head} 等 {len(clean_ids)} 项' if len(clean_ids) > 3 else head
    elif short_name == 'generate_assets':
        cats = tool_input.get('categories')
        if isinstance(cats, list) and cats:
            label_map = {'characters': '角色', 'scenes': '场景', 'props': '道具', 'products': '产品'}
            mapped = [label_map.get(str(c), str(c)) for c in cats[:4] if isinstance(c, str)]
            if mapped:
                raw_detail = ' / '.join(mapped)
    if not raw_detail:
        return None
    # Never expose filesystem paths or credentials in tool detail hints.
    if '/' in raw_detail and ('\\' in raw_detail or ':' in raw_detail or raw_detail.startswith('/')):
        return None
    return _redact_text(raw_detail[:48], secrets)


def _format_question_answer_entry(entry: dict, secrets: tuple[str, ...] = ()) -> dict | None:
    answers = entry.get('answers')
    parts: list[str] = []
    if isinstance(answers, dict) and answers:
        for question, answer in answers.items():
            ans = str(answer or '').strip()
            if not ans:
                continue
            q = str(question or '').strip()
            parts.append(f'{q}：{ans}' if len(answers) > 1 and q else ans)
    summary = ' · '.join(parts) if parts else str(entry.get('content') or '').strip()
    if not summary or is_synthetic_user_text(summary):
        return None
    text = _redact_text(f'已确认：{summary}' if parts else summary, secrets)
    return {
        'uuid': entry.get('uuid'),
        'type': 'user',
        'subtype': 'question_answer',
        'rewritable': False,
        'content': [{'type': 'text', 'text': text}],
    }


def _drop_superseded_cutoff_assistant(normalized: list[dict]) -> None:
    """When stream recovery asks the model to rewrite its cut-off response from scratch,
    strip the truncated text from the immediately preceding assistant entry."""
    if not normalized or normalized[-1].get('type') != 'assistant':
        return
    prev = normalized[-1]
    kept_blocks = [b for b in prev.get('content', []) if b.get('type') != 'text']
    if kept_blocks:
        prev['content'] = kept_blocks
    else:
        normalized.pop()


def agent_failure_message(failure: object, secrets: tuple[str, ...] = ()) -> str:
    """Render the engine's failure.summary contract, never its raw diagnostics."""
    failure = failure if isinstance(failure, dict) else {}
    summary = failure.get('summary')
    summary = summary if isinstance(summary, dict) else {}
    messages = (summary.get('message'), failure.get('user_message'), failure.get('message'))
    generic = {'本轮执行中断，请重试或检查模型连接。', '本轮执行失败，请检查模型配置或重试。'}
    message = next((value.strip() for value in messages if isinstance(value, str) and value.strip()
                    and value.strip().removeprefix('Agent ') not in generic), '')
    codes = [summary.get('key'), summary.get('type'), failure.get('code')]
    status = summary.get('status', failure.get('status'))

    # SDK errors may wrap the provider's JSON body in "API Error: <status> ...".
    # Only read the error envelope; raw requests, stderr and tracebacks stay private.
    start = message.find('{')
    if start >= 0:
        try:
            payload, _ = json.JSONDecoder().raw_decode(message[start:])
            error = payload.get('error') if isinstance(payload, dict) else None
            if isinstance(error, dict):
                codes.extend((error.get('code'), error.get('type')))
                detail = error.get('message')
                if isinstance(detail, str) and detail.strip():
                    message = detail.strip()
        except (ValueError, RecursionError):
            pass
    codes = [code.lower() for code in codes if isinstance(code, str)]
    if re.search(r'messages\.\d+\.content\.\d+: invalid `signature` in `thinking` block', message, re.IGNORECASE):
        notice = '文本模型未能验证一段旧对话。请核对制作进度后，在原会话重新发送这条消息。'
        receipt = re.search(r'\(request id: (\d{14}[A-Za-z0-9]{6,60})\)', message, re.IGNORECASE)
        return notice + (f' 请求编号 {_redact_text(receipt[1], secrets)}。' if receipt else '')
    limits = {
        'error_max_turns': '本轮执行已达到轮次上限。',
        'error_max_budget_usd': '本轮执行已达到费用上限。',
    }
    for code in codes:
        if code in limits:
            return limits[code]
    quota_codes = {
        'billing_error', 'insufficient_quota', 'insufficient_user_quota',
        'insufficient_token_quota', 'insufficient_balance', 'credit_balance_too_low',
    }
    if quota_codes.intersection(codes) or status == 402 or re.search(
        r'额度不足|余额不足|额度已(?:用尽|耗尽)|余额已(?:用尽|耗尽)|'
        r'insufficient[ _](?:(?:user|token)[ _])?(?:quota|balance|credits?|funds)|'
        r'credit balance.{0,40}too low|(?:exceeded|exhausted).{0,30}(?:current )?quota|'
        r'quota.{0,30}(?:exceeded|exhausted)', message, re.IGNORECASE,
    ):
        return '账号额度不足'

    reasons = {
        'authentication_failed': '模型服务认证失败，请检查账号或 API Key。',
        'authentication_error': '模型服务认证失败，请检查账号或 API Key。',
        'invalid_api_key': '模型服务认证失败，请检查账号或 API Key。',
        'rate_limit': '请求过于频繁，请稍后重试。',
        'rate_limit_error': '请求过于频繁，请稍后重试。',
        'cli_not_found': '本地 Agent 运行组件缺失，请重新安装客户端。',
        'cli_connection_failed': '本地 Agent 连接失败，请重启客户端。',
        'process_failed': '本地 Agent 进程异常退出，请重启客户端。',
        'startup_timeout': '本地 Agent 启动超时，请重启客户端。',
        'subprocess_unsupported': '当前运行环境无法启动本地 Agent。',
    }
    for code in codes:
        if code in reasons:
            return reasons[code]
    if message:
        # Redact before truncating so a credential crossing the display limit
        # cannot leave a visible prefix. Do not expose diagnostic URLs or paths.
        message = _redact_text(message, secrets)
        message = re.sub(r'sk-[A-Za-z0-9._-]+', '[REDACTED]', message)
        message = re.sub(r'(?i)\b(Bearer|Basic)\s+\S+', r'\1 [REDACTED]', message)
        message = re.sub(r'(?i)\b(api[_-]?key|token|password|secret)[\"\']?\s*[=:]\s*[\"\']?[^\s,;\"\']+', r'\1=[REDACTED]', message)
        message = re.sub(r'https?://[^\s\"\'<>]+|(?:[A-Za-z]:[\\/]|\\\\|/)[^\s\"\'<>]+', '[地址已隐藏]', message)
        if 'Traceback (most recent call last)' not in message:
            return message[:500]
    if status == 401:
        return reasons['authentication_failed']
    if status == 403:
        return '当前账号无权使用此模型。'
    if status == 429:
        return reasons['rate_limit']
    if status in (408, 504):
        return '模型服务响应超时，请稍后重试。'
    if 'server_error' in codes or isinstance(status, int) and not isinstance(status, bool) and status >= 500:
        return '模型服务暂时不可用，请稍后重试。'
    if 'invalid_request' in codes:
        return '模型请求参数无效，请检查模型设置。'
    return '本轮执行失败，请重试。'


def _reasoning_text(text: str, secrets: tuple[str, ...]) -> str:
    for secret in secrets:
        if secret:
            text = text.replace(secret, '[REDACTED]')
    return re.sub(r'\b(?:sk|key|token)-[A-Za-z0-9_.-]+', '[REDACTED]', text, flags=re.IGNORECASE)[:12000].strip()


def normalize_chat_draft(draft, secrets):
    if not isinstance(draft, dict) or draft.get('parent_tool_use_id'):
        return None
    blocks = []
    for block in draft.get('content') or ():
        if not isinstance(block, dict):
            continue
        kind = block.get('type')
        if kind == 'text':
            text = str(block.get('text') or '')
            for secret in secrets:
                if secret:
                    text = text.replace(secret, '[REDACTED]')
            text = text[:30000]
        elif kind == 'thinking':
            text = _reasoning_text(str(block.get('thinking') or ''), secrets)
        else:
            continue
        if text.strip():
            blocks.append({'type': kind, 'text': text})
    return {'content': blocks} if blocks else None


async def studio_chat_frames(service, session_id, meta, limit, current, redactions):
    """Convert the engine's event stream into small, display-only desktop frames."""
    import asyncio
    from contextlib import aclosing, suppress

    initial = await service.list_session_entries(session_id, meta=meta)
    entries = initial['entries']
    status = initial['status']
    cursor = max((entry['seq'] for entry in entries if isinstance(entry.get('seq'), int)), default=-1)
    history_changed = True
    frame_due = 0.0
    last_view = None
    loop = asyncio.get_running_loop()
    async with aclosing(service.stream_entry_events(session_id, meta=meta, after_seq=cursor)) as events:
        pending = asyncio.create_task(anext(events, None))
        try:
            while True:
                if frame_due is not None and loop.time() >= frame_due:
                    if not current():
                        return
                    draft = service.session_manager.get_draft_state(session_id)['draft'] if status == 'running' else None
                    view = {'sessionId': session_id, 'status': status, 'draft': normalize_chat_draft(draft, redactions())}
                    if history_changed:
                        history = normalize_session_entries(entries, redactions())
                        yield {**view, 'entries': history[-limit:], 'hasOlder': len(history) > limit}
                    elif view != last_view:
                        yield view
                    last_view = view
                    frame_due = None
                    history_changed = False
                timeout = 15 if frame_due is None else max(0, frame_due - loop.time())
                if not (await asyncio.wait((pending,), timeout=timeout))[0]:
                    if frame_due is None:
                        if not current():
                            return
                        yield None  # Keep idle connections detectable without re-reading history.
                    continue
                event = pending.result()
                if event is None:
                    return
                pending = asyncio.create_task(anext(events, None))
                if event.event == 'entry':
                    entries.append(event.data)
                    history_changed = True
                elif event.event == 'status':
                    status = event.data['status']
                elif event.event == 'delta':
                    if event.data.get('parent_tool_use_id') or event.data.get('delta_type') == 'input_json_delta':
                        continue
                elif event.event != 'draft':
                    continue
                if frame_due is None:
                    frame_due = loop.time() + 0.06
        finally:
            pending.cancel()
            with suppress(asyncio.CancelledError):
                await pending


_AUDIO_PROPOSALS = {
    'mcp__arcreel__propose_audio_generation': ('audio_order', 'resume_order_id'),
    'mcp__arcreel__propose_audio_batch': ('audio_batch', 'resume_batch_id'),
}


def normalize_session_entries(raw_entries: list[dict], secrets: tuple[str, ...] = ()) -> list[dict]:
    normalized: list[dict] = []
    # Older audio receipts lack an origin entry. Join the original proposal and
    # its typed result by tool_use_id before the desktop history is paginated.
    audio_calls: dict[str, tuple[dict, str]] = {}
    total = len(raw_entries)
    for idx, entry in enumerate(raw_entries):
        if not isinstance(entry, dict):
            continue
        # Subagent transcripts carry parent_tool_use_id and belong inside subagent execution, not main chat.
        if entry.get('parent_tool_use_id'):
            continue
        entry_type = entry.get('type')
        subtype = entry.get('subtype')

        if entry_type == 'tool_result':
            call_id = entry.get('tool_use_id')
            call = audio_calls.pop(call_id, None) if isinstance(call_id, str) else None
            if call and not entry.get('is_error'):
                block, field = call
                try:
                    result = json.loads(entry.get('content', ''))
                except (TypeError, ValueError, RecursionError):
                    continue
                receipt = result.get(field) if isinstance(result, dict) else None
                receipt_id = receipt.get('id') if isinstance(receipt, dict) else None
                if isinstance(receipt_id, str) and re.fullmatch(r'[0-9a-f]{32}', receipt_id):
                    block['audioReceiptId'] = receipt_id
            continue

        if entry_type == 'system':
            if subtype == 'agent_turn_failure':
                msg = agent_failure_message(entry.get('failure'), secrets)
                normalized.append({
                    'uuid': entry.get('uuid'),
                    'type': 'assistant',
                    'subtype': 'error',
                    'content': [{'type': 'text', 'text': msg, 'is_error': True}],
                })
            continue

        if entry_type not in {'user', 'assistant'}:
            continue
        if subtype == 'compact_summary' or entry.get('isMeta'):
            continue
        if entry_type == 'user' and subtype == 'question_answer':
            qa_item = _format_question_answer_entry(entry, secrets)
            if qa_item:
                normalized.append(qa_item)
            continue

        raw_content = entry.get('content', [])
        if isinstance(raw_content, str):
            raw_content = [{'type': 'text', 'text': raw_content}]
        if not isinstance(raw_content, list):
            continue

        if entry_type == 'user':
            combined_text = '\n'.join(str(b.get('text', '')) for b in raw_content if isinstance(b, dict) and b.get('type') == 'text')
            if is_stream_cutoff_retry(combined_text):
                has_later_assistant = any(
                    isinstance(later, dict) and not later.get('parent_tool_use_id') and later.get('type') == 'assistant'
                    for later in raw_entries[idx + 1 : total]
                )
                if has_later_assistant:
                    _drop_superseded_cutoff_assistant(normalized)
                continue
            has_images = any(isinstance(b, dict) and b.get('type') == 'image' for b in raw_content)
            if not has_images and is_synthetic_user_text(combined_text):
                continue

        blocks: list[dict] = []
        had_brief_marker = False
        for block in raw_content:
            if not isinstance(block, dict):
                continue
            btype = block.get('type')
            if btype == 'text':
                raw_text = str(block.get('text', ''))
                if entry_type == 'user':
                    if is_synthetic_user_text(raw_text):
                        continue
                    cleaned, had_marker = clean_user_text(raw_text)
                    had_brief_marker = had_brief_marker or had_marker
                    if not cleaned:
                        continue
                    blocks.append({'type': 'text', 'text': _redact_text(cleaned, secrets)})
                else:
                    cleaned_asst = _redact_text(raw_text.strip(), secrets)
                    if cleaned_asst:
                        blocks.append({'type': 'text', 'text': cleaned_asst})
            elif btype == 'thinking' and entry_type == 'assistant':
                text = _reasoning_text(str(block.get('thinking') or ''), secrets)
                if text:
                    blocks.append({'type': 'thinking', 'text': text})
            elif btype == 'tool_use':
                tool_name = str(block.get('name', '')).strip()
                if not tool_name:
                    continue
                tool_block: dict = {'type': 'tool_use', 'name': tool_name}
                proposal = _AUDIO_PROPOSALS.get(tool_name)
                args, call_id = block.get('input'), block.get('id')
                if proposal and isinstance(args, dict) and not args.get(proposal[1]) and isinstance(call_id, str):
                    audio_calls[call_id] = (tool_block, proposal[0])
                detail = summarize_tool_input(tool_name, block.get('input'), secrets)
                if detail:
                    tool_block['detail'] = detail
                blocks.append(tool_block)
            elif btype == 'image':
                url = thumbnail(block.get('source', {}))
                if url:
                    blocks.append({'type': 'image', 'url': url})
            elif btype == 'agent_failure':
                blocks.append({'type': 'text', 'text': agent_failure_message(block.get('failure', block), secrets), 'is_error': True})

        if not blocks:
            continue

        item: dict = {'uuid': entry.get('uuid'), 'type': entry_type, 'content': blocks}
        if entry_type == 'user':
            uuid_str = str(entry.get('uuid') or '')
            item['rewritable'] = bool(uuid_str) and (uuid_str.startswith('user-') or had_brief_marker)
        normalized.append(item)

    return normalized
