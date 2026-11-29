"""Resolve one explicit Harness task range without changing the project identity map."""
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
