"""Resolve one explicit Harness task range without changing the project identity map."""
from typing import NamedTuple

from project_scope import resolve_scope


def task_episodes(body):
    rows = body.get('targets')
    if rows is None:  # v1 desktop submissions and existing workspace actions.
        return [dict(body)]
    allowed = body.get('episodeIds', [body.get('episodeId')])
    if not isinstance(rows, list) or not 0 < len(rows) <= len(allowed):
        raise ValueError('studio_task_range_invalid')
    seen, targets = set(), []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('studio_task_range_invalid')
        episode, title, source, lock = (row.get(k) for k in ('id', 'title', 'sourceText', 'nativeVideoResolution'))
        size = row.get('resolvedVideoResolution')
        if (not isinstance(episode, str) or episode not in allowed or episode in seen
                or not isinstance(title, str) or len(title) > 200 or not isinstance(source, str)
                or len(source) > 300000 or any(v is not None and (not isinstance(v, str) or not 0 < len(v) <= 32) for v in (size, lock))
                or (lock and size and lock != size)):
            raise ValueError('studio_task_range_invalid')
        targets.append({**body, 'episodeId': episode, 'episodeTitle': title, 'sourceText': source,
                        'nativeVideoResolution': lock, 'resolvedVideoResolution': size})
        seen.add(episode)
    if body.get('contentMode') == 'ad' and len(targets) != 1:
        raise ValueError('studio_task_range_invalid')
    return targets


def project_busy(service, name):
    # A queued message may be undelivered even while its session awaits user action.
    manager = service.session_manager
    return any(s.project_name == name and (s.status == 'running' or manager.get_queued_messages_snapshot(sid))
               for sid, s in manager.sessions.items())


def resolve_targets(data, projects_dir, name, targets):
    for target in targets:
        resolved, number, _, mapping = resolve_scope(data, projects_dir, target)
        if resolved != name or mapping.get('deleted'):
            raise ValueError('studio_invalid_project')
        target['_episode'] = number


def video_setting(target, chosen, spec, ref, error):
    lock = target.get('resolvedVideoResolution') or target.get('nativeVideoResolution')
    if error:
        return {'unavailable': error}
    if not chosen or not spec:
        return None
    if lock and not spec.get('seconds_by_resolution', {}).get(lock):
        return {'unavailable': 'studio_video_resolution_conflict'}
    size = lock or spec.get('default_resolution')
    if size:
        return {'ref': ref, 'resolution': size, 'managed': spec['spec_status'] == 'available'}
    return None


def use_video_scheduler(engine_available, negotiated, persisted):
    return engine_available and (negotiated is True or negotiated is None and persisted)


def enable_project_video_schedule(manager, name, estimate_only=False):
    """A negotiated old project can review its original orders before loading any new model."""
    if not manager.project_exists(name):
        raise ValueError('studio_script_required')
    project = manager.load_project(name)
    if (project.get('desktop_video_admission_v1') is not True
            or bool(project.get('desktop_video_estimate_only_v1')) != estimate_only):
        def enable(current):
            current['desktop_video_admission_v1'] = True
            if estimate_only:
                current['desktop_video_estimate_only_v1'] = True
            else:
                current.pop('desktop_video_estimate_only_v1', None)
        manager.update_project(name, enable)


class EpisodeVideos(NamedTuple):
    script: str
    bound: dict[str, str | None]
    task_type: str
    legacy_ids: tuple[str, ...]
    scheduling: bool


def episode_video_bindings(manager, name, episode, files):
    """Use the selected episode script and the files inspected by the artifact importer."""
    from lib.artifacts.artifact_manifest import ArtifactKey, ProjectArtifactManifestAdapter
    from lib.episode.episode_ids import item_id_episode
    from lib.script.script_editor import resolve_items

    if not manager.project_exists(name):
        return EpisodeVideos('', {}, 'video', (), False)
    project = manager.load_project(name)
    selected = next((e for e in project.get('episodes', []) if e.get('episode') == episode), {})
    script = (selected.get('script_file') or '').removeprefix('scripts/')
    scheduling = project.get('desktop_video_admission_v1') is True
    if not script or 'scripts/' + script not in files:
        return EpisodeVideos(script, {}, 'video', (), scheduling)
    items, id_field, kind = resolve_items(manager.load_script_readonly(name, script))
    registered = ProjectArtifactManifestAdapter(manager.get_project_path(name)).snapshot_entries()
    bound = {}
    for item in items:
        if not isinstance(item, dict) or not item.get(id_field):
            continue
        shot = str(item[id_field])
        clip = (item.get('generated_assets') or {}).get('video_clip')
        entry = registered.get(ArtifactKey.episode_video(episode, shot))
        file = files.get(clip) if isinstance(clip, str) else None
        valid = (file and file['kind'] == 'video' and entry and entry.artifact_path == clip
                 and (entry.content is None or entry.content.digest == file['id']))
        bound[shot] = clip if valid else None
    task_type = 'reference_video' if kind == 'video_units' else 'video'
    single_episode = len(project.get('episodes', [])) == 1
    legacy_ids = tuple(shot for shot in bound if single_episode or item_id_episode(shot) == episode)
    return EpisodeVideos(script, bound, task_type, legacy_ids, scheduling)


def can_cancel_video(status, reason, receipt, authorization, owner):
    if status != 'queued' or (authorization is not None and
            (not isinstance(authorization, dict) or not owner or authorization.get('account_scope') != owner)):
        return False
    if reason in {'media_capacity_busy', 'waiting_price', 'confirmation_required', 'confirmation_renewed', 'refreshing_references'}:
        return True
    return not receipt and reason not in {'accepted', 'check_original_order', 'artifact_download_pending'}


async def current_video_tasks(name, selection, owner, files):
    """Read one attempt per shot across the whole ledger, including pre-upgrade orders.

    Poll/update time belongs to each attempt's history. Only creation order can
    identify the selected attempt after an old supplier response arrives late.
    """
    script, bound = selection.script, selection.bound
    if not bound:
        return []
    import asyncio
    import json
    from sqlalchemy import and_, func, literal, or_, select
    from lib.db.base import DEFAULT_USER_ID
    from lib.db.engine import async_session_factory
    from lib.db.models.task import Task
    from lib.generation.task_failure import parse_failure

    rank = func.row_number().over(partition_by=Task.resource_id, order_by=(Task.queued_at.desc(), Task.task_id.desc()))
    attempts = select(Task.task_id, rank.label('position')).where(
        Task.project_name == name, Task.user_id == DEFAULT_USER_ID, Task.task_type == selection.task_type,
        Task.resource_id.in_(list(bound)), or_(
            Task.script_file.in_((script, 'scripts/' + script, './' + script, './scripts/' + script)),
            and_(or_(Task.script_file.is_(None), Task.script_file == ''), Task.resource_id.in_(selection.legacy_ids)),
        ),
    ).subquery()
    latest = select(
        Task.task_id, Task.resource_id, Task.task_type, Task.status, Task.error_message, Task.provider_job_id,
        Task.payload_json, Task.result_json, getattr(Task, 'wait_reason', literal(None)).label('wait_reason'),
    ).join(attempts, Task.task_id == attempts.c.task_id).where(attempts.c.position == 1)
    async with async_session_factory() as session:
        rows = (await session.execute(latest)).mappings().all()

    display = {}
    for row in rows:
        status, reason = row['status'], row['wait_reason']
        if status in ('failed', 'succeeded', 'cancelled'):
            reason = None
        elif reason == 'accepted':
            from video_batch_results import delivery_wait_reason
            reason = await asyncio.to_thread(delivery_wait_reason, row['task_id'], reason)
        if status == 'succeeded':
            clip = bound[row['resource_id']]
            try:
                data = json.loads(row['result_json'] or '{}')
            except (ValueError, TypeError):
                data = None
            digest = data.get('local_save_digest') if isinstance(data, dict) else None
            if digest and files.get(clip, {}).get('id') != digest:
                status, reason = 'local_save_pending', 'local_save_pending'
            elif not clip:
                status, reason = 'reconcile', 'check_original_order'
        if status == 'failed':
            error = parse_failure(row['error_message'] or '')
            if error and error[0] == 'artifact_download_failed':
                reason = 'awaiting_artifact' if row['provider_job_id'] else 'check_original_order'
            elif error and error[0] == 'media_recovery_required':
                reason = 'check_original_order'
            elif not error and row['provider_job_id']:
                from video_batch_results import has_original_video_receipt
                if await has_original_video_receipt(row['task_id'], row['provider_job_id']):
                    reason = 'original_video_recoverable'
        item = {key: row[key] for key in ('task_id', 'resource_id', 'task_type')}
        # Expose only recognized display fields. Error details/credentials and receipts stay in the engine.
        cancellable = False
        if status == 'queued':
            try:
                authorization = json.loads(row['payload_json'] or '{}').get('video_authorization')
                cancellable = can_cancel_video(status, reason, row['provider_job_id'], authorization, owner)
            except (ValueError, AttributeError):
                pass  # An unreadable legacy payload cannot authorize cancellation.
        item.update(status=status, wait_reason=reason, cancellable=cancellable)
        if reason in {'accepted', 'waiting_price', 'confirmation_required'}:
            from lib.backends.huanggua_submission import read_submission
            try:
                journal = await asyncio.to_thread(read_submission, row['task_id'])
                if reason == 'accepted' and journal and journal.get('state') == 'accepted':
                    position = journal.get('queue_position')
                    if type(position) is int and 1 <= position <= 2**31 - 1:
                        item['queue_position'] = position
                budget = (journal or {}).get('video_budget') or {}
                code = budget.get('code')
                if reason in {'waiting_price', 'confirmation_required'} and code in {
                            'media_price_unavailable', 'media_budget_exceeded', 'media_bounded_quote_required',
                            'media_batch_authorization_required'}:
                    item['video_budget'] = {'code': code, **{k: v for k, v in budget.items()
                        if k in ('quote_quota', 'remaining_quota', 'additional_quota', 'limit_quota')
                        and type(v) is int and 0 <= v <= 2**53 - 1}}
            except (OSError, ValueError, TypeError, AttributeError):
                pass  # Missing details do not change the actual waiting state.
        display[row['resource_id']] = item
    for key, clip in bound.items():
        if key not in display and clip:
            display[key] = {'task_id': f'bound:{script}:{key}', 'resource_id': key,
                            'task_type': selection.task_type,
                            'status': 'succeeded', 'cancellable': False}
    return [display[key] for key in bound if key in display]
