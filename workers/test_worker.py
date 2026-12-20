"""Offline contract tests for the same Python source distributed to runners."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('runner', Path(__file__).with_name('flow-worker.py'))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

HTML = """
<h3>Example release</h3>
<div class="info">
 <p><span class="header">ID:</span> ABC-001</p>
 <p><span class="header">Studio:</span> Example</p>
 <p><span class="header">Release date:</span> 2026-06-01</p>
 <p class="genre"><a>Example tag</a></p>
</div>
<span class="star-name"><a>Sample performer</a></span>
<a class="avatar-box"><span>Sample performer</span></a>
"""

class MetadataContract(unittest.TestCase):
    def test_exact_code_and_per_field_provenance(self):
        result = runner.javbus_metadata('abc-001', HTML)
        self.assertEqual(result['patch'], dict(referenceCode='ABC-001', title='Example release',
                         performers=['Sample performer'], tags=['Example tag'],studio='Example'))
        self.assertEqual(result['projectData']['releaseDate'], '2026-06-01')
        self.assertEqual(set(result['patch']), set(result['provenance']))

    def test_wrong_code_or_missing_id_never_accepted(self):
        for code, html in [('ABC-01', HTML), ('ABC-001', HTML.replace('ID:', 'Other:')),
                           ('ABC-001', '<title>Verify your browser</title>')]:
            with self.subTest(code=code), self.assertRaises(ValueError):
                runner.javbus_metadata(code, html)

    def test_watcher_uses_publication_date_only(self):
        from bs4 import BeautifulSoup
        sample = BeautifulSoup('<p>Today</p>', 'html.parser')
        with patch.object(runner, 'public_html', return_value=sample):
            self.assertIsNone(runner.published_date({'url':'https://example.test/'},object()))
        self.assertEqual(runner.parse_date('2026-06-01T05:30:00+05:30'),runner.parse_date('2026-06-01'))

class UavContract(unittest.TestCase):
    def test_latest_feeds_report_dates_and_codes(self):
        from uav_downloader.apps.watch_categories import SITES
        from tempfile import TemporaryDirectory
        for provider,config in SITES.items():
            with self.subTest(provider=provider), TemporaryDirectory() as root:
                worker=runner.Worker('https://flow.example.test','fixture',root)
                reports=[]
                worker.api=lambda path,data:reports.append(data)
                row={'title':'Sample ABC-001','date':'2026-06-01','url':'https://jable.tv/videos/abc-001/'}
                with patch.object(config['browser'],'fetch_page',return_value=[row]):
                    worker.scan({'provider':provider,'category':'latest','baseline':0,'claimToken':'test','id':'sample'})
                self.assertNotIn('error',reports[-1])
                self.assertTrue(reports[-1]['complete'])
                self.assertEqual(reports[0]['items'][0]['referenceCode'],'ABC-001')
                self.assertEqual(reports[0]['items'][0]['publishedAt'],runner.parse_date(row['date']))

    def test_worker_invokes_uav_queue_and_uses_exact_output(self):
        from tempfile import TemporaryDirectory
        from uav_downloader.web import queue
        import threading
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.api=lambda *args:None
            class SampleSite:
                _dest_folder=root
                _temp_folder=str(Path(root)/'temp')
                def is_url_vaildate(self):return True
                def start_download(self):
                    (Path(root)/'sample.mp4').write_bytes(b'synthetic fixture')
                    return True
            with patch.object(queue.sites,'CreateSite',return_value=SampleSite()) as adapter:
                job={'id':'test','stage':'queued','source_url':'https://jable.tv/videos/abc-001/','quality':'highest','generation':1,'claimToken':'test'}
                output=worker.download(job,Path(root),threading.Event())
                self.assertEqual(output.read_bytes(),b'synthetic fixture')
                adapter.assert_called_once()

if __name__ == '__main__':
    unittest.main()
