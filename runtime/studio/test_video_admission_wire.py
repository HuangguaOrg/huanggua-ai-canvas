"""Exercise the installed desktop backend and its import overlay with a simulated gateway."""
import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4


class InstalledVideoAdmissionTest(unittest.TestCase):
    def test_confirm_upload_and_receive_202_on_the_installed_video_route(self):
        # The overlay must be installed before the first engine import, just as in desktop_bridge.
        with tempfile.TemporaryDirectory() as data:
            subprocess.run([sys.executable, '-B', __file__], check=True, timeout=90,
                           env={**os.environ, 'ARCREEL_DATA_DIR': data})


async def round_trip():
    import httpx
    from PIL import Image
    import media_staging
    import video_admission
    import video_specs
    from shot_media import install_ratio_support

    engine = Path(os.environ['HUANGGUA_STUDIO_ENGINE']).resolve()
    sys.path.insert(0, str(engine))
    install_ratio_support(engine)
    from lib.backends.backend_runtime import install_provider_job_id_store
    from lib.backends.huanggua import HuangguaVideoBackend, VideoGenerationRequest
    from lib.backends.huanggua_submission import read_submission
    from lib.generation import generation_queue
    from lib.generation.video_admission import VideoTaskDeferred, video_admission_scope
    from lib.project import project_manager
    from lib.script.reference_video import execution_checkpoint

    root = Path(os.environ['ARCREEL_DATA_DIR'])
    tail = root / 'tail.png'
    Image.new('RGB', (64, 36), (2, 90, 211)).save(tail)
    model, shot, task_id = 'h3', 'E1S03', 'wire-test'
    batch, version = uuid4().hex, 'f' * 64
    authorization = {'batch_id': batch, 'shot_id': shot, 'shot_version': version,
                     'account_scope': video_admission.account_scope('video-fixture')}
    plan = {'project': 'station', 'expected_revision': 0, 'limit_quota': 23, 'shots': [
        {'id': shot, 'version': version, 'model': model, 'seconds': 4, 'allow_actual': False}]}
    frozen = {'managed': True, 'ref': 'huanggua-video/h3', 'resolution': '768p', 'ratio': '16:9'}
    task = {'task_id': task_id, 'project_name': 'station', 'resource_id': shot,
            'payload': {'video_authorization': authorization, 'desktop_video': frozen}}
    staged_path = '/api/studio/media/1/' + 'a' * 48 + '.png'
    staged_url = video_specs.ORIGIN + staged_path
    modes = [{'resolution': '768p', 'seconds': [4], 'first_frame': 'first_only',
              'frames_count_as_images': True, 'max_images': 1, 'max_total_media': 1,
              'max_audio': 0, 'frames_with_images': False, 'frames_with_audio': False}]
    calls = []
    created = []

    def gateway(request):
        path = request.url.path
        assert request.url.host == 'huanggua.my'
        calls.append((request.method, path))
        if request.method == 'PUT' and path == '/api/arcreel/video-batches/' + batch:
            assert request.headers['Authorization'] == 'Bearer launcher-fixture'
            assert json.loads(request.content) == plan
            return httpx.Response(200, json={'success': True, 'data': {
                'batch_id': batch, 'revision': 1, 'limit_quota': 23}})
        if path == staged_path:
            assert request.headers['Range'] == 'bytes=0-0'
            return httpx.Response(206, headers={'Content-Type': 'image/png'}, content=b'\x89')
        assert request.headers['Authorization'] == 'Bearer video-fixture'
        if path == '/v1/media/submissions/capabilities':
            return httpx.Response(200, json={'protocol': 1, 'media': ['image', 'video'], 'video_admission_v1': True})
        if path == '/v1/models/h3':
            return httpx.Response(200, json={'id': model, 'kind': 'video', 'display_name': 'H3',
                                 'spec_status': 'available', 'default_resolution': '768p',
                                 'seconds_by_resolution': {'768p': [4]}, 'input_variants': modes})
        if path == '/v1/media/uploads':
            assert tail.read_bytes() in request.content
            return httpx.Response(200, json={'url': staged_url, 'expires_at': time.time() + 3600})
        if request.method == 'POST' and path == '/v1/videos':
            assert request.headers['X-Huanggua-Media-Protocol'] == request.headers['X-Huanggua-Video-Admission'] == '1'
            assert [request.headers['X-Huanggua-Video-' + name] for name in ('Batch', 'Shot', 'Version')] == [batch, shot, version]
            assert json.loads(request.content) == {'model': model, 'seconds': 4, 'aspect_ratio': '16:9',
                'resolution': '768p', 'prompt': 'continue shot one', 'first_frame': staged_url, 'video_mode': 'frames'}
            created.append(request.headers['Idempotency-Key'])
            return httpx.Response(202, headers={'X-Huanggua-Media-Protocol': '1', 'X-Huanggua-Video-Admission': '1'},
                                  json={'object': 'media.submission', 'id': created[0], 'accepted': True, 'status': 'processing'})
        if created and path == '/v1/media/submissions/' + created[0]:
            return httpx.Response(200, headers={'X-Huanggua-Media-Protocol': '1'},
                json={'object': 'media.submission', 'id': created[0], 'status': 'completed',
                      'response_status': 200, 'response': {'id': 'original-vendor-job'}})
        raise AssertionError(f'unexpected request {request.method} {path}')

    transport = httpx.MockTransport(gateway)
    media_staging.install_huanggua_staging(engine, lambda kind: [model] if kind == 'video' else [])
    backend = HuangguaVideoBackend(api_key='video-fixture', base_url=video_specs.ORIGIN, model=model, transport=transport)
    async with backend.client() as remote:
        assert await video_admission.negotiate(remote, {'api_key': 'video-fixture'})
        assert (await video_admission.confirm(remote, 'launcher-fixture', 'station', batch, plan))['revision'] == 1

    store = SimpleNamespace(persist_provider_job_id=AsyncMock())
    install_provider_job_id_store(lambda: store)
    request = VideoGenerationRequest(prompt='continue shot one', output_path=root/'out.mp4', duration_seconds=4,
        aspect_ratio='16:9', resolution='768p', start_image=tail, project_name='station', task_id=task_id)
    ctx = media_staging.CURRENT_TASK.set(task)
    try:
        with (patch.object(generation_queue, 'get_generation_queue', return_value=SimpleNamespace(get_task=AsyncMock(return_value=task))),
              patch.object(project_manager, 'get_project_manager', return_value=SimpleNamespace(get_project_path=lambda name: root)),
              patch.object(execution_checkpoint, 'load_task_video_checkpoint',
                           return_value=SimpleNamespace(media=[SimpleNamespace(role='start_image', logical_type='shot_tail')])),
              video_admission_scope(required=True, polling=False, authorization=authorization)):
            try:
                await backend.generate(request)
            except VideoTaskDeferred as pending:
                assert pending.wait_reason == 'accepted' and pending.receipt_id == 'hgsub_' + created[0]
            else:
                raise AssertionError('accepted creation did not release the local submit slot')
    finally:
        media_staging.CURRENT_TASK.reset(ctx)
    assert len(created) == 1
    receipt = read_submission(task_id)
    assert receipt['key'] == created[0] and receipt['path'] == '/v1/videos'
    assert store.persist_provider_job_id.await_args.args[:2] == (task_id, 'hgsub_' + created[0])
    async with backend.client() as remote:
        for _ in range(2):
            assert await backend.submissions.resume(remote, task_id, created[0]) == {'id': 'original-vendor-job'}
    assert calls.count(('GET', '/v1/media/submissions/' + created[0])) == 1
    assert calls.count(('POST', '/v1/media/uploads')) == calls.count(('POST', '/v1/videos')) == 1


if __name__ == '__main__':
    asyncio.run(round_trip())
