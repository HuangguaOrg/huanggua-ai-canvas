"""Offline HTTP contract tests; run with the bundled Studio Python."""
import asyncio
import copy
import importlib.util
import json
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

HAS_HTTP = all(importlib.util.find_spec(name) for name in ('httpx', 'fastapi'))
if HAS_HTTP:
    import httpx
    from fastapi import FastAPI
    from runtime.studio import text_gateway as gateway


@unittest.skipUnless(HAS_HTTP, 'Use the bundled Studio Python with HTTP dependencies')
class TextGatewayTest(unittest.IsolatedAsyncioTestCase):
    async def call_gateway(self, body, upstream, *, key='fixture-key', peer='127.0.0.1', origin=None, session_id=None):
        app = FastAPI()
        app.include_router(gateway.router, prefix='/huanggua-agent')
        client_type = httpx.AsyncClient
        captured = []

        def client(**options):
            captured.append(options)
            return client_type(transport=httpx.MockTransport(upstream), **options)

        selected = SimpleNamespace(model=body.pop('_selected', 'deepseek-v4.1-flash'), api_key='fixture-key')
        headers = {'x-api-key': key}
        if session_id is not None:
            headers['x-claude-code-session-id'] = session_id
        if origin:
            headers['origin'] = origin
        async with client_type(transport=httpx.ASGITransport(app, client=(peer, 1234)), base_url='http://test') as local:
            with patch.object(gateway, 'project_agent_model', AsyncMock(return_value=selected)), \
                 patch.object(gateway.httpx, 'AsyncClient', side_effect=client):
                response = await local.post('/huanggua-agent/projects/test/v1/messages', json=body, headers=headers)
        return response, captured

    async def test_stream_preserves_models_tools_images_and_thinking_without_responses_conversion(self):
        for model in ('claude-sonnet-5-5', 'deepseek-v4.1-flash', 'gemini-pro', 'custom-alias', 'gpt-6.2-sol'):
            with self.subTest(model=model):
                messages = [
                    {'role': 'assistant', 'content': [
                        {'type': 'thinking', 'thinking': 'fixture', 'signature': 'signature'},
                        {'type': 'tool_use', 'id': 'call-1', 'name': 'lookup', 'input': {'id': 1}},
                    ]},
                    {'role': 'user', 'content': [
                        {'type': 'tool_result', 'tool_use_id': 'call-1', 'content': 'ok'},
                        {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png', 'data': 'fixture'}},
                    ]},
                ]
                tools = [{'name': 'lookup', 'input_schema': {'type': 'object'}}]
                events = [
                    {'type': 'message_start', 'message': {'model': model}},
                    {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'tool_use', 'id': 'call-2', 'name': 'lookup', 'input': {}}},
                    {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'input_json_delta', 'partial_json': '{"id":2}'}},
                    {'type': 'content_block_stop', 'index': 0},
                    {'type': 'message_delta', 'delta': {'stop_reason': 'tool_use'}},
                    {'type': 'message_stop'},
                ]
                stream = ''.join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events)
                requests = []

                def upstream(request):
                    requests.append(request)
                    payload = json.loads(request.content)
                    self.assertEqual(str(request.url), 'https://huanggua.my/v1/messages')
                    self.assertEqual(payload['model'], model)
                    self.assertEqual(payload['messages'], messages)
                    self.assertEqual(payload['tools'], tools)
                    self.assertNotIn('context_management', payload)
                    self.assertNotIn('output_config', payload)
                    self.assertEqual(payload['system'][0]['text'], 'original system')
                    self.assertIn(model, payload['system'][-1]['text'])
                    return httpx.Response(200, text=stream, headers={'content-type': 'text/event-stream'})

                response, clients = await self.call_gateway({
                    '_selected': model, 'model': 'stale-model', 'messages': messages,
                    'tools': [{**tools[0], 'type': 'custom', 'defer_loading': True}],
                    'context_management': {'edits': [{'type': 'clear_thinking_20251015'}]},
                    'output_config': {'effort': 'high'},
                    'system': [{'type': 'text', 'text': 'original system'}], 'stream': True, 'max_tokens': 256,
                }, upstream)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.text, stream)
                self.assertEqual(len(requests), 1)
                self.assertEqual(clients, [{'timeout': None, 'trust_env': False, 'follow_redirects': False}])

    async def test_resume_keeps_pending_tool_round_and_user_visible_history(self):
        old = {'type': 'thinking', 'signature': 'old', 'thinking': 'fixture'}
        redacted = {'type': 'redacted_thinking', 'data': 'opaque'}
        fresh = {**old, 'signature': 'new'}
        text = {'type': 'text', 'text': 'answer'}
        tool = {'type': 'tool_use', 'id': 't1', 'name': 'read', 'input': {}}
        result = {'type': 'tool_result', 'tool_use_id': 't1', 'content': 'ok'}
        messages = [
            {'role': 'user', 'content': 'first'},
            {'role': 'assistant', 'content': [old, redacted, tool]},
            {'role': 'user', 'content': [result]},
            {'role': 'assistant', 'content': [old]},
            {'role': 'assistant', 'content': [fresh, text]},
            {'role': 'user', 'content': 'continue'},
            {'role': 'assistant', 'content': [redacted, {**tool, 'id': 't2'}, {**tool, 'id': 't3'}]},
            {'role': 'user', 'content': [{**result, 'tool_use_id': 't2'}, text]},
            {'role': 'system', 'content': 'notice'},
            {'role': 'user', 'content': 'queued input'},
            {'role': 'user', 'content': [{**result, 'tool_use_id': 't3'}]},
        ]
        original = copy.deepcopy(messages)
        sent = []

        def upstream(request):
            self.assertNotIn('x-claude-code-session-id', request.headers)
            sent.append(json.loads(request.content)['messages'])
            return httpx.Response(200, json={'type': 'message', 'content': [text]})

        lookup = AsyncMock(return_value={('thinking', 'old'), ('redacted_thinking', 'opaque')})
        with patch.object(gateway, 'stored_replay_blocks', lookup):
            reply, _ = await self.call_gateway({'messages': messages}, upstream, session_id='fixture-session')
            self.assertEqual(reply.status_code, 200)
            lookup.assert_awaited_once_with('test', 'fixture-session')
            self.assertEqual(sent, [[messages[0], {'role': 'assistant', 'content': [tool]}, messages[2], *messages[4:]]])
            self.assertEqual(messages, original)
            denied, _ = await self.call_gateway({'messages': messages}, upstream, key='wrong', session_id='fixture-session')
            self.assertEqual(denied.status_code, 401)
            self.assertEqual(len(sent), 1)
            lookup.assert_awaited_once()

    async def test_recovery_scope_in_desktop_transcript(self):
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

        engine = create_async_engine('sqlite+aiosqlite://')
        self.addAsyncCleanup(engine.dispose)
        project = SimpleNamespace(get_project_path=lambda name: name)
        modules = {
            'lib.agent.agent_session_store': SimpleNamespace(make_project_key=str),
            'lib.db.engine': SimpleNamespace(async_session_factory=async_sessionmaker(engine)),
            'lib.project.project_manager': SimpleNamespace(get_project_manager=lambda: project),
        }

        def thought(value, **flags):
            return {**flags, 'message': {'content': [{'type': 'thinking', 'signature': value}]}}

        rejection = 'API Error: messages.35.content.0: Invalid `signature` in `thinking` block'
        notice = {'message': {'model': '<synthetic>', 'content': [{'type': 'text', 'text': rejection}]}}
        rows = [
            ('A', 'edited', '', 1, 'assistant', thought('before', forkedFrom={'sessionId': 'errored'})),
            ('A', 'edited', '', 2, 'assistant', thought('valid')),
            ('A', 'edited', '', 3, 'assistant', notice),
            ('A', 'edited', '', 4, 'user', {**notice, 'isApiErrorMessage': True}),
            ('A', 'errored', '', 1, 'assistant', thought('before')),
            ('A', 'errored', '', 2, 'assistant', {**notice, 'isApiErrorMessage': True}),
            ('A', 'errored', '', 3, 'assistant', thought('after')),
            ('B', 'edited', '', 1, 'assistant', thought('other-project', forkedFrom={})),
            ('A', 'edited', 'subagents/agent-1', 1, 'assistant', thought('other-agent', forkedFrom={})),
        ]
        async with engine.begin() as conn:
            await conn.exec_driver_sql('CREATE TABLE agent_sessions '
                                       '(project_name TEXT, sdk_session_id TEXT UNIQUE, fork_parent_session_id TEXT)')
            await conn.exec_driver_sql('INSERT INTO agent_sessions VALUES (?,?,?)', [
                ('A', 'errored', None), ('A', 'edited', 'errored'), ('A', 'edited-again', 'edited'),
                ('A', 'clean', None), ('A', 'clean-fork', 'clean'), ('B', 'other', None),
            ])
            await conn.exec_driver_sql('CREATE TABLE agent_session_entries '
                                       '(project_key TEXT, session_id TEXT, subpath TEXT, seq INTEGER, entry_type TEXT, payload JSON)')
            rows.extend([
                ('A', 'clean-fork', '', 1, 'assistant', thought('healthy', forkedFrom={'sessionId': 'clean'})),
                ('A', 'clean-fork', '', 2, 'assistant', notice),
                ('A', 'clean-fork', '', 3, 'user', {**notice, 'isApiErrorMessage': True}),
                ('A', 'errored', 'subagents/agent-1', 0, 'assistant', thought('subagent')),
                ('B', 'errored', '', 0, 'assistant', thought('other-account')),
            ])
            await conn.exec_driver_sql('INSERT INTO agent_session_entries VALUES (?,?,?,?,?,?)',
                                       [(*r[:-1], json.dumps(r[-1])) for r in rows])
        with patch.dict(sys.modules, modules):
            self.assertEqual(await gateway.stored_replay_blocks('A', 'errored'), {('thinking', 'before')})
            self.assertEqual(await gateway.stored_replay_blocks('A', 'edited-again'), {('thinking', 'before')})
            self.assertEqual(await gateway.stored_replay_blocks('A', 'clean-fork'), set())
            self.assertEqual(await gateway.stored_replay_blocks('B', 'edited'), set())

    async def test_credentials_origin_and_peer_are_checked_before_upstream(self):
        for options in ({'key': 'stale'}, {'key': ''}, {'origin': 'https://untrusted.test'}, {'peer': '192.0.2.1'}):
            response, clients = await self.call_gateway({'model': 'm', 'messages': []}, None, **options)
            self.assertIn(response.status_code, (401, 403))
            self.assertEqual(clients, [])

    async def test_nonstream_and_failure_do_not_retry_or_expose_credentials(self):
        raw = {'type': 'message', 'content': [{'type': 'text', 'text': 'OK'}], 'stop_reason': 'end_turn'}
        response, _ = await self.call_gateway({'model': 'm', 'messages': []}, lambda _: httpx.Response(200, json=raw))
        self.assertEqual(response.json(), raw)
        calls = []

        def unavailable(request):
            calls.append(request)
            return httpx.Response(503, json={'error': {'message': 'unavailable fixture-key sk-another-secret'}})

        response, _ = await self.call_gateway({'model': 'm', 'messages': []}, unavailable)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.headers.get('X-Should-Retry'), 'false')
        self.assertNotIn('fixture-key', response.text)
        self.assertNotIn('sk-another-secret', response.text)
        self.assertEqual(len(calls), 1)

    async def test_smart_routing_error_preserves_retry_policy_and_receipt(self):
        receipt = 'sr_' + 'a' * 48
        for status, policy, expected in ((409, 'false', 'false'), (502, None, 'false'), (503, 'true', 'true')):
            with self.subTest(status=status, policy=policy):
                headers = {'X-Smart-Request-Id': receipt, 'Location': 'https://untrusted.test', 'Retry-After': '2'}
                if policy is not None:
                    headers['X-Should-Retry'] = policy
                response, _ = await self.call_gateway({'model': 'm', 'messages': [], 'stream': True},
                    lambda _: httpx.Response(status, json={'error': {'message': 'fixture gateway error'}}, headers=headers))
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.headers.get('X-Should-Retry'), expected)
                self.assertEqual(response.headers.get('X-Smart-Request-Id'), receipt)
                self.assertEqual(response.headers.get('Retry-After'), '2' if expected == 'true' else None)
                self.assertNotIn('Location', response.headers)
                self.assertIn(receipt, response.json()['error']['message'])

    async def test_sdk_disconnect_cancels_pending_platform_headers(self):
        posted, stopped = asyncio.Event(), asyncio.Event()
        calls = []

        async def upstream(request):
            calls.append(request.url.path)
            posted.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

        client = httpx.AsyncClient(transport=httpx.MockTransport(upstream))
        incoming = asyncio.Queue()
        await incoming.put({"type": "http.request", "body": b'{"model":"m","messages":[],"stream":true}', "more_body": False})
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1", "method": "POST", "scheme": "http", "path": "/v1/messages",
            "raw_path": b"/v1/messages", "query_string": b"", "server": ("127.0.0.1", 5000),
            "client": ("127.0.0.1", 5001), "headers": [(b"x-api-key", b"fixture-key")],
        }
        app = FastAPI()
        app.include_router(gateway.router)
        send = AsyncMock()
        with patch.object(gateway.httpx, "AsyncClient", return_value=client):
            async with asyncio.TaskGroup() as tasks:
                handler = tasks.create_task(app(scope, incoming.get, send))
                await asyncio.wait_for(posted.wait(), timeout=2)
                await incoming.put({"type": "http.disconnect"})
                await asyncio.wait_for(handler, timeout=2)
        self.assertTrue(stopped.is_set())
        self.assertTrue(client.is_closed)
        self.assertEqual(calls, ["/v1/messages"])
        send.assert_not_awaited()

    async def test_connection_drop_has_unknown_status_and_is_not_replayed(self):
        def upstream(request):
            raise httpx.RemoteProtocolError('fixture connection lost', request=request)

        response, _ = await self.call_gateway({'model': 'm', 'messages': [], 'stream': True}, upstream)
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.headers.get('X-Should-Retry'), 'false')
        self.assertIn('原请求状态未确认', response.json()['error']['message'])

    async def test_interrupted_stream_is_an_error_not_success(self):
        receipt = 'sr_' + 'a' * 48
        response, _ = await self.call_gateway({'model': 'm', 'messages': [], 'stream': True},
            lambda _: httpx.Response(200, text=': PING\n\nevent: message_start\ndata: {"type":"message_start"}\n\n',
                                     headers={'X-Smart-Request-Id': receipt}))
        self.assertTrue(response.text.startswith(': PING\n\n'))
        self.assertEqual(response.headers.get('X-Smart-Request-Id'), receipt)
        self.assertIn('event: error', response.text)
        self.assertIn(receipt, response.text)
        self.assertNotIn('message_stop', response.text)

    async def test_terminal_event_finishes_without_waiting_for_connection_close(self):
        for event_type in ('message_stop', 'error'):
            with self.subTest(event_type=event_type):
                frame = f'event: {event_type}\ndata: {{"type":\ndata: "{event_type}"}}\n\n'

                class Stream(httpx.AsyncByteStream):
                    closed = False

                    async def __aiter__(self):
                        yield frame.encode()
                        raise AssertionError('Must stop reading at the terminal event')

                    async def aclose(self):
                        self.closed = True

                stream = Stream()
                response, _ = await self.call_gateway({'model': 'm', 'messages': [], 'stream': True},
                    lambda _: httpx.Response(200, stream=stream))
                self.assertEqual(response.text, frame)
                self.assertTrue(stream.closed)

    async def test_project_model_enforces_provider_endpoint_and_enabled_state(self):
        class Session:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

        provider = SimpleNamespace(base_url='https://huanggua.my', api_key='fixture-key')
        model = SimpleNamespace(model_id='deepseek-v4.1-flash', is_enabled=True, endpoint='anthropic-messages')
        repo = SimpleNamespace(get_provider=AsyncMock(return_value=provider), get_model_by_ids=AsyncMock(return_value=model))
        engine = SimpleNamespace(
            ConfigResolver=lambda _: SimpleNamespace(agent_text_backend=AsyncMock(return_value=('custom-11', model.model_id))),
            async_session_factory=Session, is_custom_provider=lambda _: True, parse_provider_id=lambda _: 11,
            CustomProviderRepository=lambda _: repo, ProjectAgentModel=SimpleNamespace,
        )
        with patch.dict('sys.modules', {'server.agent_runtime': SimpleNamespace(huanggua_model=engine)}):
            selected = await gateway.project_agent_model('test')
            self.assertEqual(selected.model, model.model_id)
            for field, bad in (('is_enabled', False), ('endpoint', 'huanggua-video')):
                previous = getattr(model, field)
                setattr(model, field, bad)
                with self.assertRaises(ValueError):
                    await gateway.project_agent_model('test')
                setattr(model, field, previous)
            provider.base_url = 'https://untrusted.test'
            with self.assertRaises(ValueError):
                await gateway.project_agent_model('test')
