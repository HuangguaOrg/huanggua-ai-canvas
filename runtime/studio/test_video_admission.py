"""Simulated platform contract through the desktop transport (no live credentials)."""
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx

sys.path.insert(0, str(Path(__file__).parent))
import media_staging
import video_admission


class BudgetTest(unittest.IsolatedAsyncioTestCase):
    async def test_distinct_video_and_launcher_credentials_and_confirmation_readback(self):
        batch = uuid4().hex
        selected = {'project':'station', 'expected_revision':0, 'limit_quota':15,
                    'shots':[{'id':'S3','model':'h3','version':'a'*64,'seconds':4,'allow_actual':False}]}
        sent = []
        def handle(req):
            import json
            sent.append((req.method, req.url.path, req.headers.get('Authorization')))
            if req.url.path.endswith('capabilities'):
                return httpx.Response(200,json={'protocol':1,'media':['video'],'video_admission_v1':True})
            if req.url.path == '/api/status':
                return httpx.Response(200, json={'data': {
                    'quota_per_unit': 500000, 'quota_display_type': 'CUSTOM',
                    'custom_currency_symbol': '￥', 'custom_currency_exchange_rate': 1,
                }})
            self.assertEqual(json.loads(req.content),selected)
            return httpx.Response(200,json={'success':True,'data':{'batch_id':batch,'revision':1,'limit_quota':15}})
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as remote:
            self.assertTrue(await video_admission.negotiate(remote, {'api_key':'video-fixture'}))
            self.assertEqual(await video_admission.budget_display(remote), {
                'quota_per_usd': 500000, 'symbol': '￥', 'amount_per_usd': '1',
            })
            receipt = await video_admission.confirm(remote,'launcher-fixture','station',batch,selected)
        self.assertEqual(receipt['revision'],1)
        self.assertEqual(sent, [('GET','/v1/media/submissions/capabilities','Bearer video-fixture'),
                                ('GET','/api/status',None),('PUT','/api/arcreel/video-batches/'+batch,'Bearer launcher-fixture')])
        for status, body in [(302,{}),(200,{'success':True,'data':{**receipt,'batch_id':uuid4().hex}}),
                             (200,{'success':True,'data':{**receipt,'limit_quota':16}})]:
            async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _:httpx.Response(status,json=body))) as remote:
                with self.assertRaises(ValueError):
                    await video_admission.confirm(remote,'fixture','station',batch,selected)

    async def test_budget_display_follows_platform_rate_and_rejects_missing_currency(self):
        for fields, expected in (
            ({'quota_display_type': 'CNY', 'usd_exchange_rate': 7.26}, ('¥', '7.26')),
            ({'quota_display_type': 'USD'}, ('$', '1')),
            ({'quota_display_type': 'TOKENS'}, ('', '500000')),
            ({'quota_display_type': 'CNY', 'usd_exchange_rate': 0}, None),
            ({}, None),
        ):
            with self.subTest(fields=fields):
                def handle(_):
                    return httpx.Response(200, json={'data': {'quota_per_unit': 500000, **fields}})
                async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as remote:
                    display = await video_admission.budget_display(remote)
                self.assertEqual(None if display is None else (display['symbol'], display['amount_per_usd']), expected)

    async def test_source_modes_emit_distinct_fields_and_reject_before_staging(self):
        from lib.generation import generation_queue
        from lib.project import project_manager
        from lib.script.reference_video import execution_checkpoint

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            task = {'task_id':'test-id','project_name':'station'}
            backend = SimpleNamespace(model='h3',client=httpx.AsyncClient)
            variant = {'resolution':'768p', 'seconds':[4], 'first_frame':'first_or_pair', 'max_images':4,
                       'max_audio':0, 'frames_with_images':False, 'frames_with_audio':False,
                       'frames_count_as_images':True, 'max_total_media':4}
            manager = SimpleNamespace(get_project_path=lambda _:root)
            queue = SimpleNamespace(get_task=AsyncMock(return_value=task))
            async def stage(_backend,_client, path, **_kw):
                return 'https://supplier.invalid/media/'+path.name
            req = SimpleNamespace(model='h3',prompt='station',duration_seconds=4,aspect_ratio='16:9',resolution='768p',
                                  start_image=root/'tail.png',end_image=None,reference_images=[],reference_audio_files=[],task_id='test-id')
            with (patch.object(project_manager,'get_project_manager',return_value=manager),
                  patch.object(generation_queue,'get_generation_queue',return_value=queue),
                  patch.object(execution_checkpoint,'load_task_video_checkpoint') as load,
                  patch.object(media_staging,'stage_media_to_huanggua',side_effect=stage) as upload):
                load.return_value = SimpleNamespace(media=[SimpleNamespace(role='start_image',logical_type='shot_tail')])
                single = await media_staging.scheduled_video_payload(backend, req, task, {'input_variants':[variant]})
                self.assertEqual(single['first_frame'],'https://supplier.invalid/media/tail.png')
                self.assertEqual(single['video_mode'],'frames')
                self.assertNotIn('images',single)
                upload.reset_mock()
                for variants in ([], [{**variant,'first_frame':'pair_required'}], [{**variant,'frame_aspect_ratio':'adaptive'}]):
                    with self.assertRaises(ValueError):
                        await media_staging.scheduled_video_payload(backend, req, task, {'input_variants':variants})
                upload.assert_not_awaited()
                req.end_image = root/'end.png'
                paired = await media_staging.scheduled_video_payload(backend, req, task, {'input_variants':[{**variant,'first_frame':'pair_required'}]})
                self.assertEqual(paired['end_frame'], 'https://supplier.invalid/media/end.png')
                req.end_image = None
                req.reference_images = [root/'selected.png']
                upload.reset_mock()
                with self.assertRaises(ValueError):
                    await media_staging.scheduled_video_payload(backend, req, task, {'input_variants':[variant]})
                upload.assert_not_awaited()
                req.start_image = None
                req.reference_images = [root/'selected.png',root/'tail.png']
                load.return_value = SimpleNamespace(media=[SimpleNamespace(role='reference_image',logical_type='shot_tail')])
                ordinary = await media_staging.scheduled_video_payload(backend, req, task, {'input_variants':[variant]})
                self.assertEqual(ordinary['images'], ['https://supplier.invalid/media/selected.png','https://supplier.invalid/media/tail.png'])
                self.assertNotIn('first_frame', ordinary)

    async def test_paused_original_task_only_runs_on_its_approved_video_account(self):
        from lib.generation.video_admission import VideoTaskDeferred

        original = video_admission.account_scope('original-fixture')
        task = {'payload':{'video_authorization':{'account_scope':original}}}
        perform = AsyncMock(return_value='original task')
        for current in (None, video_admission.account_scope('other-fixture')):
            with self.assertRaises(VideoTaskDeferred):
                await media_staging.wrap_task_executor(perform, lambda: current)(task)
        perform.assert_not_awaited()
        self.assertEqual(await media_staging.wrap_task_executor(perform, lambda: original)(task), 'original task')
