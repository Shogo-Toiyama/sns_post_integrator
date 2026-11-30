import json
import os
import tempfile
import unittest
from unittest import mock

import analyze


class FrameTimes(unittest.TestCase):
    def test_one_per_second_for_short_videos(self):
        self.assertEqual(analyze.frame_times(3.0), [0.5, 1.5, 2.5])
        self.assertEqual(len(analyze.frame_times(30.4)), 30)

    def test_thirty_spread_over_long_videos(self):
        times = analyze.frame_times(3600.0)
        self.assertEqual(len(times), 30)
        self.assertEqual(times[0], 60.0)
        self.assertEqual(times[-1], 3540.0)

    def test_very_short_or_unknown_length(self):
        self.assertEqual(analyze.frame_times(0.4), [0.2])
        self.assertEqual(analyze.frame_times(0.0), [0.0])


class VideoHosts(unittest.TestCase):
    def test_only_meta_cdn_over_https(self):
        self.assertTrue(analyze.video_url_allowed('https://scontent.cdninstagram.com/v/t50/a.mp4?sig=1'))
        self.assertTrue(analyze.video_url_allowed('https://video.xx.fbcdn.net/v/a.mp4'))
        self.assertFalse(analyze.video_url_allowed('http://scontent.cdninstagram.com/a.mp4'))
        self.assertFalse(analyze.video_url_allowed('https://192.168.1.10/a.mp4'))
        self.assertFalse(analyze.video_url_allowed('https://cdninstagram.com.example.test/a.mp4'))

    def test_threads_post_without_video(self):
        with self.assertRaises(analyze.NoVideo):
            analyze.download_threads({'media_known': True, 'videos': ['https://example.test/a.mp4']}, '/tmp')

    def test_older_threads_post_is_read_from_its_embed_page(self):
        page = ('<img src="https://x.cdninstagram.com/v/t51.82787-19/avatar.jpg?a=1">'
                '<div style="background-image: url(https://x.cdninstagram.com/v/t51.82787-15/card.heic?stp=jpg&amp;b=2)"></div>'
                '<video><source src="https://x.cdninstagram.com/o1/v/t2/f2/m86/clip.mp4?c=3"></video>').encode()
        response = mock.MagicMock()
        response.__enter__.return_value.geturl.return_value = 'https://www.threads.com/@a/post/Abc?xmt=1'
        with mock.patch('urllib.request.urlopen', return_value=response), \
                mock.patch.object(analyze, 'fetch', return_value=page) as fetch:
            videos, images = analyze.threads_media({'url': 'https://www.threads.com/share/x', 'media_known': False})
        fetch.assert_called_once_with('https://www.threads.com/@a/post/Abc/embed', 3_000_000, 30)
        self.assertEqual(videos, ['https://x.cdninstagram.com/o1/v/t2/f2/m86/clip.mp4?c=3'])
        self.assertEqual(images, ['https://x.cdninstagram.com/v/t51.82787-15/card.heic?stp=jpg&b=2'])  # not the avatar

    def test_threads_media_recorded_by_the_server_is_used_as_is(self):
        item = {'url': 'https://www.threads.com/@a/post/1', 'media_known': True,
                'videos': ['https://x.cdninstagram.com/v.mp4'], 'images': ['https://x.cdninstagram.com/i.jpg']}
        with mock.patch.object(analyze, 'fetch', side_effect=AssertionError('no request expected')):
            self.assertEqual(analyze.threads_media(item), (item['videos'], item['images']))


class Download(unittest.TestCase):
    def fake_ydl(self, info=None, error=None):
        ydl = mock.MagicMock()
        ydl.__enter__.return_value = ydl
        if error:
            ydl.extract_info.side_effect = error
        else:
            ydl.extract_info.return_value = info
        return mock.patch('yt_dlp.YoutubeDL', return_value=ydl)

    def test_a_photo_post_becomes_an_image_to_analyze(self):
        item = {'url': 'https://truthsocial.com/@a/1', 'platform': 'Truth Social'}
        image = 'https://static-assets-1.truthsocial.com/media/a.jpg'
        with self.fake_ydl({'ext': 'jpg', 'url': image, 'formats': []}), self.assertRaises(analyze.NoVideo):
            analyze.download(item, '/tmp')
        self.assertEqual(item['images'], [image])

    def test_truth_social_post_without_media(self):
        item = {'url': 'https://truthsocial.com/@a/2', 'platform': 'Truth Social'}
        with self.fake_ydl(error=IndexError('list index out of range')), self.assertRaises(analyze.NoVideo):
            analyze.download(item, '/tmp')

    def test_missing_vcodec_is_treated_as_video(self):
        item = {'url': 'https://www.linkedin.com/posts/a', 'platform': 'LinkedIn'}
        with self.fake_ydl({'formats': [{'format_id': 'mp4', 'vcodec': None}]}), \
                mock.patch('glob.glob', return_value=['/tmp/video.mp4']):
            self.assertEqual(analyze.download(item, '/tmp'), '/tmp/video.mp4')

    def test_youtube_community_post(self):
        with self.assertRaises(analyze.NoVideo):
            analyze.download({'url': 'https://youtube.com/post/Ugkx1', 'platform': 'YouTube'}, '/tmp')


class Transcript(unittest.TestCase):
    def test_low_confidence_lines_are_dropped(self):
        whisper = {'segments': [{'text': ' You', 'confidence': 0.3}, {'text': 'Hello there.', 'confidence': 0.9},
                                {'text': 'Bye.', 'confidence': 0.6}]}
        self.assertEqual(analyze.transcript_text(whisper), 'Hello there. Bye.')
        self.assertEqual(analyze.transcript_text({}), '')


class RunOnce(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.mkdtemp()
        patches = [
            mock.patch.object(analyze, 'ANALYZER_TOKEN', 't'),
            mock.patch.object(analyze, 'WHISPER_URL', 'https://whisper.test'),
            mock.patch.object(analyze, 'GEMMA_URL', 'https://gemma.test'),
            mock.patch.object(analyze, 'WORK_DIR', os.path.join(self.folder, 'work')),
            mock.patch.object(analyze, 'STATE_FILE', os.path.join(self.folder, 'attempts.json')),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.calls = []

    def fake_api(self, items):
        def api(method, path, body=None, content_type='application/json'):
            if path == '/api/worker/analysis-pending':
                return {'items': items}
            self.calls.append((method, path, body if content_type == 'application/json' else content_type))
            return {'saved': True}
        return mock.patch.object(analyze, 'api', side_effect=api)

    def test_post_without_video_is_marked(self):
        item = {'id': 'a', 'url': 'https://x.com/a/status/1', 'platform': 'X', 'has_thumbnail': True, 'videos': []}
        with self.fake_api([item]), mock.patch.object(analyze, 'download', side_effect=analyze.NoVideo('text only')), \
                mock.patch.object(analyze, 'collect_images', return_value=[]):
            analyze.run_once()
        self.assertEqual(self.calls, [('POST', '/api/worker/items/a/analysis', {'status': 'no_video'})])

    def test_a_post_without_video_is_analyzed_from_all_its_images(self):
        item = {'id': 'd', 'url': 'https://x.com/a/status/2', 'platform': 'X', 'has_thumbnail': True, 'text': 'タイトル'}

        def fake_collect(_item, extra_text):
            extra_text.append('ポストの本文')
            return ['https://pbs.twimg.com/media/a.jpg', 'https://pbs.twimg.com/media/b.jpg']

        with self.fake_api([item]), \
                mock.patch.object(analyze, 'download', side_effect=analyze.NoVideo('photo post')), \
                mock.patch.object(analyze, 'collect_images', side_effect=fake_collect), \
                mock.patch.object(analyze, 'fetch', side_effect=[b'one', b'two']), \
                mock.patch.object(analyze.enrich, 'to_jpeg', side_effect=lambda data: data), \
                mock.patch.object(analyze, 'describe_images', return_value={'summary': '写真2枚', 'on_screen_text': []}) as describe, \
                mock.patch.object(analyze, 'choose_topics', return_value=['旅行・観光地']) as topics:
            analyze.run_once()
        self.assertEqual(len(describe.call_args.args[0]), 2)  # both images in one request
        topics.assert_called_once_with('写真2枚', '', '', 'タイトル\nポストの本文')
        self.assertEqual(self.calls, [('POST', '/api/worker/items/d/analysis', {
            'kind': 'images', 'video_summary': '写真2枚', 'on_screen_text': [], 'transcript': '', 'topics': ['旅行・観光地'],
        })])

    def test_gives_up_after_three_failures(self):
        item = {'id': 'b', 'url': 'https://www.tiktok.com/@a/video/1', 'platform': 'TikTok', 'has_thumbnail': True}
        with self.fake_api([item]), mock.patch.object(analyze, 'download', side_effect=OSError('network')):
            for _ in range(2):
                analyze.run_once()
            self.assertEqual(self.calls, [])
            with open(analyze.STATE_FILE) as handle:
                self.assertEqual(json.load(handle), {'b': 2})
            analyze.run_once()
        self.assertEqual(self.calls, [('POST', '/api/worker/items/b/analysis', {'status': 'failed'})])

    def test_saves_the_result_and_a_thumbnail_when_missing(self):
        item = {'id': 'c', 'url': 'https://www.tiktok.com/@a/video/2', 'platform': 'TikTok', 'has_thumbnail': False}
        def fake_download(_item, folder):
            path = os.path.join(folder, 'video.mp4')
            open(path, 'wb').close()
            return path

        def fake_frames(_src, folder, _duration):
            frames = []
            for index, at in enumerate((0.5, 1.5, 2.5)):
                path = os.path.join(folder, f'f{index}.jpg')
                with open(path, 'wb') as handle:
                    handle.write(f'frame{index}'.encode())
                frames.append((at, path))
            return frames

        with self.fake_api([item]), \
                mock.patch.object(analyze, 'download', side_effect=fake_download), \
                mock.patch.object(analyze, 'probe', return_value={'duration': 3.0, 'has_video': True, 'has_audio': True}), \
                mock.patch.object(analyze, 'grab_frames', side_effect=fake_frames), \
                mock.patch.object(analyze, 'extract_audio', return_value='audio.m4a'), \
                mock.patch.object(analyze, 'transcribe', return_value={'segments': [{'text': 'hi', 'confidence': 0.9}]}), \
                mock.patch.object(analyze, 'describe', return_value={'summary': '猫が跳ねる', 'on_screen_text': ['A', 'A', 'B']}), \
                mock.patch.object(analyze, 'choose_topics', return_value=['動物・ペット']) as topics, \
                mock.patch.object(analyze.enrich, 'to_jpeg', return_value=b'small') as to_jpeg:
            analyze.run_once()
        topics.assert_called_once_with('猫が跳ねる', 'A B', 'hi', '')
        to_jpeg.assert_called_once_with(b'frame1')  # the middle frame became the thumbnail
        self.assertEqual(self.calls, [
            ('PUT', '/api/worker/items/c/thumbnail', 'image/jpeg'),
            ('POST', '/api/worker/items/c/analysis',
             {'kind': 'video', 'video_summary': '猫が跳ねる', 'on_screen_text': ['A', 'B'], 'transcript': 'hi', 'topics': ['動物・ペット']}),
        ])
        self.assertEqual(os.listdir(analyze.WORK_DIR), [])  # the video and the frames are gone


if __name__ == '__main__':
    unittest.main()
