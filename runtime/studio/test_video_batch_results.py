"""Recover the exact approved batch and immutable clip; never contact a live supplier."""
import asyncio
import copy
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx

import video_admission
from video_batch_results import VideoBatchChecks, archived_after_save_error, batch_cards, remember_batch, retry_batch_media
from workspace_api import review_video_schedule


class EstimateFlowTest(unittest.IsolatedAsyncioTestCase):
    async def test_settled_video_can_only_resume_its_own_receipt(self):
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
        from lib.backends.providers import CallStatus
        from video_batch_results import already_settled_video

        db = create_async_engine('sqlite+aiosqlite://')
        try:
            async with db.begin() as session:
                await session.exec_driver_sql('CREATE TABLE api_calls (id INTEGER, task_id TEXT, call_type TEXT, status TEXT)')
                await session.exec_driver_sql('INSERT INTO api_calls VALUES (1, ?, ?, ?)', ('t', 'video', CallStatus.SUCCESS))
            ledger = SimpleNamespace(_session_factory=async_sessionmaker(db))
            receipt = {'path': '/v1/videos', 'response': {'id': 'original'}}
            with patch('lib.backends.huanggua_submission.read_submission', return_value=receipt):
                self.assertTrue(await already_settled_video(ledger, 't', 'original'))
                self.assertFalse(await already_settled_video(ledger, 't', 'different'))
                self.assertFalse(await already_settled_video(ledger, 'unrelated', 'original'))
                receipt['terminal_provider_failure'] = True
                self.assertFalse(await already_settled_video(ledger, 't', 'original'))
        finally:
            await db.dispose()

    def test_save_recovery_uses_only_original_order_and_verified_version(self):
        from lib.artifacts.version_manager import VersionManager, VersionSnapshotCorruptedError
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            versions = VersionManager(root)
            shot = 'E1S42'
            task = dict(project_name='project', resource_id=shot, task_type='video', task_id='original')
            source = root / 'clip.mp4'
            for task_id in ('original', 'newer'):
                source.write_bytes(task_id.encode())
                versions.add_version('videos', shot, '', source_file=source, execution_task_id=task_id,
                                     huanggua_job_id='job-' + task_id)
            with patch('lib.project.project_manager.get_project_manager') as manager:
                manager.return_value.get_project_path.return_value = root
                self.assertIsNone(archived_after_save_error(task, 'job-newer'))
                recovered = archived_after_save_error(task, 'job-original')
                self.assertEqual(recovered['version'], 1)
                self.assertFalse(recovered['selected_current'])
                self.assertEqual(recovered['local_save_digest'], hashlib.sha256(b'original').hexdigest())
                self.assertEqual(versions.get_current_version('videos', shot), 2)
                (root / recovered['file_path']).write_bytes(b'corrupt')
                with self.assertRaises(VersionSnapshotCorruptedError):
                    archived_after_save_error(task, 'job-original')

    async def test_capability_and_approval_receipt_are_explicit(self):
        seen = []
        batch = uuid4().hex
        ack = {'batch_id': batch, 'revision': 1}
        approval = {'project': 'serial', 'expected_revision': 0, 'billing_mode': 'estimate_only',
                    'shots': [{'id': 'E1S13', 'version': 'v1', 'model': 'h3', 'seconds': 4}]}
        def gateway(req):
            if req.method == 'GET':
                return httpx.Response(200, json={'protocol': 1, 'media': ['video'], 'video_admission_v1': True,
                                                'video_estimate_only_v1': True})
            seen.append(json.loads(req.content))
            return httpx.Response(200, json={'success': True, 'data': ack})
        async with httpx.AsyncClient(transport=httpx.MockTransport(gateway)) as remote:
            self.assertEqual(await video_admission.capabilities(remote, {'api_key':'fixture'}), (True, True))
            with self.assertRaisesRegex(ValueError, 'unconfirmed'):
                await video_admission.confirm(remote, 'fixture', 'serial', batch, approval)
            ack['billing_mode'] = 'estimate_only'
            self.assertEqual(await video_admission.confirm(remote, 'fixture', 'serial', batch, approval), ack)
        self.assertEqual(seen, [approval, approval])

    async def test_commit_lost_after_submit_resumes_with_original_chat_and_single_dispatch(self):
        rid = str(uuid4())
        state = {'session_id': 'chat-A'}
        counts = {'confirm': 0, 'submit': 0}
        result = {'generation_batch': {'batch_id': 'engine-1'}, 'task_ids_by_unit': {'E1S13':'task-1'},
                  'targets': [{'unit_id': 'E1S13', 'status': 'ready'}]}
        def put(_, value):
            state.update(copy.deepcopy(value))
        def engine(req):
            body = json.loads(req.content)
            self.assertNotIn('max_total_units', body)
            self.assertNotIn('actual_cost_shots', body)
            self.assertEqual(body['billing_mode'], 'estimate_only')
            if req.url.path.endswith('/confirm'):
                counts['confirm'] += 1
                return httpx.Response(200, json={'confirmation_id': rid})
            if req.url.path.endswith('/submit'):
                counts['submit'] += 1
                self.assertEqual(body['confirmation_id'], rid)
                if counts['submit'] == 1:
                    raise httpx.ReadTimeout('ack lost')
                return httpx.Response(200, json=result)
            return httpx.Response(200, json={'targets': result['targets']})
        origin = AsyncMock(return_value={'sessionId': 'chat-A', 'anchorEntryId':'entry-A'})
        async with httpx.AsyncClient(transport=httpx.MockTransport(engine), base_url='http://local/') as client:
            async def run(data):
                return await review_video_schedule('serial', {'_binding':'a', '_episode':1, 'action':'video_schedule_commit',
                    'data':data}, client, AsyncMock(), AsyncMock(), lambda _: copy.deepcopy(state), put,
                    budget_display=lambda: None, account_scope=lambda: 'owner', confirmation_proof='proof',
                    estimate_only=lambda: True, origin_for=origin)
            data = {'request_id': rid, 'reviewedAccount': 'owner', 'billing_mode':'estimate_only',
                    'expectedSessionId':'chat-A', 'review_token':'scope-proof'}
            with self.assertRaisesRegex(ValueError, 'review_changed'):
                await run({**data, 'recover_only': True})
            self.assertEqual(counts, {'confirm': 0, 'submit': 0})
            with self.assertRaises(httpx.ReadTimeout):
                await run(data)
            with self.assertRaisesRegex(ValueError, 'review_changed'):
                await run({**data, 'recover_only': True})
            self.assertEqual(counts, {'confirm': 1, 'submit': 1})
            state['session_id'] = 'chat-B'
            with self.assertRaisesRegex(ValueError, 'session'):
                await run(data)
            state['session_id'] = 'chat-A'
            await run(data)
            await run(data)
        self.assertEqual(counts, {'confirm':1,'submit':2})
        self.assertEqual(origin.await_count, 1)
        saved = state['videoBatchHistory']['owner'][rid]
        self.assertEqual(saved, {'sessionId':'chat-A','anchorEntryId':'entry-A','requestId':rid,'batchId':'engine-1',
                                 'shots':[{'id':'E1S13','status':'ready','taskId':'task-1'}]})

    async def test_original_result_uses_version_one_even_after_reshoot_and_restart(self):
        import imageio_ffmpeg
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
        from lib.artifacts.version_manager import VersionManager
        from lib.final_cut.basis import version_snapshot
        from lib.db.base import DEFAULT_USER_ID
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            versions = VersionManager(root)
            files, digests = {}, []
            for color in ('black', 'red'):
                path = root / (color + '.mp4')
                subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), '-v', 'error', '-f', 'lavfi', '-i',
                                f'color={color}:s=64x64:d=1', '-pix_fmt','yuv420p',str(path)], check=True)
                version = versions.add_version('videos', 'E1S13', '', source_file=path)
                snapshot, _ = version_snapshot(root, versions, 'videos', 'E1S13', version)
                digest = hashlib.sha256(snapshot.read_bytes()).hexdigest()
                files[snapshot.relative_to(root).as_posix()] = {'id': digest, 'kind':'video'}
                digests.append(digest)
            engine = create_async_engine('sqlite+aiosqlite://')
            try:
                async with engine.begin() as db:
                    await db.exec_driver_sql('CREATE TABLE tasks (task_id TEXT, project_name TEXT, user_id TEXT, resource_id TEXT, task_type TEXT, status TEXT, wait_reason TEXT, result_json TEXT, error_message TEXT, provider_job_id TEXT)')
                    await db.exec_driver_sql('INSERT INTO tasks (task_id,project_name,user_id,resource_id,task_type,status,wait_reason,result_json,error_message) VALUES (?,?,?,?,?,?,?,?,?)', ('t','serial',DEFAULT_USER_ID,'E1S13','video','succeeded',None,'{"version":1}',None))
                saved = remember_batch({'origin':{'sessionId':'a'}, 'request_id':'r'}, {'task_ids_by_unit':{'E1S13':'t'},
                    'targets':[{'unit_id':'E1S13','status':'ready'}]})
                binding = {'videoBatchHistory':{'acct':{'r':saved}}}
                with patch('lib.db.engine.async_session_factory', async_sessionmaker(engine)):
                    for checks in (VideoBatchChecks(), VideoBatchChecks()):
                        async def cards(acct, sid):
                            return await batch_cards(binding, acct, sid, 'serial', root, files, checks)
                        self.assertEqual(await cards('other','a'), [])
                        self.assertEqual(await cards('acct','unrelated'), [])
                        shot = (await cards('acct','a'))[0]['shots'][0]
                        self.assertEqual(shot['artifactId'],digests[0])
                        self.assertNotEqual(shot['artifactId'],digests[1])
                        await asyncio.gather(*checks.running.values())
                        self.assertIn((await cards('acct','a'))[0]['shots'][0]['check'], ('black','black_and_freeze'))
                        binding['session_id'] = 'a'
                        checks.completed[(root, digests[0])] = 'unavailable'
                        with self.assertRaisesRegex(ValueError, 'original_unavailable'):
                            await retry_batch_media('video_batch_recheck', {'request_id':'r','artifact_id':digests[1]},
                                binding, 'acct', 'serial', root, files, checks, None)
                        await retry_batch_media('video_batch_recheck', {'request_id':'r','artifact_id':digests[0]},
                            binding, 'acct', 'serial', root, files, checks, None)
                        self.assertEqual((await cards('acct','a'))[0]['shots'][0]['check'], 'checking')
                        await asyncio.gather(*checks.running.values())
                        self.assertIn((await cards('acct','a'))[0]['shots'][0]['check'], ('black','black_and_freeze'))
                    # A paid history version is playable even if the local project write failed.
                    async with engine.begin() as db:
                        await db.exec_driver_sql("UPDATE tasks SET result_json=? WHERE task_id='t'",
                                                 (json.dumps({'version': 2, 'local_save_digest': digests[1]}),))
                    clip = 'videos/scene_E1S13.mp4'
                    files[clip] = {'id': digests[1], 'kind': 'video'}
                    pending = (await cards('acct', 'a'))[0]['shots'][0]
                    self.assertEqual((pending['version'], pending['restoreCategory'], pending['waitReason']),
                                     (2, 'videos', 'local_save_pending'))
                    bound_cards = await batch_cards(binding, 'acct', 'a', 'serial', root, files, checks,
                                                    bound={'E1S13': clip})
                    self.assertNotIn('waitReason', bound_cards[0]['shots'][0])
                    await asyncio.gather(*checks.running.values())
            finally:
                await engine.dispose()

    async def test_retry_original_download_is_scoped_and_does_not_generate(self):
        from lib.db.base import DEFAULT_USER_ID
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
        db_engine = create_async_engine('sqlite+aiosqlite://')
        try:
            async with db_engine.begin() as db:
                await db.exec_driver_sql('CREATE TABLE tasks (task_id TEXT, project_name TEXT, user_id TEXT, resource_id TEXT, task_type TEXT, status TEXT, wait_reason TEXT, result_json TEXT, error_message TEXT, provider_job_id TEXT)')
                await db.exec_driver_sql('INSERT INTO tasks (task_id,project_name,user_id,resource_id,task_type,status,wait_reason,result_json,error_message) VALUES (?,?,?,?,?,?,?,?,?)',
                    ('original-task','serial',DEFAULT_USER_ID,'E1S13','video','failed',None,None,'[artifact_download_failed]'))
            record = {'sessionId':'original-session', 'requestId':'batch-r', 'shots':[
                {'id':'E1S13', 'taskId':'original-task', 'status':'ready'}]}
            state = {'session_id':'original-session', 'videoBatchHistory':{'owner':{'batch-r':record}}}
            sent = []
            def engine(req):
                sent.append((req.method, req.url.path))
                return httpx.Response(200, json={'task': {'task_id':'original-task'}})
            with tempfile.TemporaryDirectory() as td, patch('lib.db.engine.async_session_factory', async_sessionmaker(db_engine)), patch('lib.backends.huanggua_submission.read_submission', return_value={}):
                async with httpx.AsyncClient(transport=httpx.MockTransport(engine), base_url='http://local/') as client:
                    async def run(owner='owner', req='batch-r', task='original-task'):
                        return await retry_batch_media('video_batch_recover', {'request_id':req, 'task_id':task}, state,
                            owner, 'serial', Path(td), {}, VideoBatchChecks(), client)
                    for invalid in ({'owner':'other'}, {'req':'other'}, {'task':'other-task'}):
                        with self.assertRaisesRegex(ValueError, 'original_unavailable'):
                            await run(**invalid)
                    state['session_id'] = 'other-session'
                    with self.assertRaisesRegex(ValueError, 'original_unavailable'):
                        await run()
                    state['session_id'] = 'original-session'
                    self.assertEqual(await run(), {'ok':True})
                    self.assertEqual(sent, [('POST', '/tasks/original-task/retry-download')])
                    async with db_engine.begin() as db:
                        await db.exec_driver_sql('UPDATE tasks SET error_message=? WHERE task_id=?',
                            ('[provider_rejected] {"provider_reason":"unsupported frame rate"}', 'original-task'))
                    cards = await batch_cards(state, 'owner', 'original-session', 'serial', Path(td), {}, VideoBatchChecks())
                    self.assertEqual(cards[0]['shots'][0]['reason'], 'unsupported frame rate')
                    with self.assertRaisesRegex(ValueError, 'original_unavailable'):
                        await run()
                    self.assertEqual(len(sent), 1)
                    async with db_engine.begin() as db:
                        await db.exec_driver_sql("UPDATE tasks SET error_message='local write failed', wait_reason='accepted', provider_job_id='paid-1'")
                    original = {'path':'/v1/videos', 'response':{'id':'paid-1'}}
                    for journal, expected in ((original, 'recover'), ({**original, 'terminal_provider_failure':True}, 'failed'),
                                              ({**original, 'response':{'id':'other'}}, 'failed')):
                        with patch('lib.backends.huanggua_submission.read_submission', return_value=journal):
                            cards = await batch_cards(state, 'owner', 'original-session', 'serial', Path(td), {}, VideoBatchChecks())
                            shot = cards[0]['shots'][0]
                            self.assertEqual(shot['status'], expected)
                            self.assertNotEqual(shot.get('waitReason'), 'accepted')
        finally:
            await db_engine.dispose()

    def test_engine_receipt_binds_original_turn_across_windows(self):
        consent = {'origin': {'sessionId': 'window-b', 'anchorEntryId': 'later-turn'}, 'request_id': 'r'}
        receipt = {'origin_session_id': 'window-a'}
        self.assertNotIn('anchorEntryId', remember_batch(consent, receipt))
        receipt['origin_entry_id'] = 'original-turn'
        saved = remember_batch(consent, receipt)
        self.assertEqual((saved['sessionId'], saved['anchorEntryId']), ('window-a', 'original-turn'))
