import unittest
from types import SimpleNamespace

from model_directory import display_entry
from task_scope import project_busy, task_episodes, video_setting


class TaskModelTest(unittest.TestCase):
    def test_scope_is_explicit_ordered_and_independent_of_open_episode(self):
        body = {'episodeId': 'a', 'episodeIds': ['a', 'b', 'c'], 'targets': [
            {'id': 'c', 'title': 'C', 'sourceText': 'c', 'nativeVideoResolution': None, 'resolvedVideoResolution': '768p'},
            {'id': 'b', 'title': 'B', 'sourceText': 'b', 'nativeVideoResolution': '1080p'},
        ]}
        targets = task_episodes(body)
        self.assertEqual([t['episodeId'] for t in targets], ['c', 'b'])
        spec = {'spec_status': 'available', 'default_resolution': '1080p', 'seconds_by_resolution': {'768p': [3, 4], '1080p': [4]}}
        self.assertEqual([video_setting(t, True, spec, 'p/model', None)['resolution'] for t in targets], ['768p', '1080p'])
        spec['seconds_by_resolution'].pop('768p')
        self.assertEqual(video_setting(targets[0], True, spec, 'p/model', None), {'unavailable': 'studio_video_resolution_conflict'})
        for bad in ([], [body['targets'][0]] * 2, [{**body['targets'][0], 'id': 'other'}]):
            with self.assertRaisesRegex(ValueError, 'studio_task_range_invalid'):
                task_episodes({**body, 'targets': bad})

    def test_active_and_queued_turns_protect_only_their_project(self):
        session = SimpleNamespace(project_name='p', status='idle')
        manager = SimpleNamespace(sessions={'s': session}, get_queued_messages_snapshot=lambda _: [{'state': 'queued'}])
        service = SimpleNamespace(session_manager=manager)
        self.assertTrue(project_busy(service, 'p'))
        self.assertFalse(project_busy(service, 'q'))

    def test_platform_metadata_is_optional_and_aliases_are_display_only(self):
        row = {'id': 'callable', 'kind': 'image', 'display_name': 'Public', 'aliases': ['old', 'old', 5],
               'picker': {'family_id': 'group', 'family_name': 'Family', 'variant_label': 'Plus', 'recommended': False}}
        self.assertEqual(display_entry(row)['aliases'], ['old'])
        self.assertEqual(display_entry(row)['family']['variant'], 'Plus')
        self.assertNotIn('family', display_entry({**row, 'picker': {'family_id': 'group'}}))
        self.assertEqual(display_entry({'id': 'legacy'})['display_name'], 'legacy')
