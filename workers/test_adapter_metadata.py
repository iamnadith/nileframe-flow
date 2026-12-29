import importlib.util
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch
from bs4 import BeautifulSoup

spec=importlib.util.spec_from_file_location('adapter_worker',Path(__file__).with_name('flow-worker.py'))
w=importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)


class AdapterMetadata(TestCase):
    def test_structured_fields_for_every_source(self):
        html="""<script type="application/ld+json">{"@type":"VideoObject","name":"Sample title",
        "description":"Sample description","genre":"Drama","actor":{"name":"Sample Name"},
        "productionCompany":{"name":"Studio"},"duration":"PT1H2M","uploadDate":"2025-01-01"}</script>"""
        for provider in w.CUSTOM_SOURCE_SITES:
            with self.subTest(provider=provider):
                address=w.CUSTOM_SOURCE_SITES[provider]['root']
                result=w._page_fields(provider,address,BeautifulSoup(html,'html.parser'))
                self.assertEqual(set(result['patch']),{'title','semanticDescription','tags','performers','studio'})
                self.assertEqual(result['projectData']['durationMinutes'],62)
                for proof in result['provenance'].values():self.assertEqual(proof['sourceUrl'],address)

    def test_exact_native_jav(self):
        page='<h1>Sample title</h1><span itemprop="sku">ABC-123</span><meta itemprop="duration" content="PT2H">'
        for host in ['jable.tv','missav.ai','supjav.com']:
            url='https://'+host+'/videos/abc-123/'
            own=w.native_jav_candidate(url,page,'ABC-123')
            self.assertIsNone(w.native_jav_candidate(url,page,'ABC-124'))
            merged=w.english_metadata('ABC-123',[own])
            self.assertEqual(merged['projectData']['durationMinutes'],120)
            self.assertEqual(merged['provenance']['title']['sourceUrl'],url)

    def test_guru_supplement(self):
        url='https://jav.guru/123/sample/'
        soup=BeautifulSoup('<div class="inside-article"><h1 class="entry-title">ABC-123 Sample title</h1><ul class="infoleft"><li>DVD ID: ABC-123</li></ul></div>','html.parser')
        extra=w._publisher_candidate('javbus','ABC-123','https://www.javbus.com/en/ABC-123',{'referenceCode':'ABC-123','studio':'Sample Studio'},{})
        with patch.object(w,'javbus_metadata',return_value=extra),patch.object(w,'jav321_metadata',side_effect=ValueError):
            result=w.guru_preview(url,soup,None)
            self.assertEqual(result['patch']['studio'],'Sample Studio')
            self.assertEqual(result['provenance']['referenceCode']['sourceUrl'],url)
            extra['referenceCode']='ABC-456'
            self.assertNotIn('studio',w.guru_preview(url,soup,None)['patch'])

    def test_guru_challenge_links_do_not_skip_verification(self):
        from unittest.mock import Mock
        page=Mock()
        page.title.return_value='Just a moment...'
        page.content.return_value='<a href="/">Help</a>'*8
        page.locator.return_value.count.return_value=1
        with patch.object(w.time,'monotonic',side_effect=[0,13]),patch.object(w,'_manual_source_verification',return_value=True) as manual:
            w._guru_document(page)
            manual.assert_called_once_with(page,'JAVGuru','a[href] >> nth=6',cancel_check=None,deadline=None)

    def test_guru_auto_verification_can_finish_before_prompt(self):
        from unittest.mock import Mock
        page=Mock()
        page.title.side_effect=['Just a moment...','Catalog']
        page.content.return_value='<a href="/">Home</a>'*7
        page.locator.return_value.count.return_value=1
        with patch.object(w,'_manual_source_verification') as manual:
            w._guru_document(page)
            manual.assert_not_called()
        page.wait_for_timeout.assert_called_once()
