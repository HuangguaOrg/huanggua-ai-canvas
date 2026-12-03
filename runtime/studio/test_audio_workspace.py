import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx

import audio_workspace


class AudioWorkspaceTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.model = {"id": "song", "kind": "music", "unit": "request", "unit_quota": 562500, "currency": "CNY",
                      "unit_price": "1.125", "display_name": "Song", "default": True}
        self.service = {"status": "connected", "api_key": "fixture-audio", "base_url": audio_workspace.ORIGIN,
                        "models": ["song"], "catalog": [dict(self.model, hidden_secret="fixture-redacted"), {"id": "unknown"}, dict(self.model, unit_price="NaN")]}
        self.remote = Mock(get=AsyncMock())
        self.check = lambda kind, key: kind == "audio" and key == "fixture-audio"
        self.engine = Mock(audio_orders=AsyncMock(return_value={"orders": [
            {"id": "mine", "episode": 1, "session_id": "current"}, {"id": "edit", "episode": 1, "session_id": None},
            {"id": "elsewhere", "episode": 1, "session_id": "other"}, {"id": "another", "episode": 2, "session_id": "current"}]}),
            audio_preview=AsyncMock(), audio_confirm=AsyncMock(), audio_place=AsyncMock())
        self.batches = Mock(audio_batches=AsyncMock(return_value={"batches": [{"id": "batch"}]}),
                            audio_batch_confirm=AsyncMock(), audio_batch_decline=AsyncMock())
        self.assistant = Mock(get_session=AsyncMock(return_value=SimpleNamespace(project_name="p", superseded_by=None)))

    async def call(self, action, **extra):
        return await audio_workspace.workspace(self.engine, "manager", "p", {"action": action, "_episode": 1, **extra},
                                               "current", self.assistant, batches=self.batches)

    async def test_optional_service_never_sends_foreign_or_invalid_key(self):
        for grant in (None, {}, dict(self.service, api_key="video"), dict(self.service, base_url="https://elsewhere.invalid")):
            self.assertIsNone(await audio_workspace.negotiate(self.remote, grant, self.check))
        self.remote.get.assert_not_awaited()

    async def test_only_granted_catalog_is_visible_and_disabled_new_submits_keep_original_receipt_access(self):
        for enabled in (True, False):
            self.remote.get.return_value = httpx.Response(200, json={"audio_generation_v1": enabled}, request=httpx.Request("GET", "https://local.invalid"))
            grant = await audio_workspace.negotiate(self.remote, self.service, self.check)
            self.assertEqual(grant["catalog"], [self.model] if enabled else [])
            self.assertEqual(grant["api_key"], "fixture-audio")
            self.assertIs(self.remote.get.await_args.kwargs["follow_redirects"], False)

    async def test_project_audio_preferences_work_before_an_episode_or_chat_is_created(self):
        catalog = {"models": [self.model], "preferred_models": {"music": "song"}}
        self.engine.audio_catalog = AsyncMock(return_value=catalog)
        self.engine.set_audio_model_preference = AsyncMock(return_value=catalog)
        self.assertIn("audio_model_preference", audio_workspace.ACTIONS)
        self.assertIs(await audio_workspace.workspace(
            self.engine, "manager", "resolved-project", {"action": "audio_catalog"}, None, self.assistant), catalog)
        self.engine.audio_catalog.assert_awaited_once_with("manager", "resolved-project")
        for kind, model in (("music", "song"), ("speech", None)):
            result = await audio_workspace.workspace(self.engine, "manager", "resolved-project",
                {"action": "audio_model_preference", "data": {"kind": kind, "model": model}}, None, self.assistant)
            self.assertIs(result, catalog)
            self.engine.set_audio_model_preference.assert_awaited_with("manager", "resolved-project", kind, model)
        self.assistant.get_session.assert_not_awaited()
        self.engine.audio_confirm.assert_not_awaited()

    async def test_preference_rejects_invalid_selection_and_client_supplied_owner_or_project(self):
        self.engine.set_audio_model_preference = AsyncMock()
        for data in (None, [], {}, {"kind": "music"}, {"kind": "text", "model": "song"},
                     {"kind": "music", "model": [], "owner": "x"}, {"kind": "music", "model": "song", "project": "other"},
                     {"kind": "speech", "model": "song", "api_key": "fixture"}, {"kind": "music", "model": " "},
                     {"kind": "music", "model": "a\nb"}, {"kind": "music", "model": "a" * 257}):
            with self.subTest(data=data), self.assertRaisesRegex(ValueError, "studio_invalid_request"):
                await self.call("audio_model_preference", data=data)
        self.engine.set_audio_model_preference.assert_not_awaited()

    async def test_chat_and_timeline_history_and_confirm_are_scoped(self):
        self.assertEqual([o['id'] for o in (await self.call('audio_orders', id='current'))['orders']], ['mine'])
        self.assertEqual([o['id'] for o in (await self.call('audio_orders'))['orders']], ['mine', 'edit'])
        for other in ("another", "elsewhere"):
            with self.assertRaisesRegex(ValueError, "studio_invalid_session"):
                await self.call("audio_confirm", id=other)
        with self.assertRaisesRegex(ValueError, "studio_invalid_session"):
            await self.call("audio_confirm", id="mine", data={"origin_session":"stale"})
        self.engine.audio_confirm.assert_not_awaited()
        await self.call("audio_confirm", id="mine")
        self.engine.audio_confirm.assert_awaited_once_with("manager", "p", "mine")

    async def test_preview_rebinds_identity_and_cannot_submit_and_place_only_explicit_choice(self):
        await self.call("audio_preview", data={"session_id":"wrong", "episode":9, "kind":"music"})
        self.engine.audio_preview.assert_awaited_once_with("manager", "p", {"session_id":"current", "episode":1, "kind":"music"})
        self.engine.audio_confirm.assert_not_awaited()
        await self.call("audio_place", id="mine", data={"index":1, "loop":True,"volume":0.37, "revision":12, "timeline_id":"timeline"})
        self.engine.audio_place.assert_awaited_once_with("manager","p","mine",1,loop=True,revision=12,volume=0.37,timeline_id="timeline")

    async def test_original_chat_lists_and_confirms_its_frozen_batch_across_episodes(self):
        self.assertEqual((await self.call("audio_orders", id="current"))["batches"], [{"id": "batch"}])
        self.batches.audio_batches.assert_awaited_once_with("manager", "p", session_id="current", refresh=True)
        self.assertNotIn("batches", await self.call("audio_orders"))
        for data, error in (({}, "studio_invalid_session"), ({"origin_session": "other"}, "studio_invalid_session"),
                            ({"origin_session": "current", "items": []}, "studio_invalid_request")):
            with self.assertRaisesRegex(ValueError, error):
                await self.call("audio_batch_confirm", id="batch", data=data)
        self.batches.audio_batch_confirm.assert_not_awaited()
        await self.call("audio_batch_confirm", id="batch", data={"origin_session": "current"})
        self.batches.audio_batch_confirm.assert_awaited_once_with("manager", "p", "batch", session_id="current")
        self.engine.audio_confirm.assert_not_awaited()
        await self.call("audio_batch_decline", id="batch", data={"origin_session": "current"})
        self.batches.audio_batch_decline.assert_awaited_once_with("manager", "p", "batch", session_id="current")
        self.assistant.get_session.return_value.superseded_by = "replacement"
        await self.call("audio_orders", id="current")
        self.batches.audio_batches.assert_awaited_with("manager", "p", session_id="current", refresh=False)
        with self.assertRaisesRegex(ValueError, "studio_invalid_session"):
            await self.call("audio_batch_confirm", id="batch", data={"origin_session": "current"})

    async def test_superseded_session_cannot_confirm(self):
        self.assistant.get_session.return_value.superseded_by = "new"
        with self.assertRaisesRegex(ValueError, "studio_invalid_session"):
            await self.call("audio_confirm", id="mine")
        self.engine.audio_confirm.assert_not_awaited()
