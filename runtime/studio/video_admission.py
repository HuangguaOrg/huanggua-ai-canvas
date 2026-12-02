"""Authenticated platform contract for scheduled short-drama videos."""
from __future__ import annotations

import hashlib
from decimal import Decimal
from uuid import UUID

import httpx

import video_specs


def account_scope(video_key):
    if not video_key:
        return None
    return hashlib.sha256(b'studio-video-approval-v1\0' + video_key.encode()).hexdigest()[:32]


def check_task_account(task, scope):
    approval = (task.get('payload') or {}).get('video_authorization')
    if approval is not None and (not scope or approval.get('account_scope') != scope):
        from lib.generation.video_admission import VideoTaskDeferred
        raise VideoTaskDeferred('check_original_order', 60)


async def capabilities(remote, video):
    """An unreachable capabilities service is distinguishable from an older platform."""
    url = video_specs.ORIGIN + '/v1/media/submissions/capabilities'
    try:
        response = await remote.get(url, headers={'Authorization': 'Bearer ' + video['api_key']}, follow_redirects=False)
        if response.status_code == 404:
            return False, False
        response.raise_for_status()
        body = response.json()
        if not isinstance(body, dict) or body.get('protocol') != 1 or 'video' not in (body.get('media') or []):
            return False, False
        admission = body.get('video_admission_v1') is True
        return admission, admission and body.get('video_estimate_only_v1') is True
    except (httpx.HTTPError, ValueError, TypeError):
        return None, False


async def negotiate(remote, video):
    admission, _ = await capabilities(remote, video)
    return admission


async def budget_display(remote):
    try:
        response = await remote.get(video_specs.ORIGIN + '/api/status', follow_redirects=False)
        response.raise_for_status()
        status = response.json()['data']
        quota = status['quota_per_unit']
        if type(quota) not in (int, float) or not 1 <= quota <= 2**53 - 1 or int(quota) != quota:
            return None
        display = status.get('quota_display_type')
        if display == 'CNY':
            symbol, rate = '¥', status['usd_exchange_rate']
        elif display == 'CUSTOM':
            custom_symbol = status.get('custom_currency_symbol')
            symbol = (custom_symbol.strip() if isinstance(custom_symbol, str) else '') or '¤'
            custom_rate = status.get('custom_currency_exchange_rate')
            rate = custom_rate if type(custom_rate) in (int, float) and custom_rate > 0 else 1
        elif display == 'USD':
            symbol, rate = '$', 1
        elif display == 'TOKENS':
            symbol, rate = '', quota
        else:
            return None
        if type(rate) not in (int, float) or not 0 < rate <= 2**53 - 1:
            return None
        return {
            'quota_per_usd': int(quota),
            'symbol': symbol,
            'amount_per_usd': format(Decimal(str(rate)).normalize(), 'f'),
        }
    except (KeyError, TypeError, ValueError, httpx.HTTPError):
        return None


async def confirm(remote, session, project_name, batch_id, approval):
    if UUID(batch_id).hex != batch_id or approval.get('project') != project_name:
        raise ValueError('studio_video_batch_identity_mismatch')
    url = video_specs.ORIGIN + '/api/arcreel/video-batches/' + batch_id
    result = await remote.put(url, headers={'Authorization': 'Bearer ' + session}, json=approval, follow_redirects=False)
    if result.status_code == 409:
        raise ValueError('studio_video_batch_conflict')
    if not result.is_success:
        raise ValueError('studio_video_batch_unconfirmed')
    envelope = result.json()
    receipt = envelope.get('data') if isinstance(envelope, dict) and envelope.get('success') is True else None
    if (not isinstance(receipt, dict) or receipt.get('batch_id') != batch_id
            or type(receipt.get('revision')) is not int or receipt['revision'] != approval['expected_revision'] + 1):
        raise ValueError('studio_video_batch_unconfirmed')
    if approval.get('billing_mode') == 'estimate_only':
        if receipt.get('billing_mode') != 'estimate_only':
            raise ValueError('studio_video_batch_unconfirmed')
    elif type(receipt.get('limit_quota')) is not int or receipt['limit_quota'] != approval['limit_quota']:
        raise ValueError('studio_video_batch_unconfirmed')
    return receipt
