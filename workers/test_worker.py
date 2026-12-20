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

if __name__ == '__main__':
    unittest.main()
