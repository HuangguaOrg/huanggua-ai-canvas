"""Project an original desktop video batch without consulting the newest attempt for a shot."""
import asyncio
import hashlib
import json
from collections import OrderedDict


FUNDING_CODES = {
    'insufficient_user_quota', 'insufficient_subscription_quota',
    'insufficient_token_quota', 'original_credential_unavailable',
}


def delivery_wait_reason(task_id, fallback):
    """Read this attempt's delivery phase without scanning the user's other tasks."""
    from lib.backends.huanggua_diagnostics import _directory
    path = _directory() / (hashlib.sha256(task_id.encode()).hexdigest() + '.json')
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 8192:
            return fallback
        data = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(data, dict) and data.get('task_id') == task_id:
            return {'downloading': 'video_downloading', 'saving': 'video_saving'}.get(data.get('phase'), fallback)
    except (ValueError, OSError, TypeError):
        pass
    return fallback


def original_video_receipt(job_id, journal):
    from lib.backends.huanggua_submission import RECEIPT_PREFIX
    response = journal.get('response')
    if (not isinstance(response, dict) or not isinstance(response.get('id'), str) or not response['id']
            or journal.get('path') not in ('/v1/videos', '/v2/videos') or journal.get('dispatched') is False
            or journal.get('terminal_provider_failure') or not job_id):
        return False
    if job_id.startswith(RECEIPT_PREFIX):
        return job_id[len(RECEIPT_PREFIX):] == journal.get('key')
    return job_id == response['id']


async def has_original_video_receipt(task_id, job_id):
    from lib.backends.huanggua_submission import read_submission
    try:
        journal = await asyncio.to_thread(read_submission, task_id)
    except (ValueError, OSError):
        return False
    return original_video_receipt(job_id, journal or {})


async def settled_video_call(session, task_id):
    from lib.backends.providers import CallStatus
    from lib.db.models.api_call import ApiCall
    from sqlalchemy import select
    query = select(ApiCall.id).where(ApiCall.task_id == task_id, ApiCall.call_type == 'video',
                                     ApiCall.status == CallStatus.SUCCESS).limit(1)
    return (await session.execute(query)).scalar_one_or_none()


async def already_settled_video(ledger, task_id, job_id):
    async with ledger._session_factory() as session:
        settled = await settled_video_call(session, task_id)
    return settled is not None and await has_original_video_receipt(task_id, job_id)


async def saved_original_result(generator, task, job_id):
    if not await already_settled_video(generator.ledger, task['task_id'], job_id):
        return None
    await generator.validate_video_submission_recovery(task['task_id'])
    from lib.artifacts.version_manager import VersionSnapshotCorruptedError
    try:
        return await asyncio.to_thread(archived_after_save_error, task, job_id)
    except (FileNotFoundError, VersionSnapshotCorruptedError):
        # The remote original can still be downloaded when its local copy was lost.
        return None


def archived_after_save_error(task, job_id):
    """Report only the immutable paid snapshot belonging to this execution."""
    from lib.artifacts.version_manager import VersionManager, verify_version_snapshot
    from lib.backends.huanggua_submission import RECEIPT_PREFIX, read_submission
    from lib.project.project_manager import get_project_manager
    from server.services.currency.video_artifact_currency import paid_video_history_result

    if not job_id or job_id.startswith(RECEIPT_PREFIX):
        journal = read_submission(task['task_id']) or {}
        if job_id and job_id[len(RECEIPT_PREFIX):] not in (journal.get('key'), *(journal.get('sealed_attempts') or [])):
            return None
        job_id = (journal.get('response') or {}).get('id')
    if not job_id:
        return None
    kind = 'reference_videos' if task['task_type'] == 'reference_video' else 'videos'
    shot = task['resource_id']
    root = get_project_manager().get_project_path(task['project_name'])
    manager = VersionManager(root)
    for record in reversed(manager.get_versions(kind, shot)['versions']):
        if (record.get('execution_task_id') != task['task_id'] or not record.get('content_digest')
                or record.get('huanggua_job_id') != job_id):
            continue
        path = manager.resolve_snapshot_path(root, kind, record['file'])
        verify_version_snapshot(kind, shot, record, path)
        result = paid_video_history_result(versions=manager, resource_type=kind, resource_id=shot,
                                          version=record['version'], video_uri=None)
        result['local_save_digest'] = record['content_digest']
        return result
    return None


def remember_batch(consent, result):
    tasks = result.get('task_ids_by_unit') or {}
    failures = {f['unit_id'] for f in result.get('enqueue_failures', [])}
    batch = result.get('generation_batch') or {}
    record = {**consent['origin'], 'requestId': consent['request_id'], 'shots': []}
    if session := result.get('origin_session_id'):
        if session != record.get('sessionId'):
            record.pop('anchorEntryId', None)
        record['sessionId'] = session
        if anchor := result.get('origin_entry_id'):
            record['anchorEntryId'] = anchor
    if batch.get('batch_id'):
        record['batchId'] = batch['batch_id']
    for row in result.get('targets', []):
        shot = {'id': row['unit_id'], 'status': row['status']}
        if shot['id'] in tasks:
            shot['taskId'] = tasks[shot['id']]
        elif shot['id'] in failures:
            shot.update(status='failed', reason='镜头未能进入生成队列。')
        elif row['status'] == 'reuse' and type(row.get('artifact_version')) is int:
            shot.update(version=row['artifact_version'], resourceType=row.get('resource_type'))
        if row.get('code'):
            shot['code'] = row['code']
        record['shots'].append(shot)
    return record


class VideoBatchChecks:
    """Bound local decoding work; unchanged video bytes use the persisted result after restart."""
    def __init__(self):
        self.completed = OrderedDict()
        self.running = {}

    def status(self, project, video, digest):
        key = (project, digest)
        if key in self.completed:
            self.completed.move_to_end(key)
            return self.completed[key]
        if key not in self.running and len(self.running) < 2:
            self.running[key] = asyncio.create_task(self._check(key, video))
        return 'checking'

    def retry_unavailable(self, project, digest):
        key = (project, digest)
        if self.completed.get(key) == 'unavailable':
            del self.completed[key]

    async def _check(self, key, path):
        from lib.infra.json_io import atomic_write_json
        from lib.infra.media_probe import probe_video_frame_times
        from lib.video_review.signals import signals_for
        project, digest = key
        cache = project / '.studio-video-checks' / (digest + '.json')
        outcome = 'unavailable'
        try:
            if cache.is_file():
                try:
                    value = json.loads(await asyncio.to_thread(cache.read_text, encoding='utf-8'))
                except (OSError, ValueError):
                    value = None
                if value in ('ok', 'black', 'freeze', 'black_and_freeze'):
                    outcome = value
                    return
            times = await probe_video_frame_times(path)
            if not times:
                return
            signals, _ = await signals_for(path, times, cache_file=cache.with_suffix('.signals.json'))
            outcome = ('black_and_freeze' if signals.black and signals.freeze else 'black' if signals.black
                       else 'freeze' if signals.freeze else 'ok')
            await asyncio.to_thread(atomic_write_json, cache, outcome)
        except (OSError, ValueError, RuntimeError):
            # Missing decoder and unplayable footage need a visible inconclusive result.
            pass
        finally:
            self.running.pop(key, None)
            self.completed[key] = outcome
            if len(self.completed) > 1024:
                self.completed.popitem(last=False)


def _resolve_files(root, records, files):
    from lib.artifacts.version_manager import VersionManager
    from lib.final_cut.basis import version_snapshot
    manager = VersionManager(root)
    resolved = {}
    for kind, shot, version in records:
        if kind not in ('videos', 'reference_videos') or type(version) is not int or version < 1:
            continue
        snapshot = version_snapshot(root, manager, kind, shot, version)
        if snapshot:
            path, record = snapshot
            item = files.get(path.relative_to(root).as_posix())
            if item and item['kind'] == 'video' and record.get('content_digest', item['id']) == item['id']:
                resolved[(kind, shot, version)] = (path, item['id'], record.get('is_current'))
    return resolved


async def batch_cards(binding, owner, session_id, name, root, files, checks, *, request_id=None, bound=None):
    from lib.backends.backend_runtime import summarize_provider_reason
    from lib.backends.huanggua_submission import read_submission
    from lib.db.base import DEFAULT_USER_ID
    from lib.db.engine import async_session_factory
    from lib.db.models.task import Task
    from lib.generation.task_failure import parse_failure
    from sqlalchemy import select

    history = (binding.get('videoBatchHistory') or {}).get(owner) or {}
    records = history.values()
    if request_id is not None:
        records = [history[request_id]] if request_id in history else []
    cards = [{**r, 'shots': [dict(s) for s in r['shots']]} for r in records
             if r.get('sessionId') in (None, session_id)]
    ids = list({s['taskId'] for c in cards for s in c['shots'] if s.get('taskId')})
    rows = {}
    if ids:
        async with async_session_factory() as db:
            # Bound SQL parameters for large episode histories on SQLite.
            for offset in range(0, len(ids), 400):
                stmt = select(Task.task_id, Task.resource_id, Task.task_type, Task.status, Task.wait_reason,
                              Task.result_json, Task.error_message, Task.provider_job_id).where(Task.project_name == name,
                              Task.user_id == DEFAULT_USER_ID, Task.task_id.in_(ids[offset:offset + 400]))
                rows.update((r['task_id'], r) for r in (await db.execute(stmt)).mappings())
    versions = {}
    for card in cards:
        for shot in card['shots']:
            task = rows.get(shot.get('taskId'))
            if task and task['resource_id'] == shot['id'] and task['task_type'] in ('video', 'reference_video'):
                shot['status'] = task['status']
                if task['status'] in ('queued', 'running') and task['wait_reason']:
                    shot['waitReason'] = task['wait_reason']
                    if shot['waitReason'] == 'accepted':
                        shot['waitReason'] = await asyncio.to_thread(delivery_wait_reason, task['task_id'], 'accepted')
                if task['status'] == 'succeeded':
                    data = json.loads(task['result_json'] or '{}') or {}
                    shot['version'] = data.get('version') if isinstance(data, dict) else None
                    shot['resourceType'] = 'videos' if task['task_type'] == 'video' else 'reference_videos'
                    if isinstance(data, dict) and data.get('local_save_digest'):
                        shot['waitReason'] = 'local_save_pending'
                        shot['restoreCategory'] = shot['resourceType']
                elif task['wait_reason'] == 'accepted' or task['status'] == 'failed':
                    try:
                        journal = await asyncio.to_thread(read_submission, task['task_id']) or {}
                    except (OSError, ValueError):
                        journal = {}
                    position = journal.get('queue_position')
                    if shot.get('waitReason') == 'accepted' and journal.get('state') == 'accepted' and type(position) is int and position > 0:
                        shot['queuePosition'] = position
                    failure = parse_failure(task['error_message'])
                    funding = journal.get('video_funding_error')
                    if isinstance(funding, dict):
                        funding = funding.get('code')
                    if journal.get('dispatched') is False and isinstance(funding, str) and funding in FUNDING_CODES:
                        shot['code'] = funding
                    elif task['status'] == 'failed' and (
                        (failure and failure[0] in ('artifact_download_failed', 'media_recovery_required'))
                        or (not failure and original_video_receipt(task['provider_job_id'], journal))
                    ) and not journal.get('terminal_provider_failure'):
                        shot.update(status='recover', waitReason='check_original_order')
                    elif failure and failure[0] == 'provider_rejected':
                        reason = summarize_provider_reason(failure[1].get('provider_reason'))
                        shot['reason'] = reason or '供应商拒绝了请求，未提供详细原因。'
                    elif failure and failure[0] == 'cascade_blocked_dependency':
                        shot['reason'] = '前置镜头失败，当前镜头未能继续。'
                    elif task['status'] == 'failed' and journal.get('terminal_provider_failure'):
                        shot['reason'] = '平台已确认原视频任务失败。'
            elif shot.get('taskId'):
                shot.update(status='reconcile', waitReason='check_original_order')
            if shot.get('version') and shot.get('resourceType'):
                key = (shot['resourceType'], shot['id'], shot['version'])
                versions.setdefault(key, []).append(shot)
            shot.pop('resourceType', None)
    if versions:
        resolved = await asyncio.to_thread(_resolve_files, root, versions, files)
        for key, shots in versions.items():
            for shot in shots:
                if key in resolved:
                    path, digest, current = resolved[key]
                    shot.update(artifactId=digest, check=checks.status(root, path, digest))
                    clip = (bound or {}).get(shot['id'])
                    if current and files.get(clip, {}).get('id') == digest and shot.get('waitReason') == 'local_save_pending':
                        shot.pop('waitReason')
                        shot.pop('restoreCategory', None)
    return cards


async def retry_batch_media(action, data, binding, owner, project, root, files, checks, client):
    from urllib.parse import quote
    from workspace_api import diagnostic_request

    if not isinstance(data, dict) or not isinstance(data.get('request_id'), str) or not data['request_id']:
        raise ValueError('studio_invalid_request')
    cards = await batch_cards(binding, owner, binding.get('session_id'), project, root, files, checks,
                              request_id=data['request_id'])
    shots = cards[0]['shots'] if cards else []
    if action == 'video_batch_recover':
        task_id = data.get('task_id')
        if isinstance(task_id, str) and task_id and any(s.get('taskId') == task_id and s['status'] == 'recover' for s in shots):
            reply = await diagnostic_request(client, 'POST', f'tasks/{quote(task_id, safe="")}/retry-download', {})
            if reply.get('rejected'):
                raise ValueError('studio_video_original_unavailable')
            return {'ok': True}
    elif action == 'video_batch_recheck':
        digest = data.get('artifact_id')
        if isinstance(digest, str) and digest and any(s.get('artifactId') == digest for s in shots):
            checks.retry_unavailable(root, digest)
            return {'ok': True}
    raise ValueError('studio_video_original_unavailable')
