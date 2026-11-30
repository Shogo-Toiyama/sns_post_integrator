import io
import os
import sys
import tempfile
import types
import unittest

os.environ.update(API_URL='https://example.test', WORKER_TOKEN='t', STATE_FILE=os.path.join(tempfile.mkdtemp(), 'a.json'))
import enrich  # noqa: E402
from PIL import Image  # noqa: E402


def jpeg(width, height, mode='RGB'):
    buffer = io.BytesIO()
    Image.effect_noise((width, height), 90).convert(mode).save(buffer, 'JPEG' if mode == 'RGB' else 'PNG')
    return buffer.getvalue()


class Fake:
    def __init__(self, info=None, error=None):
        self.info, self.error, self.calls = info, error, []

    def install(self):
        enrich.extract = lambda url: self._extract(url)
        enrich.download_image = lambda url: jpeg(1600, 2800)
        enrich.api = lambda method, path, body=None, content_type='application/json': self.calls.append((method, path, body)) or {}
        time_sleep = enrich.time.sleep
        enrich.time.sleep = lambda _s: None
        self.restore = lambda: setattr(enrich.time, 'sleep', time_sleep)

    def _extract(self, url):
        if self.error:
            raise self.error
        return self.info


def item(**kw):
    return {'id': 'a' * 64, 'url': 'https://www.tiktok.com/@a/video/1', 'platform': 'TikTok',
            'has_title': False, 'has_thumbnail': False, **kw}


class EnrichTests(unittest.TestCase):
    def test_expiring_thumbnail_is_copied_without_yt_dlp(self):
        # Threads is not supported by yt-dlp, but its image can still be saved before the URL expires.
        fake = Fake(error=AssertionError('yt-dlp must not be needed'))
        fake.install()
        self.addCleanup(fake.restore)
        enrich.process(item(url='https://www.threads.com/@a/post/x', has_title=True,
                            thumbnail_url='https://scontent.cdninstagram.com/v/t51.82787-15/p.jpg'), {})
        self.assertEqual([c[:2] for c in fake.calls], [
            ('PUT', f"/api/worker/items/{'a' * 64}/thumbnail"), ('POST', f"/api/worker/items/{'a' * 64}")])

    def test_linkedin_thumbnail_is_copied_before_it_expires(self):
        # LinkedIn image URLs are signed and expire, so they are saved like the other sites.
        fake = Fake(error=AssertionError('yt-dlp must not be needed'))
        fake.install()
        self.addCleanup(fake.restore)
        enrich.process(item(url='https://www.linkedin.com/posts/a_b-activity-1-x', has_title=True,
                            thumbnail_url='https://media.licdn.com/dms/image/v2/D/feedshare/0?e=1&t=x'), {})
        self.assertEqual([c[:2] for c in fake.calls], [
            ('PUT', f"/api/worker/items/{'a' * 64}/thumbnail"), ('POST', f"/api/worker/items/{'a' * 64}")])
        self.assertTrue(enrich.allowed('https://lnkd.in/abc'))
        self.assertFalse(enrich.image_allowed('https://static.licdn.com/aero-v1/sc/h/c45fy346jw096z9pbphyyhdz7'))

    def test_failed_copy_falls_back_to_yt_dlp_and_unknown_image_hosts_are_ignored(self):
        fake = Fake({'title': 't', 'thumbnail': 'https://x/new.jpg'})
        fake.install()
        self.addCleanup(fake.restore)
        enrich.process(item(has_title=True, thumbnail_url='https://evil.test/p.jpg'), {})
        self.assertEqual([c[0] for c in fake.calls], ['PUT', 'POST'])  # thumbnail came from yt-dlp, not evil.test
        self.assertTrue(enrich.image_allowed('https://scontent-sjc3-1.cdninstagram.com/a.jpg'))
        for url in ('http://scontent.cdninstagram.com/a.jpg', 'https://cdninstagram.com.evil.test/a.jpg', 'https://192.168.0.5/a.jpg'):
            self.assertFalse(enrich.image_allowed(url), url)

    def test_only_expected_https_sites_are_allowed(self):
        self.assertTrue(enrich.allowed('https://www.instagram.com/reel/x/'))
        self.assertTrue(enrich.allowed('https://youtu.be/abc'))
        for url in ('http://www.tiktok.com/x', 'https://192.168.0.5/x', 'https://tiktok.com.evil.test/x',
                    'https://evil-tiktok.com/x', 'file:///etc/passwd'):
            self.assertFalse(enrich.allowed(url), url)

    def test_images_are_shrunk_under_the_upload_limit(self):
        out = enrich.to_jpeg(jpeg(3000, 5000))
        self.assertLessEqual(len(out), enrich.MAX_UPLOAD)
        image = Image.open(io.BytesIO(out))
        self.assertEqual(image.format, 'JPEG')
        self.assertLessEqual(image.width, 720)
        self.assertLessEqual(image.height, 1280)
        self.assertEqual(Image.open(io.BytesIO(enrich.to_jpeg(jpeg(200, 300, 'RGBA')))).format, 'JPEG')

    def test_picks_the_https_thumbnail(self):
        self.assertEqual(enrich.pick_thumbnail({'thumbnail': 'https://x/a.jpg'}), 'https://x/a.jpg')
        self.assertEqual(enrich.pick_thumbnail({'thumbnails': [
            {'url': 'http://x/insecure.jpg', 'width': 9000, 'height': 9000},
            {'url': 'https://x/small.jpg', 'width': 10, 'height': 10},
            {'url': 'https://x/large.jpg', 'width': 100, 'height': 100}]}), 'https://x/large.jpg')
        self.assertIsNone(enrich.pick_thumbnail({}))

    def test_complete_post_is_uploaded_and_marked_done(self):
        fake = Fake({'title': '猫の動画', 'description': '説明', 'thumbnail': 'https://x/a.jpg'})
        fake.install()
        self.addCleanup(fake.restore)
        attempts = {}
        enrich.process(item(), attempts)
        self.assertEqual([c[:2] for c in fake.calls], [
            ('PUT', f"/api/worker/items/{'a' * 64}/thumbnail"), ('POST', f"/api/worker/items/{'a' * 64}")])
        self.assertEqual(fake.calls[1][2], {'title': '猫の動画', 'summary': '説明'})
        self.assertEqual(attempts, {})

    def test_existing_title_and_thumbnail_are_left_alone(self):
        fake = Fake({'title': 'new', 'thumbnail': 'https://x/a.jpg'})
        fake.install()
        self.addCleanup(fake.restore)
        enrich.process(item(has_title=True), {})
        self.assertEqual(fake.calls[-1][2], {})  # no title sent
        fake.calls.clear()
        enrich.process(item(has_title=True, has_thumbnail=True), {})
        self.assertEqual([c[0] for c in fake.calls], ['POST'])

    def test_failures_are_retried_then_given_up_so_the_queue_never_blocks(self):
        fake = Fake(error=RuntimeError('blocked'))
        fake.install()
        self.addCleanup(fake.restore)
        attempts = {}
        for expected in (1, 2):
            enrich.process(item(), attempts)
            self.assertEqual(fake.calls, [])
            self.assertEqual(attempts, {'a' * 64: expected})
        enrich.process(item(), attempts)
        self.assertEqual(fake.calls, [('POST', f"/api/worker/items/{'a' * 64}", {})])
        self.assertEqual(attempts, {})

    def test_disallowed_site_is_closed_without_contacting_it(self):
        fake = Fake(error=AssertionError('must not be called'))
        fake.install()
        self.addCleanup(fake.restore)
        enrich.process(item(url='https://192.168.0.5/video'), {})
        self.assertEqual(fake.calls, [('POST', f"/api/worker/items/{'a' * 64}", {})])


if __name__ == '__main__':
    unittest.main()
