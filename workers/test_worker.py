"""Offline contract tests for the same Python source distributed to runners."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
import json
import urllib.parse
import urllib.error
import io
import os
from contextlib import redirect_stderr, redirect_stdout
from tempfile import TemporaryDirectory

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
    def setUp(self):
        missing=patch.object(runner,'r18dev_metadata',side_effect=ValueError('The provider did not return a matching release identifier'))
        missing.start();self.addCleanup(missing.stop)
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

    def test_provider_fields_match_flow_utf16_bounds_and_empty_labels_are_omitted(self):
        long_name = '\U0001f3ac' * 100
        html = HTML.replace('Example release', long_name * 4).replace('Sample performer', long_name).replace('Example tag', long_name)
        result = runner.javbus_metadata('ABC-001', html)
        self.assertEqual(len(result['patch']['title'].encode('utf-16-le')) // 2, 254)
        for field in ('performers', 'tags'):
            self.assertEqual(len(result['patch'][field]), 1)
            self.assertLessEqual(len(result['patch'][field][0].encode('utf-16-le')) // 2, 80)

    def test_invalid_metadata_result_is_reported_once_and_does_not_stop_a_transfer(self):
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            reports = []
            task = {'id': 'metadata-fixture', 'referenceCode': 'ABC-001', 'claimToken': 't' * 43}
            def api(path, data):
                if path == '/browse/claim':
                    return {'task': None}
                if path == '/metadata/claim':
                    return {'task': task}
                if path == '/metadata/metadata-fixture/result':
                    reports.append(data)
                    if len(reports) == 1:
                        raise runner.RemoteError(400, message='private provider content')
                    return {'ok': True}
                if path == '/scans/claim':
                    return {'scan': None}
                if path == '/claim':
                    return {'job': {'id': 'unrelated-transfer'}}
                self.fail('Unexpected operation ' + path)
            worker.api = api
            with patch.object(runner, 'javdb_metadata', side_effect=ValueError('The provider returned a different reference code')), patch.object(runner, 'javbus_metadata', return_value={'malformed': 'private content'}), patch.object(runner,'english_metadata',return_value={'malformed':'private content'}), patch.object(worker, 'process') as transfer, redirect_stderr(io.StringIO()):
                worker.run(once=True)
            transfer.assert_called_once_with({'id': 'unrelated-transfer'})
            self.assertEqual(len(reports), 2)
            self.assertEqual(reports[1]['candidates'], [])
            self.assertEqual(reports[1]['errors'], [{'provider': 'multi-source', 'error': 'Provider metadata was rejected by Flow (HTTP 400).'}])

    def test_metadata_report_outage_and_stale_claim_have_finite_recovery(self):
        with TemporaryDirectory() as root:
            for status, calls in ((400, 2), (409, 1), (503, 1)):
                with self.subTest(status=status):
                    worker = runner.Worker('https://flow.example.test', 'fixture', root)
                    with patch.object(runner, 'javbus_metadata', side_effect=ValueError('The provider did not return a recognized metadata page')), \
                            patch.object(runner, 'javdb_metadata', side_effect=ValueError('The provider did not return one exact reference-code match')), \
                            patch.object(worker, 'api', side_effect=runner.RemoteError(status)) as report, redirect_stderr(io.StringIO()):
                        worker.lookup_metadata({'id': 'fixture', 'referenceCode': 'ABC-001', 'claimToken': 'c' * 43})
                    self.assertEqual(report.call_count, calls)

    def test_known_provider_validation_error_is_visible_without_raw_provider_details(self):
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            with patch.object(runner, 'javbus_metadata', side_effect=ValueError('The provider did not return a recognized metadata page')), \
                    patch.object(runner, 'javdb_metadata', side_effect=ValueError('The provider did not return one exact reference-code match')), \
                    patch.object(worker, 'api') as report, redirect_stderr(io.StringIO()):
                worker.lookup_metadata({'id': 'fixture', 'referenceCode': 'ABC-001', 'claimToken': 'c' * 43})
            self.assertEqual(report.call_args.args[1]['candidates'], [])
            self.assertEqual(next(e['error'] for e in report.call_args.args[1]['errors'] if e['provider']=='javbus'), 'The provider did not return a recognized metadata page')

class JavDBContract(unittest.TestCase):
    DETAIL = '''<h2 class="title"><strong class="current-title">Fixture release</strong></h2>
    <div class="movie-panel-info">
      <div class="panel-block"><strong>番號:</strong><span class="value"><a>ABC</a>-001</span></div>
      <div class="panel-block"><strong>日期:</strong><span class="value">2026-06-01</span></div>
      <div class="panel-block"><strong>片商:</strong><span class="value"><a>Fixture studio</a></span></div>
      <div class="panel-block"><strong>演員:</strong><span class="value"><a>Fixture performer</a></span></div>
      <div class="panel-block"><strong>類別:</strong><span class="value"><a>Fixture tag</a></span></div>
    </div>'''

    def test_verified_detail_structure_requires_exact_code_and_tracks_each_field_source(self):
        result = runner.javdb_metadata('abc-001', self.DETAIL)
        self.assertEqual(result['referenceCode'], 'ABC-001')
        self.assertEqual(result['patch'], {'referenceCode': 'ABC-001', 'title': 'Fixture release', 'studio': 'Fixture studio',
                                           'performers': ['Fixture performer'], 'tags': ['Fixture tag']})
        self.assertEqual(result['projectData']['releaseDate'], '2026-06-01')
        self.assertEqual(set(result['provenance']), set(result['patch']))
        self.assertTrue(all(v['provider'] == 'javdb' and v['referenceCode'] == 'ABC-001' for v in result['provenance'].values()))
        with self.assertRaises(ValueError):
            runner.javdb_metadata('ABC-002', self.DETAIL)

    def test_search_uses_only_one_exact_code_and_trusted_detail_link(self):
        from bs4 import BeautifulSoup
        listing = '<a href="/v/fixture"><div class="video-title"><strong>ABC-001</strong></div></a>'
        for supplied in (listing, listing.replace('ABC-001', 'ABC-0010'), listing + listing.replace('fixture', 'other')):
            with self.subTest(matches=supplied.count('ABC-001')):
                pages = [BeautifulSoup(supplied, 'html.parser'), BeautifulSoup(self.DETAIL, 'html.parser')]
                with patch.object(runner, 'public_html', side_effect=pages) as fetch:
                    if supplied == listing:
                        result = runner.javdb_metadata('ABC-001')
                        self.assertEqual(result['provider'], 'javdb')
                        self.assertEqual(fetch.call_args.args[0], 'https://javdb.com/v/fixture?locale=en')
                        self.assertEqual(fetch.call_args.kwargs['allowed_hosts'], {'javdb.com', 'www.javdb.com'})
                    else:
                        with self.assertRaises(ValueError):
                            runner.javdb_metadata('ABC-001')
                        self.assertEqual(fetch.call_count, 1)

    def test_metadata_html_rejects_untrusted_hosts_before_fetch(self):
        with patch.object(runner.urllib.request, 'build_opener') as opener:
            with self.assertRaises(ValueError):
                runner.public_html('https://attacker.test/', allowed_hosts={'javdb.com'})
            opener.assert_not_called()

    def test_verified_javdb_candidate_is_used_when_javbus_does_not_return_a_metadata_page(self):
        result = runner.javdb_metadata('ABC-001', self.DETAIL)
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            with patch.object(runner, 'r18dev_metadata', side_effect=ValueError('The provider did not return a matching release identifier')), \
                    patch.object(runner, 'javdb_metadata', return_value=result), patch.object(worker, 'api') as report, redirect_stderr(io.StringIO()):
                worker.lookup_metadata({'id': 'fixture', 'referenceCode': 'ABC-001', 'claimToken': 'c' * 43})
            body = report.call_args.args[1]
            self.assertEqual(body['candidates'][0]['provider'], 'multi-source')
            self.assertEqual(body['candidates'][0]['provenance']['title']['provider'], 'javdb')
            self.assertEqual(body['errors'][0]['provider'], 'r18dev')


class EnglishMetadataContract(unittest.TestCase):
    DATA={'dvd_id':'ABC-001','content_id':'abc00001','title_en':'Example release','title_ja':'\u30b5\u30f3\u30d7\u30eb\u4f5c\u54c1',
          'title_en_is_machine_translation':False,'maker_id':1,'maker_name_en':'Example studio','maker_name_ja':'\u30b9\u30bf\u30b8\u30aa',
          'actresses':[{'id':2,'name_romaji':'Example Performer','name_kanji':'\u4f8b\u540d'}],
          'categories':[{'id':3,'name_en':'Example tag','name_ja':'\u5206\u985e'}],
          'directors':[{'id':4,'name_romaji':'Example Director','name_kanji':'\u76e3\u7763'}],
          'series_id':5,'series_name_en':'Example series','series_name_ja':'\u4f5c\u54c1\u96c6'}

    def candidate(self,**overrides):
        return runner.r18dev_metadata('ABC-001',{'content_id':'abc00001'},{**self.DATA,**overrides})

    def test_exact_dvd_code_is_required_even_when_lookup_returns_a_content_id(self):
        for identity in (None,'ABC-002'):
            with self.subTest(identity=identity),self.assertRaises(ValueError):self.candidate(dvd_id=identity)

    def test_verified_provider_english_fields_keep_originals_and_stable_entity_ids(self):
        result=runner.english_metadata('ABC-001',[self.candidate()])
        self.assertEqual(result['provider'],'multi-source')
        self.assertEqual(result['patch']['title'],'Example release')
        self.assertEqual(result['patch']['performers'],['Example Performer'])
        self.assertEqual(result['projectData']['original']['title'],self.DATA['title_ja'])
        self.assertEqual(result['projectData']['presentation']['formatVersion'],2)
        self.assertTrue(all(e['provider']=='r18dev' and e['sourceId'] for e in result['projectData']['entities']))
        self.assertTrue(all(p['referenceCode']=='ABC-001' and p['provider']=='r18dev' for p in result['provenance'].values()))

    def test_provider_machine_title_and_untranslated_names_are_not_invented_as_english(self):
        raw=self.candidate(title_en_is_machine_translation=True,actresses=[{'id':2,'name_romaji':'','name_kanji':'\u4f8b\u540d'}])
        result=runner.english_metadata('ABC-001',[raw])
        self.assertEqual(result['patch']['title'],'ABC-001')
        self.assertNotIn('performers',result['patch'])
        self.assertIn('title',result['projectData']['presentation']['untranslatedFields'])
        self.assertIn('English title unavailable',result['projectData']['presentation']['notes'])
        self.assertEqual(result['projectData']['entities'][0]['originalName'],'\u4f8b\u540d')

    def test_fields_merge_from_their_actual_provider_and_do_not_join_entities_by_name(self):
        first=self.candidate(categories=[])
        second=runner.javdb_metadata('ABC-001',JavDBContract.DETAIL)
        second['projectData']['entities']=[{'kind':'performer','provider':'javdb','sourceId':'different-provider-id','name':'Example Performer'}]
        result=runner.english_metadata('ABC-001',[first,second])
        self.assertEqual(result['provenance']['title']['provider'],'r18dev')
        self.assertEqual(result['provenance']['tags']['provider'],'javdb')
        self.assertEqual(result['patch']['tags'],['Fixture tag'])
        self.assertEqual(sorted(e['provider'] for e in result['projectData']['entities'] if e['name']=='Example Performer'),['javdb','r18dev'])

    def test_physical_bundle_title_is_preserved_without_becoming_the_film_display_title(self):
        candidate=runner.javdb_metadata('ABC-001',JavDBContract.DETAIL.replace('Fixture release','Limited edition photo set'))
        result=runner.english_metadata('ABC-001',[candidate])
        self.assertEqual(result['patch']['title'],'ABC-001')
        self.assertEqual(result['projectData']['original']['title'],'Limited edition photo set')
        self.assertTrue(any('physical edition' in note for note in result['projectData']['presentation']['notes']))

    def test_partial_english_lists_are_flagged_when_a_name_has_no_verified_english_alias(self):
        for field in ['performers','tags']:
            with self.subTest(field=field):
                first=self.candidate()
                first['patch'][field]=['Example One','Example Two']
                first['projectData']['original'][field]=['Original One','Original Two','\u4f8b\u540d']
                result=runner.english_metadata('ABC-001',[first])
                self.assertEqual(result['patch'][field],['Example One','Example Two'])
                self.assertIn(field,result['projectData']['presentation']['untranslatedFields'])

    def test_a_complete_later_provider_list_replaces_a_partial_list_with_its_own_provenance(self):
        for field in ['performers','tags']:
            with self.subTest(field=field):
                first=self.candidate()
                first['patch'][field]=['Example One','Example Two']
                first['projectData']['original'][field]=['Original One','Original Two','\u4f8b\u540d']
                second=runner.javdb_metadata('ABC-001',JavDBContract.DETAIL)
                second['patch'][field]=['Verified One','Verified Two','Verified Three']
                second['projectData']['original'][field]=['Original One','Original Two','Original Three']
                result=runner.english_metadata('ABC-001',[first,second])
                self.assertEqual(result['patch'][field],['Verified One','Verified Two','Verified Three'])
                self.assertEqual(result['provenance'][field]['provider'],'javdb')
                self.assertNotIn(field,result['projectData']['presentation']['untranslatedFields'])

    def test_english_actor_label_and_provider_tag_facet_keep_stable_links(self):
        html=JavDBContract.DETAIL.replace('\u6f14\u54e1:','Actor(s):').replace('<a>Fixture performer</a>','<a href="/actors/fixtureActor">Fixture performer</a>').replace('<a>Fixture tag</a>','<a href="/tags?c6=12">Fixture tag</a>')
        candidate=runner.javdb_metadata('ABC-001',html)
        self.assertEqual(candidate['patch']['performers'],['Fixture performer'])
        identities={(e['kind'],e['sourceId']) for e in candidate['projectData']['entities']}
        self.assertIn(('performer','fixtureActor'),identities)
        self.assertIn(('tag','/tags?c6=12'),identities)


class TransferOutcomes(unittest.TestCase):
    def test_panel_approval_is_blocked_and_no_download_starts(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            job={'id':'job','asset_id':'00000000-0000-4000-8000-000000000000','upload_id':'upload','generation':1,'claimToken':'token','stage':'queued'}
            with patch.object(worker,'panel',side_effect=runner.RemoteError(428,'panel_approval_required','PRIVATE_URL_AND_TITLE')),patch.object(worker,'release') as released,patch.object(worker,'download') as download,redirect_stderr(io.StringIO()) as errors:
                outcome=worker.process(job)
            self.assertEqual(outcome,'blocked');download.assert_not_called()
            released.assert_called_once_with(job,'blocked','panel_approval_required')
            self.assertIn('stage=queued code=panel_approval_required',errors.getvalue())
            self.assertNotIn('PRIVATE_URL_AND_TITLE',errors.getvalue())

    def test_permanent_failure_reports_failed_and_entrypoint_respects_failure_exit(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            job={'id':'job','asset_id':'00000000-0000-4000-8000-000000000000','upload_id':'upload','generation':1,'claimToken':'token','stage':'queued'}
            with patch.object(worker,'panel',side_effect=runner.RemoteError(403,'untrusted_private_code')),patch.object(worker,'release') as released,redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(worker.process(job),'failed')
            self.assertEqual(released.call_args.args[1],'failed')
            self.assertNotIn('untrusted_private_code',errors.getvalue())
        with patch.object(runner,'main',return_value=1):self.assertEqual(runner.entrypoint(),1)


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


class BrowseContract(unittest.TestCase):
    @staticmethod
    def task(provider='JableTV', **values):
        return {'id': 'browse-fixture', 'provider': provider, 'category': 'latest', 'page': 1,
                'offset': 0, 'query': '', 'claimToken': 'c' * 43, **values}

    def test_each_adapter_lists_its_category_and_correct_page_without_a_download(self):
        from uav_downloader.apps.watch_categories import SITES
        for provider, config in SITES.items():
            with self.subTest(provider=provider):
                row = {'title': 'Fixture ABC-001', 'url': 'https://example.test/video/1',
                       'thumbnail': 'https://cdn.example.test/1.jpg', 'duration': '12:34'}
                with patch.object(config['browser'], 'fetch_page', return_value=[row]) as fetch:
                    result = runner.browse_listing(self.task(provider, page=3))
                self.assertEqual(result['items'], [{'url': row['url'], 'title': row['title'], 'thumbnail': row['thumbnail'],
                                                   'duration': row['duration'], 'referenceCode': 'ABC-001'}])
                self.assertIsNone(result['nextOffset'])
                self.assertFalse(result['hasNext'])
                url = fetch.call_args.args[0]
                if provider == 'JableTV':
                    self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['from'], ['3'])
                elif provider in {'MissAV', 'Hanime1'}:
                    self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['page'], ['3'])
                else:
                    self.assertIn('/3', urllib.parse.urlsplit(url).path)
                if provider == 'Huangguo':
                    self.assertTrue(callable(fetch.call_args.kwargs['cancel_check']))

    def test_each_adapter_uses_its_own_search_url_and_does_not_reuse_the_last_site(self):
        from uav_downloader.apps.watch_categories import SITES
        expected = {'JableTV': 'jable.tv', 'MissAV': 'missav.ai', 'SupJav': 'supjav.com',
                    'Hanime1': 'hanime1.me', 'Huangguo': 'huangguoai.com'}
        for provider, config in SITES.items():
            with self.subTest(provider=provider), patch.object(config['browser'], 'fetch_page', return_value=[]) as fetch:
                result = runner.browse_listing(self.task(provider, query='ABC-001 example', page=2))
                self.assertEqual(result['items'], [])
                url = fetch.call_args.args[0]
                self.assertEqual(urllib.parse.urlsplit(url).hostname, expected[provider])
                self.assertIn('ABC-001', url)
                self.assertNotIn(' ', url)

    def test_explicit_end_and_oversized_page_continuation_keep_every_video(self):
        from uav_downloader.apps.watch_categories import SITES
        class Rows(list):
            has_next = False
        rows = Rows({'title': 'ABC-001', 'url': f'https://jable.tv/videos/fixture-{i}/'} for i in range(105))
        with patch.object(SITES['JableTV']['browser'], 'fetch_page', return_value=rows):
            first = runner.browse_listing(self.task())
            self.assertEqual(len(first['items']), 100)
            self.assertEqual(first['nextOffset'], 100)
            self.assertTrue(first['hasNext'])
            second = runner.browse_listing(self.task(offset=first['nextOffset']))
        self.assertEqual(len(second['items']), 5)
        self.assertIsNone(second['nextOffset'])
        self.assertFalse(second['hasNext'])
        self.assertEqual([item['url'] for item in first['items'] + second['items']], [row['url'] for row in rows])

    def test_payload_byte_budget_and_unicode_fields_do_not_skip_rows(self):
        from uav_downloader.apps.watch_categories import SITES
        class Rows(list):
            has_next = False
        rows = Rows({'title': '\U0001f3ac' * 300, 'url': f'https://jable.tv/videos/{i}/' + 'x' * 1900,
                     'thumbnail': 'https://cdn.example.test/' + 'x' * 1900, 'duration': '1' * 100} for i in range(80))
        offset, seen, chunks = 0, [], 0
        with patch.object(SITES['JableTV']['browser'], 'fetch_page', return_value=rows):
            while True:
                result = runner.browse_listing(self.task(offset=offset))
                self.assertLessEqual(len(json.dumps({'claimToken': 'c' * 43, **result}).encode()), 250000)
                self.assertTrue(all(len(item['title']) <= 200 and len(item['duration']) <= 64 for item in result['items']))
                seen.extend(item['url'] for item in result['items'])
                chunks += 1
                if result['nextOffset'] is None:
                    break
                self.assertGreater(result['nextOffset'], offset)
                offset = result['nextOffset']
        self.assertGreater(chunks, 1)
        self.assertEqual(seen, [row['url'] for row in rows])

    def test_invalid_requests_fail_before_the_source_is_contacted(self):
        from uav_downloader.apps.watch_categories import SITES
        requests = [self.task(provider='missing'), self.task(category='https://attacker.test/'), self.task(page=0),
                    self.task(offset=-1), self.task(page=True), self.task(query='x' * 121)]
        with patch.object(SITES['JableTV']['browser'], 'fetch_page') as fetch:
            for task in requests:
                with self.subTest(task=task), self.assertRaises(ValueError):
                    runner.browse_listing(task)
            fetch.assert_not_called()

    def test_full_fc2_identifier_is_preserved_in_browser_and_watcher_reports(self):
        from uav_downloader.apps.watch_categories import SITES
        variants = ['FC2-PPV-1234567', 'FC2 PPV 1234567', 'FC2-1234567', '\uff26\uff23\uff12\uff0d\uff30\uff30\uff36\uff0d\uff11\uff12\uff13\uff14\uff15\uff16\uff17']
        for title in variants:
            with self.subTest(title=title):
                self.assertEqual(runner.infer_reference_code(title), 'FC2-PPV-1234567')
        row = {'title': 'Fixture FC2-PPV-1234567', 'url': 'https://jable.tv/videos/ppv-1234567/', 'date': '2026-06-01'}
        with patch.object(SITES['JableTV']['browser'], 'fetch_page', return_value=[row]):
            self.assertEqual(runner.browse_listing(self.task())['items'][0]['referenceCode'], 'FC2-PPV-1234567')
            with TemporaryDirectory() as root:
                worker = runner.Worker('https://flow.example.test', 'fixture', root)
                reports = []
                worker.api = lambda path, data: reports.append(data)
                worker.scan({'provider': 'JableTV', 'category': 'latest', 'baseline': 0, 'claimToken': 'test', 'id': 'sample'})
                self.assertEqual(reports[0]['items'][0]['referenceCode'], 'FC2-PPV-1234567')

    def test_provider_failure_is_reported_as_failed_and_a_stale_result_is_discarded(self):
        from uav_downloader.apps.watch_categories import SITES
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            reports = []
            worker.api = lambda path, data: reports.append((path, data))
            with patch.object(SITES['JableTV']['browser'], 'fetch_page', side_effect=RuntimeError('private provider detail')):
                worker.browse(self.task())
            self.assertEqual(reports[0][0], '/browse/browse-fixture/result')
            self.assertEqual(reports[0][1], {'claimToken': 'c' * 43, 'items': [], 'hasNext': False, 'nextOffset': None, 'error': 'RuntimeError'})
            worker.api = lambda *_args: (_ for _ in ()).throw(runner.RemoteError(409, 'stale'))
            with patch.object(runner, 'browse_listing', return_value={'items': [], 'hasNext': False, 'nextOffset': None}):
                worker.browse(self.task())

    def test_once_browses_before_other_work_and_never_queues_or_downloads(self):
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            calls = []
            def api(path, data):
                calls.append(path)
                if path == '/browse/claim':
                    return {'task': self.task()}
                if path == '/browse/browse-fixture/result':
                    return {'ok': True}
                self.fail('Browse triggered another operation: ' + path)
            worker.api = api
            with patch.object(runner, 'browse_listing', return_value={'items': [], 'hasNext': False, 'nextOffset': None}), patch.object(worker, 'download') as download:
                worker.run(once=True)
            self.assertEqual(calls, ['/browse/claim', '/browse/browse-fixture/result'])
            download.assert_not_called()


class ProbeDiagnostics(unittest.TestCase):
    secret = 'NEVER_LOG_THIS_CREDENTIAL'

    def environment(self, root, **extra):
        return {'FLOW_URL': 'https://flow.example.test', 'FLOW_ACCOUNT_ID': 'fixture-account',
                'FLOW_DOWNLOAD_DIR': root, 'ACTIONS_ID_TOKEN_REQUEST_URL': 'https://github.example.test/id?secret=' + self.secret,
                'ACTIONS_ID_TOKEN_REQUEST_TOKEN': self.secret, **extra}

    def invoke(self, env, request):
        out, err = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, env, clear=True), patch.object(runner.sys, 'argv', ['flow-worker.py', '--probe']), \
                patch.object(runner, 'json_request', side_effect=request), redirect_stdout(out), redirect_stderr(err):
            status = runner.entrypoint()
        self.assertNotIn(self.secret, out.getvalue() + err.getvalue())
        self.assertNotIn('Traceback', err.getvalue())
        return status, out.getvalue(), err.getvalue()

    def test_probe_due_and_idle_write_github_output_and_return_zero(self):
        with TemporaryDirectory() as root:
            for due in (False, True):
                with self.subTest(due=due):
                    output = Path(root) / ('due' if due else 'idle')
                    status, out, err = self.invoke(self.environment(root, FLOW_WORKER_TOKEN=self.secret, GITHUB_OUTPUT=str(output)),
                                                   lambda *_args, **_kwargs: {'hasWork': due})
                    self.assertEqual(status, 0)
                    self.assertEqual(err, '')
                    self.assertEqual(output.read_text(), 'has_work=' + str(due).lower() + '\n')
                    self.assertIn('Queued work is available.' if due else 'No work is due.', out)

    def test_identity_network_error_reports_its_phase_without_a_token_or_url(self):
        with TemporaryDirectory() as root:
            status, _, err = self.invoke(self.environment(root), lambda *_args, **_kwargs: (_ for _ in ()).throw(
                urllib.error.URLError('https://github.example.test/?token=' + self.secret)))
        self.assertEqual(status, 1)
        self.assertIn('requesting the GitHub runner identity', err)
        self.assertIn('URLError', err)
        self.assertNotIn('github.example.test', err)

    def test_exchange_error_explains_known_flow_rejection(self):
        with TemporaryDirectory() as root:
            def response(url, *_args, **_kwargs):
                if 'github.example.test' in url:
                    return {'value': self.secret}
                raise runner.RemoteError(403, 'untrusted_code_' + self.secret,
                                         'This workflow or repository is not authorized for the account.', flow=True)
            status, _, err = self.invoke(self.environment(root), response)
        self.assertEqual(status, 1)
        self.assertIn('exchanging the GitHub identity with Flow', err)
        self.assertIn('HTTP 403', err)
        self.assertIn('Sync its worker repository', err)

    def test_work_state_rejection_never_prints_arbitrary_server_content(self):
        with TemporaryDirectory() as root:
            status, _, err = self.invoke(self.environment(root, FLOW_WORKER_TOKEN=self.secret), lambda *_args, **_kwargs: (_ for _ in ()).throw(
                runner.RemoteError(401, self.secret, 'URL https://flow.example.test/private/' + self.secret, flow=True)))
        self.assertEqual(status, 1)
        self.assertIn('checking queued work in Flow', err)
        self.assertIn('HTTP 401', err)
        self.assertNotIn('flow.example.test', err)

    def test_json_request_only_marks_the_exact_flow_origin_as_trusted(self):
        known = 'The worker credential expired or was revoked.'
        for address in ('https://flow.example.test/api/worker/work-state', 'https://github.example.test/id', 'https://flow.example.test.attacker.test/error'):
            with self.subTest(address=address):
                error = urllib.error.HTTPError(address + '?token=' + self.secret, 401, self.secret, {}, io.BytesIO(json.dumps({'error': known}).encode()))
                with patch.object(runner.urllib.request, 'build_opener') as opener:
                    opener.return_value.open.side_effect = error
                    with self.assertRaises(runner.RemoteError) as raised:
                        runner.json_request(address, self.secret, expected_origin='https://flow.example.test')
                own = address.startswith('https://flow.example.test/')
                self.assertEqual(raised.exception.flow, own)
                stderr = io.StringIO()
                with redirect_stderr(stderr):
                    runner.report_failure(raised.exception, phase='checking queued work in Flow')
                self.assertEqual('Reconnect or sync' in stderr.getvalue(), own)
                self.assertNotIn(self.secret, stderr.getvalue())
                self.assertNotIn('https://', stderr.getvalue())

    def test_unexpected_errors_do_not_leak_their_message(self):
        stderr = io.StringIO()
        with patch.object(runner, 'main', side_effect=ValueError('private secret=' + self.secret)), redirect_stderr(stderr):
            status = runner.entrypoint()
        self.assertEqual(status, 1)
        self.assertIn('ValueError', stderr.getvalue())
        self.assertNotIn(self.secret, stderr.getvalue())

    def test_json_api_calls_identify_the_service_and_do_not_change_provider_headers(self):
        with patch.object(runner.urllib.request, 'build_opener') as opener:
            opener.return_value.open.return_value.__enter__.return_value.read.return_value = b'{"ok":true}'
            self.assertEqual(runner.json_request('https://flow.example.test/api/worker/work-state'), {'ok': True})
            request = opener.return_value.open.call_args.args[0]
            self.assertEqual(request.get_header('User-agent'), 'NileframeFlow/0.1')
            self.assertEqual(request.get_header('Accept'), 'application/json')

    def test_html_access_denial_has_a_safe_hosting_hint(self):
        address = 'https://flow.example.test/api/worker/exchange'
        failure = urllib.error.HTTPError(address, 403, self.secret, {'Content-Type': 'text/html'}, io.BytesIO(('<html>' + self.secret + '</html>').encode()))
        with patch.object(runner.urllib.request, 'build_opener') as opener:
            opener.return_value.open.side_effect = failure
            with self.assertRaises(runner.RemoteError) as raised:
                runner.json_request(address, expected_origin='https://flow.example.test')
        stderr = io.StringIO()
        with redirect_stderr(stderr):
            runner.report_failure(raised.exception, phase='exchanging the GitHub identity with Flow')
        self.assertIn('hosting access controls', stderr.getvalue())
        self.assertNotIn(self.secret, stderr.getvalue())
        self.assertNotIn('<html>', stderr.getvalue())

if __name__ == '__main__':
    unittest.main()
