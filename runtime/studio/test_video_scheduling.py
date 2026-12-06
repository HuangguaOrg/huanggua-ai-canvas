"""An isolated renderer-facing ledger and mocked engine wire; no provider/network credentials."""
import asyncio
import base64
import hashlib
import json
import os
import subprocess
import sys
import time
import tempfile
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
import unittest
import urllib.error
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import httpx
import imageio_ffmpeg

from runtime.studio.test_bridge import BridgeTest
from task_scope import enable_project_video_schedule, use_video_scheduler
from workspace_api import review_video_schedule, validate_desktop_shot


class SubmissionDialogTest(unittest.IsolatedAsyncioTestCase):
    async def exercise(self, initial, *, lose_first_ack=False):
        binding = {}
        calls, headers = [], []
        connect = AsyncMock()
        prepare = AsyncMock()
        ambiguous = lose_first_ack
        def transport(request):
            nonlocal ambiguous
            stage = request.url.path.split('/')[-1]
            data = json.loads(request.content)
            calls.append((stage, data))
            headers.append(request.headers.get('X-Studio-Video-Confirmation'))
            if stage == 'preview':
                result = {'targets': [{'unit_id': 'S1', 'status': initial}], 'plan_revision': 3}
            elif stage == 'confirm':
                result = {'confirmation_id': 'engine-receipt'}
            else:
                if ambiguous:
                    ambiguous = False
                    raise httpx.ReadTimeout('lost response')
                result = {'task_ids_by_unit': {'S1': 'same-original-task'}}
            return httpx.Response(200, json=result)
        def save(_, value):
            binding.clear()
            binding.update(json.loads(json.dumps(value)))
        async with httpx.AsyncClient(transport=httpx.MockTransport(transport), base_url='http://isolated/') as client:
            display = {'quota_per_usd': 500000, 'symbol': '￥', 'amount_per_usd': '1'}
            async def action(data):
                return await review_video_schedule('project', {'action': 'video_schedule_commit', '_binding': 'episode',
                    '_episode': 1, 'data': data}, client, connect, prepare, lambda _: dict(binding), save,
                    budget_display=lambda: display, account_scope=lambda: 'video-A', confirmation_proof='desktop-test-only')
            inputs = {'request_id': 'same', 'ids': ['S1'], 'plan_revision': 3, 'max_total_units': 1234,
                      'actual_cost_shots': [], 'review_token': 'frozen-snapshot', 'reviewedBudgetDisplay': display, 'reviewedAccount': 'video-A', 'confirmation_id': 'injected', 'desktop_proof': 'injected'}
            if lose_first_ack:
                with self.assertRaises(httpx.ReadTimeout):
                    await action(inputs)
                self.assertIn('video-A', binding['videoCommits'])
                self.assertEqual(binding['videoCommits']['video-A']['confirmation_id'], 'engine-receipt')
                with self.assertRaisesRegex(ValueError, 'commit_pending'):
                    await action({'request_id': 'different'})
                result = await action({'request_id': 'same'})
            else:
                result = await action(inputs)
        self.assertEqual(result['task_ids_by_unit']['S1'], 'same-original-task')
        self.assertFalse(binding.get('videoCommits'))
        return calls, headers, connect, prepare

    async def test_reopen_reuses_receipt_and_cannot_repeat_or_expand_paid_confirmation(self):
        calls, headers, _, _ = await self.exercise('ready', lose_first_ack=True)
        self.assertEqual([x for x, _ in calls], ['preview', 'preview', 'confirm', 'submit', 'submit'])
        self.assertEqual(headers, [None, None, 'desktop-test-only', None, None])
        self.assertEqual(calls[-1], calls[-2])
        self.assertEqual(calls[-1][1]['confirmation_id'], 'engine-receipt')
        self.assertNotIn('max_total_units', calls[-1][1])
        self.assertEqual(calls[2][1]['max_total_units'], 1234)
        self.assertNotIn('desktop_proof', calls[2][1])
        self.assertEqual(calls[2][1]['review_token'], 'frozen-snapshot')
        self.assertNotIn('reviewedAccount', calls[2][1])
        self.assertNotIn('reviewedBudgetDisplay', calls[2][1])

    async def test_changed_budget_display_requires_a_new_review_before_authorization(self):
        current_display = {'quota_per_usd': 500000, 'symbol': '￥', 'amount_per_usd': '7.26'}
        calls = []
        def transport(request):
            calls.append(request.url.path.split('/')[-1])
            return httpx.Response(200, json={'targets': [{'unit_id': 'S1', 'status': 'ready'}]})
        async with httpx.AsyncClient(transport=httpx.MockTransport(transport), base_url='http://isolated/') as client:
            body = {'action': 'video_schedule_commit', '_binding': 'episode', '_episode': 1, 'data': {
                'request_id': 'same', 'ids': ['S1'], 'max_total_units': 1234, 'reviewedAccount': 'video-A',
                'reviewedBudgetDisplay': {**current_display, 'amount_per_usd': '1'},
            }}
            save = Mock()
            with self.assertRaisesRegex(ValueError, 'studio_video_budget_units_changed'):
                await review_video_schedule('project', body, client, AsyncMock(), AsyncMock(), lambda _: {}, save,
                    budget_display=lambda: current_display, account_scope=lambda: 'video-A', confirmation_proof='test-proof')
        self.assertEqual(calls, ['preview', 'preview'])
        save.assert_not_called()

    async def test_recovery_does_not_use_current_model_approval_or_caller_supplied_receipt(self):
        calls, headers, connect, prepare = await self.exercise('recover')
        self.assertEqual([x for x, _ in calls], ['preview', 'submit'])
        self.assertNotIn('confirmation_id', calls[-1][1])
        self.assertEqual(headers, [None, None])
        connect.assert_not_awaited()
        prepare.assert_not_awaited()


    async def test_lost_budget_amendment_reply_requires_original_account_and_resumes_without_preview(self):
        binding = {}
        calls = []
        current = 'video-A'
        def transport(request):
            stage = request.url.path.split('/')[-1]
            calls.append((stage, json.loads(request.content)))
            if stage == 'preview':
                return httpx.Response(200, json={'targets': [{'unit_id': 'S1', 'status':'ready', 'model':'original', 'seconds':4}]})
            self.assertEqual(stage, 'confirm')
            self.assertEqual(request.headers.get('X-Studio-Video-Confirmation'), 'test-proof')
            if len(calls) == 2:
                raise httpx.ReadTimeout('approved, reply lost')
            return httpx.Response(200, json={'confirmation_id':'existing'})
        def save(_, value):
            binding.clear()
            binding.update(json.loads(json.dumps(value)))
        async with httpx.AsyncClient(transport=httpx.MockTransport(transport), base_url='http://isolated/') as client:
            display = {'quota_per_usd': 10, 'symbol': '￥', 'amount_per_usd': '1'}
            async def action(data):
                return await review_video_schedule('project', {'action': 'video_schedule_commit', '_binding':'episode',
                    '_episode':1, 'data':data}, client, AsyncMock(), AsyncMock(), lambda _: dict(binding), save,
                    budget_display=lambda: display, account_scope=lambda: current, confirmation_proof='test-proof')
            request = {'request_id':'same', 'ids':['S1'], 'plan_revision':1, 'expected_revision':2, 'max_total_units':45,
                       'actual_cost_shots':['S1'], 'reviewedBudgetDisplay':display, 'reviewedAccount':current}
            with self.assertRaises(httpx.ReadTimeout):
                await action(request)
            current = 'video-B'
            with self.assertRaisesRegex(ValueError, 'studio_video_account_changed'):
                await action({'request_id':'same'})
            self.assertEqual(len(calls), 2)
            self.assertIn('video-A', binding['videoCommits'])
            # The other signed-in account can confirm its own batch while A's receipt is preserved.
            await action({**request, 'request_id':'other', 'reviewedAccount':'video-B'})
            self.assertIn('video-A', binding['videoCommits'])
            current = 'video-A'
            self.assertTrue((await action({'request_id':'same', 'max_total_units':999}))['budget_amended'])
            self.assertEqual(calls[1], calls[-1])
            self.assertEqual([event for event, _ in calls], ['preview', 'confirm', 'preview', 'confirm', 'confirm'])
            self.assertFalse(binding.get('videoCommits'))


class DesktopShotPrecheckTest(unittest.IsolatedAsyncioTestCase):
    def test_upgraded_project_can_open_first_review_without_changing_model_or_original_references(self):
        project = {'video_backend':'original-model', 'selected': ['original-frame.png']}
        writes = []
        manager = SimpleNamespace(project_exists=lambda _: True, load_project=lambda _: project,
                                  update_project=lambda _, fn: (writes.append(True), fn(project)))
        self.assertTrue(use_video_scheduler(True, True, False))
        self.assertFalse(use_video_scheduler(False, True, True))
        self.assertFalse(use_video_scheduler(True, False, True))
        self.assertTrue(use_video_scheduler(True, None, True))
        enable_project_video_schedule(manager, 'upgraded')
        enable_project_video_schedule(manager, 'upgraded')
        self.assertEqual(writes, [True])
        self.assertEqual(project, {'video_backend':'original-model', 'selected':['original-frame.png'], 'desktop_video_admission_v1':True})

    async def test_both_modes_keep_selected_files_and_only_reference_mode_can_quote_a_new_duration(self):
        import media_staging
        import video_specs
        from PIL import Image
        with patch.object(sys, 'path', [os.environ['HUANGGUA_STUDIO_ENGINE'], *sys.path]), tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            Image.new('RGB', (32, 32), 'blue').save(root / 'chosen.png')
            project = {'episodes':[{'episode':1, 'script_file':'scripts/e1.json'}],
                       'desktop_episode_video':{'1':{'ref':'test/H3','resolution':'768p'}}}
            script = {}
            manager = SimpleNamespace(load_project=lambda _:project, get_project_path=lambda _:root,
                                      load_script_readonly=lambda *args:script)
            catalog = {'H3':{'spec_status':'available', 'display_name':'H3', 'default_resolution':'768p',
                             'seconds_by_resolution':{'768p':[4]}}}
            with (
                patch('lib.project.project_manager.get_project_manager', return_value=manager),
                patch.object(media_staging, '_preset_models', return_value=[]),
                patch.object(media_staging, '_cached_staged_media', return_value=False),
                patch.dict(video_specs.catalog, catalog),
            ):
                for mode, field, id_field, refs in (
                    ('reference_video', 'video_units', 'unit_id', media_staging.UNIT_REFS_FIELD),
                    ('storyboard', 'scenes', 'scene_id', media_staging.SHOT_REFS_FIELD),
                ):
                    script.clear()
                    script.update({'content_mode':'drama', 'generation_mode':mode,
                                   field:[{id_field:'S1','duration_seconds':3,'generated_assets':{}}]})
                    project[refs] = {'S1':{'images':['missing.png']}}
                    self.assertIn('缺失', (await validate_desktop_shot('episode','e1.json','S1',[]))['blockers'][0])
                    project[refs]['S1']['images'] = ['chosen.png']
                    checked = await validate_desktop_shot('episode','e1.json','S1',[])
                    self.assertEqual(checked['stagingSpec']['references'][0]['name'], 'chosen.png')
                    self.assertEqual(any('时长' in reason for reason in checked['blockers']), mode == 'storyboard')
                script['scenes'][0]['generated_assets'] = {'storyboard_image':'missing-start.png'}
                self.assertIn('缺失', (await validate_desktop_shot('episode','e1.json','S1',[]))['blockers'][0])
                with self.assertRaisesRegex(ValueError, 'edit_conflict'):
                    await asyncio.wait_for(validate_desktop_shot('episode','e1.json','deleted-shot',[]), 2)


class ShotProgressTest(BridgeTest):
    def test_four_failed_three_bound_then_late_failure_and_restart(self):
        request = self.request
        scope = {**self.ids, 'projectId': '12345678-1234-1234-1234-123456789071'}
        self.request('/desktop/workspace', {**scope, 'action': 'blank_script', 'episodeTitle': 'Progress'})
        poll = lambda: json.loads(request('/desktop/poll', scope))
        first = poll()
        name = first['project']
        root = self.root / 'data/projects' / name
        scripts = list((root / 'scripts').glob('*.json'))
        self.assertEqual(len(scripts), 1)
        script = json.loads(scripts[0].read_text())
        start = datetime(2026, 12, 1, 12)
        shots = [f'E1S{i:02d}' for i in range(1, 5)]
        script['scenes'] = [{'scene_id': shot, 'generated_assets': {}} for shot in shots]
        def write():
            scripts[0].write_text(json.dumps(script), encoding='utf-8')
        write()
        db = self.root / 'data/arcreel.db'
        def add(conn, key, shot, status, at, typ='video', script_name=scripts[0].name):
            conn.execute('INSERT INTO tasks(task_id,project_name,task_type,media_type,resource_id,script_file,status,queued_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
                        (key, name, typ, 'video', shot, script_name, status, at.isoformat(' '), at.isoformat(' ')))
        with closing(sqlite3.connect(db)) as conn, conn:
            for n, shot in enumerate(shots):
                add(conn, f'failed-{shot}', shot, 'failed', start + timedelta(seconds=n))
        def summary():
            return {t['resource_id']: (t['task_id'], t['status']) for t in poll()['tasks'] if t['task_type'] == 'video'}
        self.assertEqual([s for _, s in summary().values()], ['failed'] * 4)
        (root / 'videos').mkdir(exist_ok=True)
        for shot, color in zip(shots[:3], ('red','green','blue')):
            clip = self.root / (shot + '.mp4')
            subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), '-loglevel', 'error', '-f', 'lavfi', '-i',
                            f'color=c={color}:s=64x64:r=5', '-t', '1', '-pix_fmt', 'yuv420p', str(clip)],
                           capture_output=True, check=True)
            def upload(action, **kwargs):
                return json.loads(request('/desktop/workspace', {**scope, 'action': action, **kwargs}))
            raw = clip.read_bytes()
            key = upload('upload_begin', data={'kind':'video', 'name':shot, 'filename':clip.name, 'size':len(raw)})['id']
            upload('upload_chunk', id=key, data={'offset':0, 'chunk':base64.b64encode(raw).decode()})
            upload('upload_finish', id=key)
        with closing(sqlite3.connect(db)) as conn, conn:
            for n, shot in enumerate(shots[:3]):
                add(conn, 'new-' + shot, shot, 'succeeded', start + timedelta(minutes=1), script_name='./scripts/' + scripts[0].name)
            # The first attempt reports late and an unrelated script reuses a shot label.
            conn.execute("UPDATE tasks SET updated_at=? WHERE task_id LIKE 'failed-%'", (str(start + timedelta(hours=1)),))
            add(conn, 'other-mode', shots[0], 'failed', start + timedelta(days=2), typ='reference_video')
            add(conn, 'other-episode', shots[0], 'failed', start + timedelta(days=2), script_name='episode_2.json')
            # More activity than the old one-page task limit must not hide any selected shots.
            for i in range(102):
                add(conn, f'noise-{i}', f'E2S{i:03d}', 'failed', start + timedelta(days=1), script_name='episode_2.json')
        report = summary()
        self.assertEqual(list(report.values()), [(f'new-{s}', 'succeeded') for s in shots[:3]] + [(f'failed-{shots[-1]}', 'failed')])
        cls = type(self)
        cls.stop_process()
        cls.process = subprocess.Popen([sys.executable, '-B', '-s', str(Path(__file__).with_name('desktop_bridge.py'))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding='utf-8')
        cls.process.stdin.write(json.dumps({'root':os.environ['HUANGGUA_STUDIO_ENGINE'], 'data':str(self.root),
                                           'token':self.token, 'session':'offline-invalid'}) + '\n')
        cls.process.stdin.flush()
        cls.port = json.loads(cls.process.stdout.readline())['port']
        for _ in range(100):
            try:
                self.assertEqual(summary(), report)
                break
            except OSError:
                time.sleep(.1)
        else:
            self.fail('isolated bridge did not resume the project')
        script = json.loads(scripts[0].read_text())
        # Removing the selected file invalidates a previously successful binding immediately.
        (root / script['scenes'][0]['generated_assets']['video_clip']).unlink()
        self.assertEqual(summary()[shots[0]], ('new-' + shots[0], 'reconcile'))

        # Both pending rows have receipt numbers. Only an explicit platform refusal is locally cancellable.
        with closing(sqlite3.connect(db)) as conn, conn:
            for i, reason in enumerate(('media_capacity_busy', 'artifact_download_pending', 'refreshing_references')):
                key = 'pending-' + shots[i]
                add(conn, key, shots[i], 'queued', start + timedelta(hours=4))
                conn.execute('UPDATE tasks SET wait_reason=?,provider_job_id=?,next_attempt_at=? WHERE task_id=?',
                             (reason, 'hgsub_' + 'a' * 32, '2099-01-01', key))
            conn.execute('UPDATE tasks SET payload_json=? WHERE task_id=?',
                         (json.dumps({'video_authorization':{'account_scope':'other-account'}}), 'pending-' + shots[2]))
        pending = {row['resource_id']: row for row in poll()['tasks']}
        self.assertTrue(pending[shots[0]]['cancellable'])
        self.assertFalse(pending[shots[1]]['cancellable'])
        self.assertNotIn('provider_job_id', pending[shots[0]])
        self.assertFalse(pending[shots[2]]['cancellable'])
        # Each poll reads the current position from the engine's original submission journal.
        waiting = 'pending-' + shots[3]
        with closing(sqlite3.connect(db)) as conn, conn:
            add(conn, waiting, shots[3], 'queued', start + timedelta(hours=4))
            conn.execute('UPDATE tasks SET wait_reason=?,provider_job_id=?,next_attempt_at=? WHERE task_id=?',
                         ('accepted', 'hgsub_' + 'b' * 32, '2099-01-01', waiting))
        digest = hashlib.sha256(waiting.encode()).hexdigest()
        journal = self.root / 'data/runtime/huanggua/submissions' / (digest + '.json')
        journal.parent.mkdir(parents=True, exist_ok=True)
        for reported, expected in ((3, 3), (1, 1), (None, None), (False, None)):
            journal.write_text(json.dumps({'version': 1, 'state': 'accepted', 'queue_position': reported,
                                           'video_budget': {'code': 'media_budget_exceeded'}}), encoding='utf-8')
            row = next(row for row in poll()['tasks'] if row['task_id'] == waiting)
            self.assertEqual(row.get('queue_position'), expected)
            self.assertNotIn('video_budget', row)
            self.assertFalse(row['cancellable'])
        # This manual project has no Agent session; cancelling uses its local task identity.
        cancelled = json.loads(request('/desktop/cancel_task', {**scope, 'taskId':'pending-' + shots[0]}))
        self.assertEqual(cancelled, {'cancelled':True})
        self.assertEqual(json.loads(request('/desktop/cancel_task', {**scope, 'taskId':'pending-' + shots[0]})), cancelled)
        self.assertEqual(summary()[shots[0]][1], 'cancelled')
        for shot in shots[1:3]:
            with self.assertRaises(urllib.error.HTTPError) as denied:
                request('/desktop/cancel_task', {**scope, 'taskId':'pending-' + shot})
            self.assertEqual(json.loads(denied.exception.read())['error'], 'studio_task_not_cancellable')
            denied.exception.close()
            self.assertEqual(summary()[shot][1], 'queued')
