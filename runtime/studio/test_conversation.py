"""Desktop conversation boundary regressions; no model or user data is used."""
import asyncio
from contextlib import aclosing
import base64
import io
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
from workspace_api import workspace
from conversation_api import attachment_path, attachment_meta, queued_display, normalize_session_entries, save_attachment, studio_chat_frames


def meta(identity, superseded=None):
    return SimpleNamespace(id=identity, project_name='project', status='completed', superseded_by=superseded,
                           model_dump=lambda **_: {'id': identity, 'title': 'internal context', 'status': 'completed', 'created_at': '2026-11-17T12:00:00Z'})


class ConversationTest(unittest.IsolatedAsyncioTestCase):
    async def test_chat_push_sanitizes_thought_and_replaces_draft_with_final(self):
        initial = {'seq': 4, 'type': 'user', 'uuid': 'user-4', 'content': [{'type': 'text', 'text': '帮我确认'}]}
        events = asyncio.Queue()
        events_finished = asyncio.Event()
        raw_draft = None
        bound = True

        async def upstream(session_id, *, meta, after_seq):
            self.assertEqual((session_id, after_seq), ('session-a', 4))
            try:
                while True:
                    yield await events.get()
            finally:
                events_finished.set()

        service = SimpleNamespace(
            list_session_entries=AsyncMock(return_value={'entries': [initial], 'status': 'running'}),
            stream_entry_events=upstream,
            session_manager=SimpleNamespace(get_draft_state=lambda _: {'draft': raw_draft}),
        )
        frame_stream = studio_chat_frames(service, 'session-a', meta('session-a'), 10, lambda: bound, lambda: ('sk-fixture',))
        async with aclosing(frame_stream) as frames:
            self.assertEqual((await anext(frames))['entries'][0]['uuid'], 'user-4')
            raw_draft = {'content': [
                {'type': 'thinking', 'thinking': '已规划 sk-fixture', 'signature': 'private-signature'},
                {'type': 'redacted_thinking', 'data': 'opaque-private'},
                {'type': 'text', 'text': '先确认'},
            ]}
            await events.put(SimpleNamespace(event='delta', data={'delta_type': 'thinking_delta'}))
            frame = await asyncio.wait_for(anext(frames), 1)
            self.assertNotIn('entries', frame)
            self.assertEqual(frame['draft']['content'], [
                {'type': 'thinking', 'text': '已规划 [REDACTED]'}, {'type': 'text', 'text': '先确认'},
            ])
            raw_draft = {'content': [{'type': 'text', 'text': '先确认模型'}]}
            await events.put(SimpleNamespace(event='delta', data={'delta_type': 'text_delta'}))
            self.assertEqual((await asyncio.wait_for(anext(frames), 1))['draft']['content'][0]['text'], '先确认模型')
            final = {'seq': 5, 'uuid': 'assistant-5', 'type': 'assistant',
                     'content': [{'type': 'thinking', 'thinking': '已规划'}, {'type': 'text', 'text': '先确认模型'}]}
            raw_draft = None
            await events.put(SimpleNamespace(event='entry', data=final))
            await events.put(SimpleNamespace(event='status', data={'status': 'completed'}))
            frame = await asyncio.wait_for(anext(frames), 1)
            self.assertEqual(frame['status'], 'completed')
            self.assertIsNone(frame['draft'])
            self.assertEqual(frame['entries'][-1]['content'], [
                {'type': 'thinking', 'text': '已规划'}, {'type': 'text', 'text': '先确认模型'},
            ])
            bound = False
            await events.put(SimpleNamespace(event='status', data={'status': 'running'}))
            with self.assertRaises(StopAsyncIteration):
                await asyncio.wait_for(anext(frames), 1)
        self.assertTrue(events_finished.is_set())

    async def test_withdraw_retains_images_as_private_references(self):
        with tempfile.TemporaryDirectory() as folder:
            buffer = io.BytesIO(); Image.new('RGB', (32, 32), 'green').save(buffer, 'PNG')
            message = {'id': 'message', 'content': [{'type': 'text', 'text': 'private context\n本轮制作要求：\n用户草稿'},
                       {'type': 'image', 'source': {'type': 'base64', 'data': base64.b64encode(buffer.getvalue()).decode()}}]}
            service = SimpleNamespace(get_session=AsyncMock(return_value=meta('session')),
                                      withdraw_queued_message=AsyncMock(return_value={'outcome': 'withdrawn', 'message': message}))
            body = {'action': 'queue_edit', 'id': 'message', '_binding': 'binding', '_data_root': Path(folder)}
            result = await workspace('project', body, None, None, service, lambda _: {'session_id': 'session'}, lambda *_: None)
            self.assertEqual(result['message']['text'], '用户草稿')
            self.assertNotIn('content', result['message'])
            reference = result['message']['attachments'][0]
            self.assertEqual(set(reference), {'id', 'name'})
            self.assertTrue(attachment_path(Path(folder), 'binding', reference['id']).is_file())
            with self.assertRaises(ValueError):
                attachment_path(Path(folder), 'other-episode', reference['id'])
            service.withdraw_queued_message.assert_awaited_once_with('project', 'session', 'message', intent='edit')

    async def test_queue_preview_keeps_original_attachment_metadata(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            buffer = io.BytesIO()
            image = Image.new('RGB', (32, 32))
            image.putdata([((i * 17) % 256, (i * 37) % 256, (i * 71) % 256) for i in range(1024)])
            image.save(buffer, 'PNG')
            ref = save_attachment(root, 'binding', buffer, filename='original.png', project_dir=root)
            preview = attachment_path(root, 'binding', ref['id']).read_bytes()
            message = {'id': 'message', 'content': [{'type': 'image', 'source': {
                'type': 'base64', 'data': base64.b64encode(preview).decode()}}]}
            restored = queued_display(root, 'binding', message)
            self.assertEqual(restored['attachments'][0]['id'], ref['id'])
            self.assertEqual(attachment_meta(root, 'binding', ref['id'])['project_path'], ref['projectPath'])
            self.assertEqual((root / ref['projectPath']).read_bytes(), buffer.getvalue())

    async def test_superseded_history_stays_visible_without_foreign_sessions(self):
        binding = {'session_id': 'new', 'sessions': ['old', 'new']}
        metas = {'old': meta('old', 'new'), 'new': meta('new'), 'foreign': meta('foreign')}
        service = SimpleNamespace(get_session=AsyncMock(side_effect=lambda identity: metas.get(identity)),
                                  list_session_entries=AsyncMock(return_value={'entries': [{'type': 'user', 'content': [{'type': 'text', 'text': 'context\n本轮制作要求：\n用户要求'}]}]}))
        def save(_, value):
            binding.clear(); binding.update(value)
        result = await workspace('project', {'action': 'sessions'}, None, None, service, lambda _: dict(binding), save)
        self.assertEqual({r['id'] for r in result['sessions']}, {'old', 'new'})
        self.assertTrue(next(r for r in result['sessions'] if r['id'] == 'old')['superseded'])
        self.assertTrue(all(r['title'] == '用户要求' for r in result['sessions']))
        await workspace('project', {'action': 'sessions'}, None, None, service, lambda _: dict(binding), save)
        self.assertEqual(service.list_session_entries.await_count, 2)  # cached titles avoid rereading transcripts
        await workspace('project', {'action': 'session_select', 'id': 'old'}, None, None, service, lambda _: dict(binding), save)
        self.assertEqual(binding['session_id'], 'old')
        with self.assertRaises(ValueError):
            await workspace('project', {'action': 'session_select', 'id': 'foreign'}, None, None, service, lambda _: dict(binding), save)

    def test_legacy_audio_receipts_belong_only_to_the_original_proposal(self):
        for kind, field, resume in [('generation', 'audio_order', 'resume_order_id'), ('batch', 'audio_batch', 'resume_batch_id')]:
            identity = '1' * 32
            def call(entry, args):
                return {'uuid': entry, 'type': 'assistant', 'content': [{'type': 'tool_use', 'id': entry,
                        'name': 'mcp__arcreel__propose_audio_' + kind, 'input': args}]}
            def result(entry, receipt):
                return {'type': 'tool_result', 'tool_use_id': entry, 'content': json.dumps({field: {'id': receipt}})}
            history = [call('first', {}), call('other', {}), result('other', 'malformed'),
                       result('first', identity), call('again', {resume: identity}), result('again', identity)]
            items = normalize_session_entries(history)
            self.assertEqual([r['content'][0].get('audioReceiptId') for r in items], [identity, None, None])
            self.assertNotIn('tool_use_id', str(items))

    def test_normalize_session_entries_strips_subagents_cutoffs_and_secrets(self):
        raw = [
            {
                'uuid': 'user-root-1',
                'type': 'user',
                'content': [{'type': 'text', 'text': '内部前缀\n本轮制作要求：\n帮我制作第一集 secret-tok'}],
            },
            {
                'uuid': 'sub-user-1',
                'type': 'user',
                'parent_tool_use_id': 'toolu_sub_1',
                'content': [{'type': 'text', 'text': '子智能体内部提示词'}],
            },
            {
                'uuid': 'sub-asst-1',
                'type': 'assistant',
                'parent_tool_use_id': 'toolu_sub_1',
                'content': [{'type': 'tool_use', 'name': 'ToolSearch'}],
            },
            {
                'uuid': 'asst-cut-1',
                'type': 'assistant',
                'content': [{'type': 'text', 'text': '被截断的半句话'}],
            },
            {
                'uuid': 'cli-cut-1',
                'type': 'user',
                'content': [
                    {
                        'type': 'text',
                        'text': 'Your response above was cut off mid-stream and only your next message is delivered. Write the complete response again from the start — no apology, no mention of the cut-off.',
                    }
                ],
            },
            {
                'uuid': 'compact-1',
                'type': 'user',
                'subtype': 'compact_summary',
                'content': [{'type': 'text', 'text': 'This session is being continued...'}],
            },
            {
                'uuid': 'asst-final',
                'type': 'assistant',
                'content': [
                    {'type': 'tool_use', 'name': 'mcp__arcreel__generate_videos', 'input': {'scene_ids': ['E1S01', 'E1S02']}},
                    {'type': 'text', 'text': '已完成提交 secret-tok'},
                ],
            },
            {
                'uuid': 'qa-1',
                'type': 'user',
                'subtype': 'question_answer',
                'answers': {'镜头节奏': '快节奏卡点'},
                'content': '镜头节奏: 快节奏卡点',
            },
        ]
        cleaned = normalize_session_entries(raw, secrets=('secret-tok',))
        self.assertEqual([e['uuid'] for e in cleaned], ['user-root-1', 'asst-final', 'qa-1'])
        self.assertTrue(cleaned[0]['rewritable'])
        self.assertEqual(cleaned[0]['content'][0]['text'], '帮我制作第一集 [REDACTED]')
        self.assertEqual(
            cleaned[1]['content'][0],
            {'type': 'tool_use', 'name': 'mcp__arcreel__generate_videos', 'detail': 'E1S01, E1S02'},
        )
        self.assertEqual(cleaned[1]['content'][1]['text'], '已完成提交 [REDACTED]')
        self.assertFalse(cleaned[2]['rewritable'])
        self.assertEqual(cleaned[2]['subtype'], 'question_answer')
        self.assertEqual(cleaned[2]['content'][0]['text'], '已确认：快节奏卡点')




class FailurePresentationTest(unittest.TestCase):
    def display(self, failure, *, secrets=(), legacy=False):
        entry = {'uuid': 'failure-1', 'type': 'system', 'subtype': 'agent_turn_failure', 'failure': failure}
        if legacy:
            entry = {'uuid': 'failure-1', 'type': 'assistant', 'content': [{'type': 'agent_failure', 'failure': failure}]}
        result = normalize_session_entries([entry], secrets)
        self.assertEqual(result[0]['uuid'], 'failure-1')
        self.assertTrue(result[0]['content'][0]['is_error'])
        return result[0]['content'][0]['text']

    def test_history_rejection_retains_receipt_and_explains_how_to_resume(self):
        receipt = '2026113014373100000000test'
        reason = f'API Error: messages.35.content.0: Invalid `signature` in `thinking` block (request id: {receipt})'
        for legacy in (False, True):
            output = self.display({'summary': {'message': reason}}, legacy=legacy)
            self.assertIn('在原会话重新发送', output)
            self.assertIn(receipt, output)
            self.assertNotIn('messages.35', output)

    def test_actual_summary_contract_overrides_generic_outer_message(self):
        failure = {'summary': {'key': 'billing_error', 'status': 402},
                   'user_message': '本轮执行中断，请重试或检查模型连接。'}
        for legacy in (False, True):
            with self.subTest(legacy=legacy):
                self.assertEqual(self.display(failure, legacy=legacy), '账号额度不足')
        failure['summary'] = {'key': 'server_error', 'status': 503}
        self.assertEqual(self.display(failure), '模型服务暂时不可用，请稍后重试。')

    def test_quota_detail_takes_priority_over_http_rate_limit_or_permission(self):
        cases = [
            {'key': 'invalid_request', 'status': 403, 'message': '预扣费失败，用户额度不足'},
            {'key': 'rate_limit', 'status': 429, 'message': 'You exceeded your current quota'},
            {'key': 'turn_failed', 'message': 'Your credit balance is too low to access the API'},
            {'key': 'invalid_request', 'status': 403,
             'message': 'API Error: 403 {"error":{"code":"insufficient_user_quota","message":"rejected"}}'},
            {'key': 'turn_failed', 'message': '账号余额不足'},
        ]
        for summary in cases:
            with self.subTest(summary=summary):
                self.assertEqual(self.display({'summary': summary}), '账号额度不足')

    def test_failures_have_distinct_reasons_without_treating_all_limits_as_quota(self):
        cases = [
            ({'key': 'authentication_failed'}, '模型服务认证失败，请检查账号或 API Key。'),
            ({'key': 'rate_limit', 'status': 429, 'message': 'Too many requests'}, '请求过于频繁，请稍后重试。'),
            ({'key': 'server_error', 'status': 503}, '模型服务暂时不可用，请稍后重试。'),
            ({'key': 'invalid_request'}, '模型请求参数无效，请检查模型设置。'),
            ({'key': 'error_max_turns'}, '本轮执行已达到轮次上限。'),
            ({'key': 'error_max_budget_usd', 'message': 'quota exceeded'}, '本轮执行已达到费用上限。'),
            ({'key': 'cli_not_found'}, '本地 Agent 运行组件缺失，请重新安装客户端。'),
            ({'status': 403}, '当前账号无权使用此模型。'),
            ({'status': 504}, '模型服务响应超时，请稍后重试。'),
        ]
        for summary, expected in cases:
            with self.subTest(summary=summary):
                self.assertEqual(self.display({'summary': summary}), expected)

    def test_unmapped_reason_and_legacy_fields_remain_visible(self):
        message = '所选模型不支持参考图片，请更换模型。'
        self.assertEqual(self.display({'summary': {'key': 'invalid_request', 'message': message}}), message)
        self.assertEqual(self.display({'message': message}), message)
        self.assertEqual(self.display({'user_message': message}, legacy=True), message)
        wrapped = 'API Error: 400 {"error":{"message":"输入内容超过模型上下文长度"}}'
        self.assertEqual(self.display({'summary': {'message': wrapped}}), '输入内容超过模型上下文长度')

    def test_diagnostics_and_credentials_are_not_exposed(self):
        failure = {'summary': {'message': '请求失败 fixture-secret sk-other-secret Bearer bearer-secret '
                              '"api_key": "json-secret" https://service.invalid/?token=url-secret '
                              'C:\\private\\workspace /home/private/project \\\\private-host\\share Basic basic-secret'},
                   'raw': {'exception': {'traceback': 'private-stack'}, 'sdk_stderr': 'private-stderr'}}
        message = self.display(failure, secrets=('fixture-secret',))
        for private in ('fixture-secret', 'sk-other-secret', 'bearer-secret', 'json-secret', 'url-secret',
                        'service.invalid', 'workspace', '/home/private', 'private-host', 'basic-secret', 'private-stack', 'private-stderr'):
            self.assertNotIn(private, message)
        self.assertIn('请求失败', message)
        message = self.display({'summary': {'message': 'x' * 490 + 'fixture-secret-value'}}, secrets=('fixture-secret-value',))
        self.assertNotIn('fixture', message)
        self.assertLessEqual(len(message), 500)

    def test_missing_or_malformed_summary_uses_neutral_fallback(self):
        for failure in (None, [], {'summary': []}, {'summary': {'key': [], 'message': {}}},
                        {'raw': {'assistant_message': {'content': 'private input'}}},
                        {'summary': {'message': 'Traceback (most recent call last): private-stack'}}):
            with self.subTest(failure=failure):
                self.assertEqual(self.display(failure), '本轮执行失败，请重试。')


class AttachmentPersistenceTest(unittest.TestCase):
    def test_unavailable_project_never_reports_success_or_creates_preview(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for name in ('reference.png', 'reference.webm'):
                with self.subTest(name=name), self.assertRaisesRegex(ValueError, 'studio_project_storage_unavailable'):
                    save_attachment(root, 'binding', io.BytesIO(b'fixture'), filename=name, project_dir=root / 'missing')
            self.assertFalse((root / 'attachments').exists())

    def test_successful_image_attachment_retains_original_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            project = root / 'project'
            project.mkdir()
            buffer = io.BytesIO()
            Image.new('RGBA', (8, 8), (0, 255, 0, 128)).save(buffer, 'PNG')
            raw = buffer.getvalue()
            result = save_attachment(root, 'binding', io.BytesIO(raw), filename='reference.png', project_dir=project)
            self.assertEqual((project / result['projectPath']).read_bytes(), raw)


if __name__ == '__main__':
    unittest.main()
