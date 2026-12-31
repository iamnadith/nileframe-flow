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
import copy
from contextlib import redirect_stderr, redirect_stdout
from tempfile import TemporaryDirectory

spec = importlib.util.spec_from_file_location('runner', Path(__file__).with_name('flow-worker.py'))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

_original_http_client=None
def setUpModule():
    global _original_http_client
    _original_http_client=os.environ.get('FLOW_METADATA_HTTP_CLIENT')
    os.environ['FLOW_METADATA_HTTP_CLIENT']='urllib'
    global _profile_mock
    _profile_mock=patch.object(runner,'releaseindex_performer',side_effect=ValueError('Offline fixture'))
    _profile_mock.start()
    global _avchecker_mock
    _avchecker_mock=patch.object(runner,'avchecker_metadata',side_effect=ValueError('Offline fixture'))
    _avchecker_mock.start()

def tearDownModule():
    _avchecker_mock.stop()
    _profile_mock.stop()
    if _original_http_client is None:os.environ.pop('FLOW_METADATA_HTTP_CLIENT',None)
    else:os.environ['FLOW_METADATA_HTTP_CLIENT']=_original_http_client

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

class JavGuruContract(unittest.TestCase):
    HTML='''<article class="inside-article"><h1 class="titl">[ABC-001] An English source title</h1><ul class="infoleft">
        <li>DVD ID: ABC-001</li><li>Release Date: 2026-01-01</li>
        <li>Actress: <a href="https://jav.guru/actress/first/">First Performer</a><a href="/actress/second/">Second Performer</a></li>
        <li>Studio Label: <a href="/studio/example/">Example Studio</a></li><li>Tags: <a href="/tag/documentary/">Documentary</a></li></ul>
        <div class="entry-content">Download links and unrelated promotional copy must not become a synopsis.</div></article>'''

    def test_published_english_fields_require_exact_detail_identity_and_do_not_invent_synopsis(self):
        candidate=runner.javguru_metadata('ABC-001',self.HTML,'https://jav.guru/123/abc-001/')
        self.assertEqual(candidate['patch']['title'],'An English source title')
        self.assertEqual(candidate['patch']['performers'],['First Performer','Second Performer'])
        self.assertEqual(candidate['patch']['studio'],'Example Studio')
        self.assertNotIn('semanticDescription',candidate['patch'])
        self.assertNotIn('caption',candidate['patch'])
        self.assertEqual(candidate['provenance']['title']['provider'],'javguru')
        result=runner.english_metadata('ABC-001',[candidate])
        self.assertEqual(result['patch']['title'],'An English source title')
        self.assertEqual(len(result['projectData']['cast']),2)

    def test_actual_synopsis_and_caption_are_separate_and_wrong_codes_or_hosts_are_rejected(self):
        html=self.HTML+'<div></div>'
        html=html.replace('</article>','<p class="synopsis">A separate source synopsis.</p><p itemprop="caption">A source caption.</p></article>')
        result=runner.javguru_metadata('ABC-001',html)
        self.assertEqual(result['patch']['semanticDescription'],'A separate source synopsis.')
        self.assertEqual(result['patch']['caption'],'A source caption.')
        with self.assertRaises(ValueError):runner.javguru_metadata('ABC-002',html)
        with self.assertRaises(ValueError):runner.javguru_metadata('ABC-001',html,'https://attacker.example/')

    def test_search_does_not_pick_a_top_result_with_a_different_code(self):
        from bs4 import BeautifulSoup
        listing=BeautifulSoup('<div class="grid1"><a href="https://jav.guru/123/abc-002/">ABC-002</a></div>','html.parser')
        with patch.object(runner,'public_html',return_value=listing) as fetch,self.assertRaises(ValueError):runner.javguru_metadata('ABC-001')
        self.assertEqual(fetch.call_count,1)


class MetadataContract(unittest.TestCase):
    def setUp(self):
        jav321=patch.object(runner,'jav321_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        jav321.start();self.addCleanup(jav321.stop)
        translator=patch.object(runner,'translate_source_text',side_effect=ValueError('Offline translation fixture'))
        translator.start();self.addCleanup(translator.stop)
        catalogs=patch.object(runner,'english_catalog_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        catalogs.start();self.addCleanup(catalogs.stop)
        supplemental=patch.object(runner,'javguru_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        supplemental.start();self.addCleanup(supplemental.stop)
        libre=patch.object(runner,'libredmm_metadata',side_effect=ValueError('The provider did not return a matching release identifier'))
        libre.start();self.addCleanup(libre.stop)
        missing=patch.object(runner,'r18dev_metadata',side_effect=ValueError('The provider did not return a matching release identifier'))
        missing.start();self.addCleanup(missing.stop)
        unavailable=patch.object(runner,'javlibrary_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        unavailable.start();self.addCleanup(unavailable.stop)
    def test_exact_code_and_per_field_provenance(self):
        result = runner.javbus_metadata('abc-001', HTML)
        self.assertEqual(result['patch'], dict(referenceCode='ABC-001', title='Example release',
                         performers=['Sample performer'], tags=['Example tag'],categories=['Example tag'],studio='Example'))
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
        # Provider text is retained up to the description budget; the merged
        # display title has its own compact bound and cannot split UTF-16 pairs.
        self.assertEqual(len(result['patch']['title'].encode('utf-16-le')) // 2, 800)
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
    def setUp(self):
        jav321=patch.object(runner,'jav321_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        jav321.start();self.addCleanup(jav321.stop)
        translator=patch.object(runner,'translate_source_text',side_effect=ValueError('Offline translation fixture'))
        translator.start();self.addCleanup(translator.stop)
        catalogs=patch.object(runner,'english_catalog_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        catalogs.start();self.addCleanup(catalogs.stop)
        extra=patch.object(runner,'javguru_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        extra.start();self.addCleanup(extra.stop)
        supplemental=patch.object(runner,'javbus_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        supplemental.start();self.addCleanup(supplemental.stop)
        libre=patch.object(runner,'libredmm_metadata',side_effect=ValueError('The provider did not return a matching release identifier'))
        libre.start();self.addCleanup(libre.stop)
        unavailable=patch.object(runner,'javlibrary_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        unavailable.start();self.addCleanup(unavailable.stop)

    DETAIL = '''<h2 class="title"><strong class="current-title">Fixture release</strong></h2>
    <div class="movie-panel-info">
      <div class="panel-block"><strong>番號:</strong><span class="value"><a>ABC</a>-001</span></div>
      <div class="panel-block"><strong>日期:</strong><span class="value">2026-06-01</span></div>
      <div class="panel-block"><strong>片商:</strong><span class="value"><a>Fixture studio</a></span></div>
      <div class="panel-block"><strong>演員:</strong><span class="value"><a>Fixture performer</a></span></div>
      <div class="panel-block"><strong>類別:</strong><span class="value"><a>Fixture tag</a></span></div>
    </div>'''

    def test_known_detail_hint_bypasses_search_but_rechecks_identity(self):
        from bs4 import BeautifulSoup
        with patch.object(runner,'public_html',return_value=BeautifulSoup(self.DETAIL,'html.parser')) as fetch:
            result=runner.javdb_metadata('ABC-001',source_url='https://javdb.com/v/fixture?locale=en')
            self.assertEqual(result['referenceCode'],'ABC-001');self.assertEqual(fetch.call_count,1)
            with self.assertRaises(ValueError):runner.javdb_metadata('ABC-002',source_url='https://javdb.com/v/fixture?locale=en')
        with patch.object(runner,'public_html') as fetch:
            with self.assertRaises(ValueError):runner.javdb_metadata('ABC-001',source_url='https://evil.test/v/fixture')
            fetch.assert_not_called()
        with patch.object(runner,'javdb_metadata',side_effect=[ValueError('Wrong code'),{'referenceCode':'ABC-001'}]) as fetch:
            self.assertEqual(runner.javdb_with_hints('ABC-001',['https://javdb.com/v/stale'])['referenceCode'],'ABC-001')
            self.assertEqual(fetch.call_count,2)

    def test_verified_detail_structure_requires_exact_code_and_tracks_each_field_source(self):
        result = runner.javdb_metadata('abc-001', self.DETAIL)
        self.assertEqual(result['referenceCode'], 'ABC-001')
        self.assertEqual(result['patch'], {'referenceCode': 'ABC-001', 'title': 'Fixture release', 'studio': 'Fixture studio',
                                           'performers': ['Fixture performer'], 'tags': ['Fixture tag'],'categories':['Fixture tag']})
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
            self.assertTrue(any(error['provider']=='r18dev' for error in body['errors']))


class JavLibraryContract(unittest.TestCase):
    def setUp(self):
        jav321=patch.object(runner,'jav321_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        jav321.start();self.addCleanup(jav321.stop)
        translator=patch.object(runner,'translate_source_text',side_effect=ValueError('Offline translation fixture'))
        translator.start();self.addCleanup(translator.stop)
        catalogs=patch.object(runner,'english_catalog_metadata',side_effect=ValueError('The provider did not return a recognized metadata page'))
        catalogs.start();self.addCleanup(catalogs.stop)
        for name in ['javbus_metadata','javguru_metadata']:
            unavailable=patch.object(runner,name,side_effect=ValueError('The provider did not return a recognized metadata page'))
            unavailable.start();self.addCleanup(unavailable.stop)
    DETAIL='''<html lang="en"><title>ABC-001 Example library release - JAVLibrary</title>
      <div id="video_title"><h3 class="post-title text"><a>ABC-001 Example library release</a></h3></div>
      <div id="video_info"><div id="video_id"><table><tr><td class="header">ID:</td><td class="text">ABC-001</td></tr></table></div>
      <div id="video_date"><span class="text">2026-06-01</span></div>
      <div id="video_length"><span class="text">124</span> min(s)</div>
      <div id="video_maker"><span class="maker"><a href="vl_maker.php?m=maker1">Example Studio</a></span></div>
      <div id="video_label"><span class="label"><a href="vl_label.php?l=label1">Example Label</a></span></div>
      <div id="video_director"><span class="director"><a href="vl_director.php?d=director1">Example Director</a></span></div>
      <div id="video_series"><a href="vl_series.php?s=series1">Example Series</a></div>
      <div id="video_genres"><span class="genre"><a href="vl_genre.php?g=genre1">Example Genre</a></span></div>
      <div id="video_cast"><span class="cast"><span class="star"><a href="vl_star.php?s=actor1">Family Given</a></span><span class="alias">Example Alias</span></span></div>
      </div></html>'''

    def test_english_cast_genres_and_scalar_fields_have_exact_release_provenance(self):
        record=runner.javlibrary_metadata('ABC-001',self.DETAIL)
        self.assertEqual(record['patch'],{'referenceCode':'ABC-001','title':'Example library release','performers':['Family Given'],
            'studio':'Example Studio','categories':['Example Genre'],'tags':['Example Genre']})
        project=record['projectData']
        self.assertEqual(project['releaseDate'],'2026-06-01');self.assertEqual(project['durationMinutes'],124)
        self.assertEqual([project[key] for key in ['director','series','label']],['Example Director','Example Series','Example Label'])
        actor=next(entity for entity in project['entities'] if entity['kind']=='performer')
        self.assertEqual(actor['sourceId'],'actor1');self.assertEqual(actor['name'],'Family Given')
        self.assertEqual(actor['aliases'],['Example Alias'])
        self.assertEqual(set(record['provenance']),set(record['patch']))
        self.assertEqual(set(project['fieldProvenance']),{'releaseDate','durationMinutes','director','series','label'})
        self.assertTrue(all(value['provider']=='javlibrary' and value['referenceCode']=='ABC-001' for value in record['provenance'].values()))

    def test_exact_search_and_direct_redirect_use_canonical_detail_identity(self):
        from bs4 import BeautifulSoup
        search=BeautifulSoup('<div class="video"><a href="?v=wrong"><div class="id">ABC-002</div></a></div><div class="video"><a href="?v=right"><div class="id">ABC-001</div></a></div>','html.parser')
        detail=BeautifulSoup(self.DETAIL,'html.parser')
        with patch.object(runner,'public_html',side_effect=[search,detail]) as fetch:
            record=runner.javlibrary_metadata('ABC-001')
        self.assertEqual(fetch.call_args.args[0],'https://www.javlibrary.com/en/?v=right')
        self.assertEqual(record['provenance']['performers']['sourceUrl'],'https://www.javlibrary.com/en/?v=right')
        detail._flow_source_url='https://www.javlibrary.com/en/?v=redirected'
        with patch.object(runner,'public_html',return_value=detail) as fetch:
            record=runner.javlibrary_metadata('ABC-001')
        self.assertEqual(fetch.call_count,1)
        self.assertEqual(record['provenance']['title']['sourceUrl'],detail._flow_source_url)

    def test_wrong_code_duplicates_challenges_and_external_search_links_fail_closed(self):
        from bs4 import BeautifulSoup
        for html in [self.DETAIL.replace('ABC-001','ABC-002'),self.DETAIL.replace('id="video_id"','id="other"'),'<title>Verify your browser</title>']:
            with self.subTest(html=html[:20]),self.assertRaises(ValueError):runner.javlibrary_metadata('ABC-001',html)
        searches=['<div class="video"><a href="?v=one"><div class="id">ABC-001</div></a><a href="?v=two"><div class="id">ABC-001</div></a></div>',
                  '<div class="video"><a href="https://attacker.test/en/?v=one"><div class="id">ABC-001</div></a></div>']
        for html in searches:
            with patch.object(runner,'public_html',return_value=BeautifulSoup(html,'html.parser')) as fetch,self.assertRaises(ValueError):
                runner.javlibrary_metadata('ABC-001')
            self.assertEqual(fetch.call_count,1)

    def test_aliases_are_bound_to_the_exact_cast_identity_and_generic_counters_are_ignored(self):
        native='\u4f8b\u540d'
        html=self.DETAIL.replace('Family Given',native).replace('Example Alias','Verified Latin Name')
        record=runner.javlibrary_metadata('ABC-001',html)
        self.assertEqual(record['patch']['performers'],['Verified Latin Name'])
        html=html.replace('<span class="alias">Verified Latin Name</span>','<span class="section-meta">Movie(s)</span>')
        record=runner.english_metadata('ABC-001',[runner.javlibrary_metadata('ABC-001',html)])
        self.assertEqual(record['patch']['performers'],[native]);self.assertEqual(record['projectData']['cast'][0]['name'],native)
        self.assertIn('performers',record['projectData']['presentation']['untranslatedFields'])
        self.assertNotIn('Movie(s)',str(record['patch']))

    def test_404_is_a_named_nonfatal_provider_warning_and_success_reports_fields(self):
        record=runner.javlibrary_metadata('ABC-001',self.DETAIL)
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            with patch.object(runner,'r18dev_metadata',side_effect=urllib.error.HTTPError('https://secret.test/PRIVATE',404,'PRIVATE',{},None)),patch.object(runner,'libredmm_metadata',side_effect=ValueError('PRIVATE')),patch.object(runner,'javlibrary_metadata',return_value=record),patch.object(runner,'javdb_metadata',side_effect=ValueError('PRIVATE')),patch.object(worker,'api',return_value={'accepted':1,'autoApproved':True}) as api,redirect_stderr(io.StringIO()) as errors:
                worker.lookup_metadata({'id':'fixture','referenceCode':'ABC-001','claimToken':'x'*43,'sourceTitle':'Actual source title'})
            output=errors.getvalue()
            self.assertIn('provider=r18dev reference=ABC-001 HTTP 404',output)
            self.assertIn('result=approved providers=javlibrary',output)
            self.assertIn('tags',output);self.assertNotIn('categories',output)
            self.assertNotIn('Flow worker failed',output);self.assertNotIn('PRIVATE',output);self.assertNotIn('https://',output)
            self.assertEqual(api.call_args.args[1]['candidates'][0]['patch']['performers'],['Family Given'])


class LibreDMMContract(unittest.TestCase):
    DATA={'movie':{'code':'ABC-001','base_code':'ABC-001','title':'\u30b5\u30f3\u30d7\u30eb\u4f5c\u54c1',
        'release_date':'2026-06-01','runtime_minutes':122,
        'actresses':[{'id':1,'name':'\u4f8b\u540d','ruby':'\u308c\u3044\u3081\u3044'}],
        'makers':[{'id':2,'name':'\u30b9\u30bf\u30b8\u30aa'}],
        'labels':[{'id':3,'name':'Example Label'}],'series':[{'id':4,'name':'Example Series'}],
        'directors':[{'id':5,'name':'Example Director'}],
        'genres':[{'id':6,'name':'Example Genre'},{'id':7,'name':'\u5206\u985e'}],
        'products':[{'content_id':'abc00001','service':'digital','floor':'videoa','preferred':True,
                     'title':'Example release','url':'https://video.dmm.co.jp/av/content/?id=abc00001'}]}}

    def test_exact_work_preserves_actual_names_ids_facts_and_taxonomy_provenance(self):
        record=runner.libredmm_metadata('abc-001',copy.deepcopy(self.DATA))
        self.assertEqual(record['referenceCode'],'ABC-001')
        self.assertEqual(record['patch']['performers'],['\u4f8b\u540d'])
        self.assertEqual(record['patch']['categories'],['Example Genre','\u5206\u985e'])
        self.assertEqual(record['patch']['tags'],record['patch']['categories'])
        self.assertEqual(len(record['projectData']['entities']),7)
        self.assertTrue(all(entity['provider']=='libredmm' and entity['sourceId'].isdigit() for entity in record['projectData']['entities']))
        self.assertEqual(record['projectData']['entities'][0]['aliases'],[],'Ruby is not an English alias')
        result=runner.english_metadata('ABC-001',[record]);data=result['projectData']
        self.assertNotIn('title',result['patch'])
        self.assertEqual(result['projectData']['original']['title'],self.DATA['movie']['title'])
        self.assertEqual(result['patch']['tags'],['Example Genre']);self.assertNotIn('categories',result['patch'])
        self.assertEqual(result['patch']['performers'],['例名']);self.assertEqual(result['projectData']['cast'][0]['name'],'例名')
        self.assertEqual(data['durationMinutes'],122);self.assertTrue({'title','studio'}.issubset(data['completeness']['missingFields']))
        self.assertTrue({'title','performers','studio','tags'}.issubset(data['presentation']['untranslatedFields']))
        self.assertEqual(data['fieldProvenance']['label']['provider'],'libredmm')

    def test_missing_conflicting_or_ambiguous_release_identity_is_rejected(self):
        fixtures=[]
        for updates in ({'code':'ABC-002'},{'base_code':'ABC-002'},{'code':None,'base_code':None}):
            data=copy.deepcopy(self.DATA);data['movie'].update(updates);fixtures.append(data)
        fixtures.extend([{}, {'works':[{'code':'ABC-001'},{'code':'ABC-002'}]},
                         {**copy.deepcopy(self.DATA),'works':[{'code':'ABC-002'}]}])
        for data in fixtures:
            with self.subTest(data=data.keys()),self.assertRaises(ValueError):runner.libredmm_metadata('ABC-001',data)

    def test_preferred_product_must_be_unambiguous_matching_and_safe(self):
        products=self.DATA['movie']['products']
        fixtures=[[],[{**products[0],'preferred':False}],products*2,
            [{**products[0],'url':'https://video.dmm.co.jp/av/content/?id=other00001'}],
            [{**products[0],'url':'https://attacker.test/av/content/?id=abc00001'}],
            [{**products[0],'url':'http://video.dmm.co.jp/av/content/?id=abc00001'}],
            [{**products[0],'url':'https://video.dmm.co.jp:8443/av/content/?id=abc00001'}],
            [{**products[0],'title':'Example release physical edition photo set'}]]
        for values in fixtures:
            data=copy.deepcopy(self.DATA);data['movie']['products']=values
            with self.subTest(products=values),self.assertRaises(ValueError):runner.libredmm_metadata('ABC-001',data)

    def test_secondary_bonus_product_never_replaces_the_canonical_movie(self):
        data=copy.deepcopy(self.DATA)
        data['movie']['products'].append({'content_id':'abc00001bonus','preferred':False,'service':'mono','floor':'dvd',
            'title':'Limited photo set','url':'https://www.dmm.co.jp/mono/dvd/-/detail/=/cid=abc00001bonus/'})
        candidate=runner.libredmm_metadata('ABC-001',data)
        fallback=runner.javdb_metadata('ABC-001',JavDBContract.DETAIL.replace('Fixture release','Limited photo set'))
        result=runner.english_metadata('ABC-001',[candidate,fallback])
        self.assertNotIn('title',result['patch'])
        self.assertEqual(result['projectData']['original']['title'],data['movie']['title'])
        self.assertEqual(result['projectData']['contentId'],'abc00001')

    def test_richer_verified_native_cast_is_preserved_without_inventing_english_names(self):
        first=runner.libredmm_metadata('ABC-001',copy.deepcopy(self.DATA))
        second=runner.javdb_metadata('ABC-001',JavDBContract.DETAIL)
        names=['\u4f8b\u540d','\u5225\u540d']
        second['patch']['performers']=names;second['projectData']['original']['performers']=names
        result=runner.english_metadata('ABC-001',[first,second])
        self.assertEqual(result['patch']['performers'],names);self.assertEqual([person['name'] for person in result['projectData']['cast']],names)
        self.assertIn('performers',result['provenance'])
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])

    def test_larger_native_cast_does_not_discard_existing_verified_english_names(self):
        data=copy.deepcopy(self.DATA);data['movie']['actresses'].insert(0,{'id':8,'name':'Example Performer'})
        first=runner.libredmm_metadata('ABC-001',data)
        second=runner.javdb_metadata('ABC-001',JavDBContract.DETAIL)
        names=['\u4f8b\u540d','\u5225\u540d','\u5225\u4eba']
        second['patch']['performers']=names;second['projectData']['original']['performers']=names
        result=runner.english_metadata('ABC-001',[first,second])
        self.assertEqual(result['patch']['performers'],['Example Performer','\u4f8b\u540d','\u5225\u540d','\u5225\u4eba']);self.assertEqual(len(result['projectData']['cast']),4)
        self.assertEqual(result['provenance']['performers']['provider'],'javdb')

    def test_fetch_is_single_bounded_trusted_json_request_and_is_paced(self):
        with patch.object(runner,'_libredmm_last_request',99.5),patch.object(runner.time,'monotonic',return_value=100),patch.object(runner.time,'sleep') as pause,patch.object(runner,'public_html',return_value=copy.deepcopy(self.DATA)) as fetch:
            runner.libredmm_metadata('ABC-001')
        pause.assert_called_once_with(.5)
        fetch.assert_called_once_with('https://www.libredmm.com/api/v1/movies/ABC-001',allowed_hosts={'libredmm.com','www.libredmm.com'},language='en',as_json=True,timeout=8)
        with patch.object(runner,'_libredmm_last_request',None),patch.object(runner,'public_html',side_effect=urllib.error.HTTPError('https://www.libredmm.com/',429,'rate limited',{},None)) as fetch,self.assertRaises(urllib.error.HTTPError):
            runner.libredmm_metadata('ABC-001')
        self.assertEqual(fetch.call_count,1,'A rate-limited provider is not immediately retried')

    def test_slow_provider_body_cannot_extend_the_request_budget_per_chunk(self):
        class Response:
            fp=None
            def __init__(self):self.reads=0
            def __enter__(self):return self
            def __exit__(self,*args):pass
            def geturl(self):return 'https://www.libredmm.com/api/v1/movies/ABC-001'
            def read(self,size):raise AssertionError('A filling read would hide slow chunks')
            def read1(self,size):self.reads+=1;return b' '
        response=Response()
        with patch.object(runner.time,'monotonic',side_effect=[0,0,3,6,9]),patch.object(runner.urllib.request,'build_opener') as opener:
            opener.return_value.open.return_value=response
            with self.assertRaises(TimeoutError):runner.public_html(response.geturl(),allowed_hosts={'www.libredmm.com'},as_json=True,timeout=8)
        self.assertEqual(response.reads,2,'The third slow chunk is rejected before another read')


class EnglishMetadataContract(unittest.TestCase):
    def test_source_published_english_without_a_translation_flag_is_not_discarded(self):
        data={**self.DATA,'description_en':'A separately supplied English synopsis.','description_ja':'\u65e5\u672c\u8a9e\u306e\u7d39\u4ecb'}
        data.pop('title_en_is_machine_translation')
        raw=runner.r18dev_metadata('ABC-001',{'content_id':'abc00001'},data)
        result=runner.english_metadata('ABC-001',[raw])
        self.assertEqual(result['patch']['title'],'Example release')
        self.assertEqual(result['patch']['semanticDescription'],'A separately supplied English synopsis.')
        self.assertFalse(raw['projectData']['englishTitleVerified'])
        self.assertEqual(result['projectData']['titleTranslationStatus'],'not-declared')
        sources=result['projectData']['textSources']
        self.assertTrue(any(item['language']=='ja' and item['sourceField']=='title_ja' for item in sources))
        self.assertTrue(any(item['language']=='en' and item['sourceField']=='title_en' for item in sources))
        self.assertTrue(any(item['language']=='ja' and item['sourceField']=='description_ja' for item in sources))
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
        self.assertEqual(result['projectData']['presentation']['formatVersion'],7)
        self.assertTrue(all(e['provider']=='r18dev' and e['sourceId'] for e in result['projectData']['entities']))
        self.assertTrue(all(p['referenceCode']=='ABC-001' and p['provider']=='r18dev' for p in result['provenance'].values()))
        self.assertNotIn('categories',result['patch']);self.assertEqual(result['patch']['tags'],['Example tag'])

    def test_full_available_field_inventory_includes_real_names_genres_and_fact_provenance(self):
        raw=self.candidate(runtime_mins=123,release_date='2026-06-01',label_id=6,label_name_en='Example Label')
        record=runner.english_metadata('ABC-001',[raw])
        completeness=record['projectData']['completeness']
        self.assertEqual(completeness['missingFields'],[])
        self.assertEqual(completeness['partialEnglishFields'],[])
        self.assertEqual(set(completeness['availableFields']),{'title','performers','studio','tags','releaseDate','durationMinutes','director','series','label'})
        self.assertEqual(record['projectData']['label'],'Example Label')
        self.assertEqual(record['projectData']['fieldProvenance']['director']['provider'],'r18dev')

    def test_title_and_reference_are_separate_and_missing_provider_title_does_not_replace_source_title(self):
        raw=self.candidate(title_en='ABC-001',title_ja='ABC-001')
        self.assertNotIn('title',raw['patch'])
        record=runner.english_metadata('ABC-001',[raw],'Actual source video title')
        self.assertNotIn('title',record['patch'])
        self.assertEqual(record['patch']['referenceCode'],'ABC-001')
        self.assertEqual(record['projectData']['sourceTitle'],'Actual source video title')
        self.assertIn('title',record['projectData']['completeness']['missingFields'])

    def test_source_machine_title_is_retained_and_labelled_under_the_english_policy(self):
        raw=self.candidate(title_en='Machine provider title',title_en_is_machine_translation=True,title_ja='')
        self.assertEqual(raw['patch']['title'],'Machine provider title')
        result=runner.english_metadata('ABC-001',[raw])
        self.assertEqual(result['patch']['title'],'Machine provider title')
        self.assertEqual(result['projectData']['titleTranslationStatus'],'declared-machine')

    def test_provider_machine_title_and_untranslated_names_are_not_invented_as_english(self):
        raw=self.candidate(title_en_is_machine_translation=True,actresses=[{'id':2,'name_romaji':'','name_kanji':'\u4f8b\u540d'}])
        result=runner.english_metadata('ABC-001',[raw])
        self.assertEqual(result['patch']['title'],'Example release')
        self.assertEqual(result['projectData']['original']['title'],self.DATA['title_ja'])
        self.assertEqual(result['patch']['performers'],['例名'])
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])
        self.assertNotIn('title',result['projectData']['presentation']['untranslatedFields'])
        self.assertEqual(result['projectData']['titleTranslationStatus'],'declared-machine')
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
        self.assertNotIn('title',result['patch'])
        self.assertIn('title',result['projectData']['completeness']['missingFields'])
        self.assertEqual(result['projectData']['original']['title'],'Limited edition photo set')
        self.assertTrue(any('physical edition' in note for note in result['projectData']['presentation']['notes']))

    def test_digital_store_exclusivity_is_not_mistaken_for_a_physical_bundle(self):
        title='FANZA exclusive '+self.DATA['title_ja']
        raw=self.candidate(title_en_is_machine_translation=True,title_ja=title)
        record=runner.english_metadata('ABC-001',[raw])
        self.assertEqual(record['patch']['title'],'Example release')
        self.assertEqual(record['projectData']['original']['title'],title)
        self.assertNotIn('title',record['projectData']['presentation']['untranslatedFields'])
        self.assertNotIn('title',record['projectData']['completeness']['missingFields'])
        self.assertFalse(any('physical edition' in note for note in record['projectData']['presentation']['notes']))

    def test_javdb_runtime_parenthesized_units_are_normalized(self):
        html=JavDBContract.DETAIL.replace('</div>\n    </div>', '</div>\n    </div>')
        html=html.replace('<div class="movie-panel-info">','<div class="movie-panel-info"><div class="panel-block"><strong>Duration:</strong><span class="value">124 minute(s)</span></div>')
        self.assertEqual(runner.javdb_metadata('ABC-001',html)['projectData']['durationMinutes'],124)

    def test_partial_english_lists_are_flagged_when_a_name_has_no_verified_english_alias(self):
        for field in ['performers','tags']:
            with self.subTest(field=field):
                first=self.candidate()
                first['patch'][field]=['Example One','Example Two']
                first['projectData']['original'][field]=['Original One','Original Two','\u4f8b\u540d']
                if field=='performers':
                    first['projectData']['entities']=[entry for entry in first['projectData']['entities'] if entry['kind']!='performer']+[
                        {'kind':'performer','provider':'r18dev','sourceId':str(100+i),'name':name,'originalName':original,'aliases':[]}
                        for i,(name,original) in enumerate(zip(['Example One','Example Two','\u4f8b\u540d'],['Original One','Original Two','\u4f8b\u540d']))]
                result=runner.english_metadata('ABC-001',[first])
                expected=['Example One','Example Two','例名'] if field=='performers' else ['Example One','Example Two']
                self.assertEqual(result['patch'][field],expected)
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
                if field=='performers':
                    first['projectData']['entities']=[entry for entry in first['projectData']['entities'] if entry['kind']!='performer']+[
                        {'kind':'performer','provider':'r18dev','sourceId':str(100+i),'name':name,'originalName':original,'aliases':[]}
                        for i,(name,original) in enumerate(zip(['Example One','Example Two','\u4f8b\u540d'],['Original One','Original Two','\u4f8b\u540d']))]
                    second['projectData']['entities']=[entry for entry in second['projectData']['entities'] if entry['kind']!='performer']+[
                        {'kind':'performer','provider':'javdb','sourceId':'person'+str(i),'name':name,'originalName':original,'aliases':[]}
                        for i,(name,original) in enumerate(zip(second['patch'][field],['Original One','Original Two','\u4f8b\u540d']))]
                result=runner.english_metadata('ABC-001',[first,second])
                self.assertEqual(result['patch'][field],['Example One','Example Two','Verified Three'] if field=='performers' else ['Example One','Example Two','Verified One','Verified Two','Verified Three'])
                self.assertEqual(result['provenance'][field]['provider'],'javdb')
                self.assertNotIn(field,result['projectData']['presentation']['untranslatedFields'])

    def test_english_actor_label_and_provider_tag_facet_keep_stable_links(self):
        html=JavDBContract.DETAIL.replace('\u6f14\u54e1:','Actor(s):').replace('<a>Fixture performer</a>','<a href="/actors/fixtureActor">Fixture performer</a>').replace('<a>Fixture tag</a>','<a href="/tags?c6=12">Fixture tag</a>')
        candidate=runner.javdb_metadata('ABC-001',html)
        self.assertEqual(candidate['patch']['performers'],['Fixture performer'])
        identities={(e['kind'],e['sourceId']) for e in candidate['projectData']['entities']}
        self.assertIn(('performer','fixtureActor'),identities)
        self.assertIn(('tag','/tags?c6=12'),identities)


class JavTrailersContract(unittest.TestCase):
    CREDIT={'_id':'a'*24,'slug':'sample-performer','name':'Sample Performer','jpName':'\u5c71\u7530\u82b1\u5b50','link':'12345'}
    MOVIE={'contentId':'abc00001','dvdId':'ABC-001','title':'A documentary sample film','jpTitle':'\u539f\u984c\u306e\u6620\u753b',
           'casts':[CREDIT],'studio':{'_id':'b'*24,'name':'Sample Studio','jpName':'\u4f1a\u793e'},
           'categories':[{'_id':'c'*24,'name':'Documentary','jpName':'\u8a18\u9332'}],
           'series':{'_id':'d'*24,'name':'Sample Series','jpName':'\u9023\u4f5c'},'director':'Sample Director','jpDirector':'\u76e3\u7763','duration':122,'releaseDate':'2026-06-01T00:00:00Z'}

    def setUp(self):runner._performer_profile_cache.clear()

    @staticmethod
    def soup(value):
        from bs4 import BeautifulSoup
        flat=[]
        def encode(value):
            index=len(flat);flat.append(None)
            if isinstance(value,dict):flat[index]={key:encode(item) for key,item in value.items()}
            elif isinstance(value,list):flat[index]=[encode(item) for item in value]
            else:flat[index]=value
            return index
        encode(value)
        return BeautifulSoup('<script type="application/json" id="__NUXT_DATA__">'+json.dumps(flat)+'</script>','html.parser')

    def test_missing_english_names_after_the_third_credit_use_a_bounded_profile_budget(self):
        casts=[{**self.CREDIT,'_id':format(index+1,'024x'),'slug':'profile-'+str(index),'name':None,'jpName':'\u539f\u540d'+str(index),'link':str(10000+index)} for index in range(20)]
        def lookup(credit):
            return {'provider':'javtrailers','sourceId':credit['_id'],'name':'Verified '+credit['slug'],'originalName':credit['jpName'],'status':'verified','sourceUrl':'https://javtrailers.com/casts/'+credit['slug']}
        with patch.object(runner,'javtrailers_performer',side_effect=lookup) as fetch:
            candidate=runner.javtrailers_metadata('ABC-001',self.identity(),self.soup({**self.MOVIE,'casts':casts}))
        self.assertEqual(fetch.call_count,16)
        self.assertIn('Verified profile-15',candidate['patch']['performers'])
        self.assertEqual(len([entity for entity in candidate['projectData']['entities'] if entity['kind']=='performer']),20)
        self.assertEqual(len(candidate['projectData']['original']['performers']),20)

    def identity(self):
        data=copy.deepcopy(LibreDMMContract.DATA);data['movie']['actresses'][0]['id']=int(self.CREDIT['link'])
        return runner.libredmm_metadata('ABC-001',data)

    def test_exact_release_uses_source_english_and_separate_verified_profile(self):
        movie=self.soup(self.MOVIE);profile=self.soup(self.CREDIT)
        with patch.object(runner,'public_html',return_value=profile) as fetch:
            candidate=runner.javtrailers_metadata('ABC-001',self.identity(),movie)
        self.assertEqual(fetch.call_args.args[0],'https://javtrailers.com/casts/sample-performer')
        self.assertEqual(candidate['patch']['title'],'A documentary sample film')
        self.assertEqual(candidate['patch']['performers'],['Sample Performer'])
        self.assertEqual(candidate['projectData']['performerLookups'][0]['status'],'verified')
        self.assertEqual(candidate['projectData']['entities'][0]['sourceUrl'],'https://javtrailers.com/casts/sample-performer')
        self.assertEqual(candidate['projectData']['titleTranslationStatus'],'not-declared')
        self.assertEqual(candidate['projectData']['identityProof']['contentId'],'abc00001')
        self.assertEqual(candidate['provenance']['title']['sourceUrl'],'https://javtrailers.com/video/abc00001')
        self.assertEqual(candidate['projectData']['series'],'Sample Series')
        self.assertEqual(candidate['projectData']['director'],'Sample Director')
        self.assertEqual(candidate['projectData']['fieldProvenance']['director']['provider'],'javtrailers')

    def test_different_codes_content_ids_and_duplicate_matches_fail_closed(self):
        for changes in [{'dvdId':'ABC-002'},{'contentId':'other00001'}]:
            with self.subTest(changes=changes),self.assertRaises(ValueError):
                runner.javtrailers_metadata('ABC-001',self.identity(),self.soup({**self.MOVIE,**changes}))
        with self.assertRaises(ValueError):runner.javtrailers_metadata('ABC-001',self.identity(),self.soup([self.MOVIE,self.MOVIE]))

    def test_product_identity_chain_rejects_wrong_code_url_and_provider(self):
        for field,value in [('provider','untrusted'),('referenceCode','ABC-002')]:
            identity=self.identity();identity[field]=value
            with self.subTest(field=field),self.assertRaises(ValueError):runner.javtrailers_metadata('ABC-001',identity,self.soup(self.MOVIE))
        for url in ['https://other.example.test/?cid=abc00001','https://video.dmm.co.jp/?cid=other00001','https://video.dmm.co.jp/?cid=abc00001&cid=abc00001']:
            identity=self.identity();identity['projectData']['preferredProduct']['sourceUrl']=url
            with self.subTest(url=url),self.assertRaises(ValueError):runner.javtrailers_metadata('ABC-001',identity,self.soup(self.MOVIE))

    def test_positive_profile_cache_preserves_exact_actor_identity(self):
        with patch.object(runner,'public_html',return_value=self.soup(self.CREDIT)) as fetch:
            first=runner.javtrailers_performer(self.CREDIT);second=runner.javtrailers_performer(self.CREDIT)
        self.assertEqual(fetch.call_count,1);self.assertEqual(first,second)
        other={**self.CREDIT,'jpName':'Different original'}
        with self.assertRaises(ValueError):runner.javtrailers_performer(other,self.soup(self.CREDIT))

    def test_negative_profile_cache_prevents_repeated_failed_requests(self):
        with patch.object(runner,'public_html',side_effect=urllib.error.HTTPError('https://javtrailers.com',403,'blocked',{},None)) as fetch:
            with self.assertRaises(urllib.error.HTTPError):runner.javtrailers_performer(self.CREDIT)
            with self.assertRaises(ValueError):runner.javtrailers_performer(self.CREDIT)
        self.assertEqual(fetch.call_count,1)

    def test_failed_profile_keeps_published_credit_and_reports_lookup_gap(self):
        with patch.object(runner,'public_html',side_effect=TimeoutError()):
            candidate=runner.javtrailers_metadata('ABC-001',self.identity(),self.soup(self.MOVIE))
        self.assertEqual(candidate['patch']['performers'],['Sample Performer'])
        self.assertEqual(candidate['projectData']['performerLookups'][0]['status'],'unavailable')
        self.assertEqual(candidate['projectData']['entities'][0]['sourceUrl'],'https://javtrailers.com/video/abc00001')

    def test_separate_profiles_update_other_linked_provider_names_without_changing_ids(self):
        identity=self.identity();identity['patch']['performers']=[self.CREDIT['jpName']]
        identity['projectData']['director']='\u76e3\u7763'
        identity['projectData']['original']['performers']=[self.CREDIT['jpName']]
        identity['projectData']['entities'][0].update(name=self.CREDIT['jpName'],originalName=self.CREDIT['jpName'])
        with patch.object(runner,'public_html',return_value=self.soup(self.CREDIT)):
            english=runner.javtrailers_metadata('ABC-001',identity,self.soup(self.MOVIE))
        result=runner.english_metadata('ABC-001',[identity,english])
        self.assertEqual(result['patch']['title'],'A documentary sample film')
        self.assertEqual(result['patch']['performers'],['Sample Performer'])
        linked=next(value for value in result['projectData']['entities'] if value['provider']=='libredmm' and value['kind']=='performer')
        self.assertEqual(linked['sourceId'],self.CREDIT['link']);self.assertEqual(linked['name'],'Sample Performer')
        self.assertEqual(linked['nameProvenance']['sourceId'],'a'*24)
        self.assertEqual(linked['nameProvenance']['sourceUrl'],'https://javtrailers.com/casts/sample-performer')
        self.assertEqual(result['projectData']['performerLookups'][0]['sourceId'],'a'*24)
        self.assertEqual(result['projectData']['titleTranslationStatus'],'not-declared')
        self.assertEqual(result['projectData']['director'],'Sample Director')
        self.assertNotIn('director',result['projectData']['presentation']['untranslatedFields'])

    def test_malformed_profile_graph_and_slug_cannot_trigger_arbitrary_fetch(self):
        from bs4 import BeautifulSoup
        invalid=BeautifulSoup('<script id="__NUXT_DATA__" type="application/json">[{"_id":0,"slug":0,"name":0,"jpName":0}]</script>','html.parser')
        with self.assertRaises(ValueError):runner.nuxt_records(invalid,['_id','slug','name','jpName'])
        with patch.object(runner,'public_html') as fetch,self.assertRaises(ValueError):runner.javtrailers_performer({**self.CREDIT,'slug':'../internal'})
        fetch.assert_not_called()

    def test_small_acyclic_graph_cannot_expand_without_a_total_work_budget(self):
        from bs4 import BeautifulSoup
        graph=[{'payload':1},[2]*256,[3]*256,'leaf']
        soup=BeautifulSoup('<script id="__NUXT_DATA__" type="application/json">'+json.dumps(graph)+'</script>','html.parser')
        with self.assertRaisesRegex(ValueError,'traversal budget'):runner.nuxt_records(soup,['payload'])

    def test_same_native_name_on_different_profiles_never_renames_other_provider_identities(self):
        identity=self.identity();native=self.CREDIT['jpName']
        identity['projectData']['entities'][0].update(name=native,originalName=native)
        candidate=runner.javtrailers_metadata('ABC-001',identity,self.soup(self.MOVIE),fetch_profiles=False)
        candidate['projectData']['performerLookups']=[
            {'provider':'javtrailers','sourceId':'a'*24,'name':'First Actor','originalName':native,'status':'verified'},
            {'provider':'javtrailers','sourceId':'f'*24,'name':'Second Actor','originalName':native,'status':'verified'}]
        result=runner.english_metadata('ABC-001',[identity,candidate])
        linked=next(value for value in result['projectData']['entities'] if value['provider']=='libredmm' and value['kind']=='performer')
        self.assertEqual(linked['sourceId'],self.CREDIT['link']);self.assertEqual(linked['name'],native)
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])
        self.assertTrue(any('identity review' in note for note in result['projectData']['presentation']['notes']))

    def test_unfetched_same_name_credit_is_still_identity_ambiguous(self):
        native=self.CREDIT['jpName'];identity=self.identity()
        identity['projectData']['entities'][0].update(name=native,originalName=native)
        candidate=runner.javtrailers_metadata('ABC-001',identity,self.soup(self.MOVIE),fetch_profiles=False)
        first=candidate['projectData']['entities'][0]
        candidate['projectData']['entities'].append({**first,'sourceId':'f'*24,'name':'Other Performer'})
        candidate['projectData']['performerLookups']=[{'provider':'javtrailers','sourceId':'a'*24,'name':'Sample Performer','originalName':native,'status':'verified'}]
        result=runner.english_metadata('ABC-001',[identity,candidate])
        linked=next(value for value in result['projectData']['entities'] if value['provider']=='libredmm' and value['kind']=='performer')
        self.assertEqual(linked['name'],native)
        self.assertEqual(next(value for value in result['projectData']['entities'] if value['sourceId']=='f'*24)['name'],'Other Performer')

    def test_non_string_names_are_never_certified_as_english(self):
        for name in [{'label':'Sample Performer'},['Sample Performer'],True,123]:
            with self.subTest(name=name):
                self.assertFalse(runner.latin_text(name));self.assertEqual(runner.english_alias(name),'')
                with self.assertRaises(ValueError):runner.javtrailers_performer(self.CREDIT,self.soup({**self.CREDIT,'name':name}))

    def test_approved_multi_source_summary_reports_english_provider_and_extended_fields_safely(self):
        identity=self.identity()
        english=runner.javtrailers_metadata('ABC-001',identity,self.soup(self.MOVIE),fetch_profiles=False)
        merged=runner.english_metadata('ABC-001',[identity,english])
        merged['projectData']['fieldProvenance']['unsafe']={'provider':'PRIVATE_PROVIDER_OR_TOKEN'}
        with redirect_stderr(io.StringIO()) as errors:
            runner.metadata_summary('ABC-001',[merged],{'autoApproved':True})
        output=errors.getvalue()
        self.assertIn('result=approved providers=javtrailers,libredmm',output)
        for field in ['director','durationMinutes','label','releaseDate','series']:
            self.assertIn(field,output)
        self.assertNotIn(self.MOVIE['title'],output);self.assertNotIn('https://',output)
        self.assertNotIn('PRIVATE_PROVIDER_OR_TOKEN',output)

    def test_javtrailers_warning_names_its_provider_without_exposing_request_url(self):
        error=urllib.error.HTTPError('https://secret.example.test/PRIVATE_TOKEN',403,'PRIVATE_TOKEN',{},None)
        with redirect_stderr(io.StringIO()) as errors:runner.provider_warning('javtrailers','ABC-001',error)
        self.assertIn('provider=javtrailers reference=ABC-001 HTTP 403',errors.getvalue())
        self.assertNotIn('PRIVATE_TOKEN',errors.getvalue());self.assertNotIn('https://',errors.getvalue())

    def test_special_release_provider_names_are_preserved_in_warnings_and_summaries(self):
        for provider in ['fc2','10musume','pacopacomama']:
            with self.subTest(provider=provider):
                with redirect_stderr(io.StringIO()) as warning:
                    runner.provider_warning(provider,'ABC-001',TimeoutError())
                self.assertIn('provider='+provider+' reference=ABC-001 TimeoutError',warning.getvalue())
                candidate={'patch':{'title':'Fixture'},'projectData':{
                    'fieldProvenance':{'title':{'provider':provider}},'completeness':{}}}
                with redirect_stderr(io.StringIO()) as summary:
                    runner.metadata_summary('ABC-001',[candidate],{'autoApproved':True})
                self.assertIn('providers='+provider,summary.getvalue())


class FullCastMetadataContract(unittest.TestCase):
    def records(self):
        data=copy.deepcopy(LibreDMMContract.DATA)
        data['movie']['actresses'][0].update(id=int(JavTrailersContract.CREDIT['link']),name=JavTrailersContract.CREDIT['jpName'])
        primary=runner.libredmm_metadata('ABC-001',data)
        english=runner.javtrailers_metadata('ABC-001',primary,JavTrailersContract.soup(JavTrailersContract.MOVIE),fetch_profiles=False)
        native=JavTrailersContract.CREDIT['jpName'];male='\u4f50\u85e4\u592a\u90ce'
        proof={'provider':'javdb','referenceCode':'ABC-001','sourceUrl':'https://javdb.com/v/fullcast','fetchedAt':'2026-12-20T00:00:00Z'}
        cast={'provider':'javdb','referenceCode':'ABC-001','patch':{'performers':[native,male]},'provenance':{'performers':proof},
              'projectData':{'original':{'performers':[native,male]},'entities':[
                  {'kind':'performer','provider':'javdb','sourceId':'female-1','name':native,'originalName':native,'aliases':[]},
                  {'kind':'performer','provider':'javdb','sourceId':'male-1','name':male,'originalName':male,'aliases':[]}]}}
        return primary,english,cast

    def test_english_lead_does_not_hide_additional_male_cast(self):
        records=self.records();result=runner.english_metadata('ABC-001',list(records))
        self.assertEqual(result['patch']['performers'],['Sample Performer','佐藤太郎'])
        self.assertEqual(result['projectData']['castSummary']['count'],2)
        self.assertEqual(result['projectData']['castSummary']['englishNames'],1)
        male=result['projectData']['cast'][1]
        self.assertEqual(male['sources'][0]['sourceId'],'male-1');self.assertFalse(male['englishAvailable'])
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])
        self.assertNotIn('categories',result['patch']);self.assertNotIn('categories',result['provenance'])

    def test_disjoint_verified_cast_sources_are_combined(self):
        records=list(self.records());other=copy.deepcopy(records[-1]);other['provider']='javbus'
        other['patch']['performers']=['Another Actor'];other['projectData']['original']['performers']=['Another Actor']
        other['projectData']['entities']=[{'kind':'performer','provider':'javbus','sourceId':'other-1','name':'Another Actor','originalName':'Another Actor','aliases':[]}]
        other['provenance']['performers']={**other['provenance']['performers'],'provider':'javbus','sourceUrl':'https://javbus.com/ABC-001'}
        result=runner.english_metadata('ABC-001',records+[other])
        self.assertEqual(result['patch']['performers'],['Sample Performer','佐藤太郎','Another Actor'])
        self.assertEqual(result['projectData']['castSummary']['count'],3)

    def test_verified_alias_links_to_one_dmm_identity_without_losing_other_credits(self):
        records=list(self.records())
        lead=records[0]['projectData']['entities'][0]
        lead.setdefault('aliases',[]).append('Alternate Credit')
        duplicate=copy.deepcopy(records[-1]['projectData']['entities'][0])
        duplicate.update(name='Alternate Credit',originalName='Alternate Credit',aliases=[])
        records[-1]['projectData']['entities'][0]=duplicate
        records[-1]['patch']['performers'][0]='Alternate Credit'
        result=runner.english_metadata('ABC-001',records)
        self.assertEqual(len(result['projectData']['cast']),2)
        self.assertIn('Alternate Credit',result['projectData']['cast'][0]['aliases'])

    def test_possible_parenthetical_and_reversed_name_duplicates_are_flagged_not_merged(self):
        def candidate(provider,source_id,name):
            proof={'provider':provider,'referenceCode':'ABC-001','sourceUrl':'https://'+('r18.dev' if provider=='r18dev' else 'javdb.com')+'/fixture','fetchedAt':'2026-12-20T00:00:00Z'}
            person={'kind':'performer','provider':provider,'sourceId':source_id,'name':name,'originalName':name,'aliases':[]}
            return {'provider':provider,'referenceCode':'ABC-001','patch':{'performers':[name]},'provenance':{'performers':proof},
                    'projectData':{'original':{'performers':[name]},'entities':[person]}}

        for first,second in [('Rei Ganaha (Rei)','REI'),('Shizuku Hasegawa','Hasegawa Shizuku')]:
            with self.subTest(first=first,second=second):
                result=runner.english_metadata('ABC-001',[candidate('r18dev','one',first),candidate('javdb','two',second)])
                self.assertEqual(result['projectData']['castSummary']['count'],2)
                self.assertCountEqual(result['patch']['performers'],[first,second])
                self.assertTrue(result['projectData']['castSummary']['needsIdentityReview'])
                self.assertTrue(any('possible alias or name-order collision' in note for note in result['projectData']['presentation']['notes']))

    def test_long_source_title_is_not_invented_as_a_description_or_an_excerpt(self):
        records=list(self.records())
        full='A source-published documentary about a community and its people. '*3
        records[1]['patch']['title']=full
        result=runner.english_metadata('ABC-001',records)
        self.assertNotIn('semanticDescription',result['patch'])
        self.assertNotIn('titleDisplay',result['projectData'])
        self.assertEqual(result['patch']['title'],full.strip())
        records[1]['patch']['title']=full+JavTrailersContract.CREDIT['jpName']
        result=runner.english_metadata('ABC-001',records)
        self.assertNotIn('semanticDescription',result['patch'])
        records[1]['patch']['title']=full*3
        result=runner.english_metadata('ABC-001',records)
        self.assertNotIn('title',result['patch'])
        self.assertTrue(any(item['value'].startswith('A source-published documentary') for item in result['projectData']['textSources']))

    def test_title_cleanup_removes_full_names_and_preserves_original_evidence(self):
        records=list(self.records());records[1]['patch']['title']='A documentary - Sample Performer / \u4f50\u85e4\u592a\u90ce'
        result=runner.english_metadata('ABC-001',records)
        self.assertEqual(result['patch']['title'],'A documentary')
        self.assertEqual(result['projectData']['titleCleanup']['originalTitle'],records[1]['patch']['title'])
        self.assertEqual(len(result['projectData']['titleCleanup']['removedNames']),2)
        cast=result['projectData']['cast']
        self.assertEqual(runner.clean_cast_title('A Sample documentary',cast)[0],'A Sample documentary')
        self.assertEqual(result['patch']['referenceCode'],'ABC-001')

    def test_title_of_only_cast_names_is_not_replaced_with_reference_code(self):
        records=list(self.records());records[1]['patch']['title']='Sample Performer'
        result=runner.english_metadata('ABC-001',records)
        self.assertNotIn('title',result['patch']);self.assertIn('title',result['projectData']['completeness']['missingFields'])

    def test_english_description_caption_and_director_use_source_fields_only(self):
        records=list(self.records());movie={**JavTrailersContract.MOVIE,'description':'<p>A source documentary description.</p><style>PRIVATE_SCRIPT</style>','caption':'Source caption.'}
        records[1]=runner.javtrailers_metadata('ABC-001',records[0],JavTrailersContract.soup(movie),fetch_profiles=False)
        result=runner.english_metadata('ABC-001',records)
        self.assertEqual(result['patch']['semanticDescription'],'A source documentary description.')
        self.assertEqual(result['patch']['caption'],'Source caption.')
        self.assertEqual(result['provenance']['semanticDescription']['provider'],'javtrailers')
        self.assertNotIn('PRIVATE_SCRIPT',str(result['patch']))
        empty=runner.english_metadata('ABC-001',list(self.records()))
        self.assertNotIn('caption',empty['patch']);self.assertNotIn('semanticDescription',empty['patch'])

    def test_full_128_member_cast_is_not_truncated_to_24(self):
        proof={'provider':'r18dev','referenceCode':'ABC-001','sourceUrl':'https://r18.dev/videos/vod/movies/detail/-/combined=abc00001/json','fetchedAt':'2026-12-20T00:00:00Z'}
        names=['Actor Name '+str(index) for index in range(128)]
        record={'provider':'r18dev','referenceCode':'ABC-001','patch':{'referenceCode':'ABC-001','performers':names},'provenance':{'referenceCode':proof,'performers':proof},
                'projectData':{'original':{'performers':names},'entities':[{'kind':'performer','provider':'r18dev','sourceId':str(index+1),'name':name,'originalName':name,'aliases':[]} for index,name in enumerate(names)]}}
        result=runner.english_metadata('ABC-001',[record]);self.assertEqual(result['patch']['performers'],names);self.assertEqual([person['name'] for person in result['projectData']['cast']],names)
        self.assertEqual(result['projectData']['castSummary']['count'],128)

    def test_provider_cast_above_panel_limit_keeps_additional_male_credit_for_review(self):
        data=copy.deepcopy(EnglishMetadataContract.DATA)
        data['actresses']=[{'id':index+1,'name_romaji':'Person '+str(index+1)} for index in range(128)]
        data['actors']=[{'id':1000,'name_romaji':'Male Credit'}]
        raw=runner.r18dev_metadata('ABC-001',{'content_id':data['content_id']},data)
        result=runner.english_metadata('ABC-001',[raw])
        self.assertEqual(result['projectData']['castSummary']['count'],129)
        self.assertIn('Male Credit',[person['name'] for person in result['projectData']['cast']])
        self.assertNotIn('performers',result['patch'])
        self.assertTrue(any('performer limit' in note for note in result['projectData']['presentation']['notes']))

    def test_unknown_zero_dmm_ids_do_not_merge_people_and_positive_ids_are_normalized(self):
        def person(provider,identity,name,external=None):
            return {'kind':'performer','provider':provider,'sourceId':identity,'name':name,'originalName':name,'aliases':[],**({'externalIds':{'dmm':external}} if external else {})}
        zero=[person('r18dev','0','Actor Alpha'),person('javtrailers','a'*24,'Actor Beta','0')]
        cast,ambiguous=runner.complete_cast([],dict(enumerate(zero)),set())
        self.assertEqual(len(cast),2);self.assertFalse(ambiguous)
        linked=[person('r18dev','00123','Actor Alpha'),person('javtrailers','a'*24,'Actor Alpha','123')]
        cast,ambiguous=runner.complete_cast([],dict(enumerate(linked)),set())
        self.assertEqual(len(cast),1);self.assertFalse(ambiguous)

    def test_mononyms_are_only_removed_as_unambiguous_cast_credits(self):
        cast=[{'name':'AIKA','originalNames':[],'aliases':[]}]
        for title in ['Sample film - AIKA','AIKA | Sample film','Sample film (AIKA)']:
            self.assertEqual(runner.clean_cast_title(title,cast)[0],'Sample film')
        self.assertEqual(runner.clean_cast_title('AIKA visits a sample town',cast)[0],'AIKA visits a sample town')

    def test_description_selection_skips_empty_native_and_accepts_english_machine_text(self):
        for preferred in ['<p></p>','\u4f8b\u540d','Machine text.']:
            with self.subTest(preferred=preferred):
                patch={};project={}
                runner.descriptive_fields(patch,project,{'description_en':preferred,'description_en_is_machine_translation':True,'description':'Verified source summary.'})
                self.assertEqual(patch['semanticDescription'],'Machine text.' if preferred=='Machine text.' else 'Verified source summary.')


class TransferOutcomes(unittest.TestCase):
    def test_checkpoint_recovery_is_bounded_and_respects_stop_and_claim_fences(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            job={'id':'fixture','generation':5,'claimToken':'fixture','stage':'uploading'}
            cancel=runner.threading.Event()
            with patch.object(cancel,'wait',return_value=False) as delay:
                with patch.object(worker,'api',side_effect=[runner.RemoteError(502),TimeoutError(),{'ok':True}]) as send:
                    worker.checkpoint(job,'uploading',cancel=cancel,uploadedBytes=889192448)
                    self.assertEqual(send.call_count,3)
                    self.assertTrue(all(call==send.call_args_list[0] for call in send.call_args_list))
                    self.assertEqual([call.args[0] for call in delay.call_args_list],[1,2])
                for status,count in [(401,1),(409,1),(503,3)]:
                    with patch.object(worker,'api',side_effect=runner.RemoteError(status)) as send:
                        with self.assertRaises(runner.RemoteError):worker.checkpoint(job,'uploading',cancel=cancel,uploadedBytes=1)
                        self.assertEqual(send.call_count,count)
                with patch.object(worker,'api',side_effect=runner.RemoteError(502)) as send:
                    with self.assertRaises(runner.RemoteError):worker.checkpoint(job,'uploaded',cancel=cancel,objectKey='file')
                    send.assert_called_once()
                    self.assertEqual(job['stage'],'uploading')
                delay.return_value=True
                with patch.object(worker,'api',side_effect=runner.RemoteError(502)) as send:
                    with self.assertRaises(runner.StopWork):worker.checkpoint(job,'uploading',cancel=cancel,uploadedBytes=2)
                    send.assert_called_once()

    def test_registered_processing_and_metadata_resumes_never_replay_earlier_checkpoints(self):
        for stage in ['registered','processing','completed']:
            with self.subTest(stage=stage),TemporaryDirectory() as root:
                worker=runner.Worker('https://flow.example.test','fixture',root)
                job={'id':'job','asset_id':'00000000-0000-4000-8000-000000000000','upload_id':'upload','generation':2,'claimToken':'token','stage':stage,'reference_code':'ABC-001','metadata_version':1,'metadata_synced_version':0}
                receipt={'status':'registered','objectKey':'sample-key','mediaId':'media','metadataRevision':1,'assetId':job['asset_id'],'uploadId':'upload','workId':'job','processorStatus':'ready'}
                checkpoints=[]
                def request(address,data):
                    if address.endswith('/checkpoint'):
                        self.assertGreaterEqual(runner.STAGES.index(data['stage']),runner.STAGES.index(stage))
                        checkpoints.append(data['stage'])
                    return {'ok':True}
                with patch.object(worker,'panel',return_value=receipt),patch.object(worker,'api',side_effect=request),patch.object(worker,'heartbeat'),patch.object(worker,'download') as download,redirect_stdout(io.StringIO()):
                    self.assertEqual(worker.process(job),'completed')
                download.assert_not_called();self.assertIn('completed',checkpoints)
    def test_panel_approval_is_blocked_and_no_download_starts(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            job={'id':'job','asset_id':'00000000-0000-4000-8000-000000000000','upload_id':'upload','generation':1,'claimToken':'token','stage':'queued'}
            with patch.object(worker,'panel',side_effect=runner.RemoteError(428,'panel_approval_required','PRIVATE_URL_AND_TITLE')),patch.object(worker,'release') as released,patch.object(worker,'download') as download,redirect_stderr(io.StringIO()) as errors:
                outcome=worker.process(job)
            self.assertEqual(outcome,'blocked');download.assert_not_called()
            released.assert_called_once_with(job,'blocked','panel_approval_required')
            self.assertIn('stage=queued',errors.getvalue());self.assertIn('code=panel_approval_required',errors.getvalue())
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

    def test_dashboard_authorization_blocks_followup_without_another_download(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            job={'id':'job','asset_id':'00000000-0000-4000-8000-000000000000','upload_id':'upload','generation':7,'claimToken':'token','stage':'processing','media_id':'existing-media'}
            with patch.object(worker,'panel',side_effect=runner.RemoteError(409,'dashboard_authorization_required','PRIVATE_TOKEN')),patch.object(worker,'release') as released,patch.object(worker,'download') as download,redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(worker.process(job),'blocked')
            released.assert_called_once_with(job,'blocked','dashboard_authorization_required');download.assert_not_called()
            self.assertIn('Reconnect Nileframe Dashboard',errors.getvalue());self.assertNotIn('Approve Flow',errors.getvalue());self.assertNotIn('PRIVATE_TOKEN',errors.getvalue())

    @patch.object(runner.shutil,'disk_usage')
    def test_upload_progress_counts_only_confirmed_parts_and_is_throttled(self,disk_usage):
        disk_usage.return_value.free=2*1024**3
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root);worker.deadline=1000
            path=Path(root)/'sample.mp4';path.write_bytes(b'0123456789')
            job={'id':'job','asset_id':'00000000-0000-4000-8000-000000000000','upload_id':'upload','generation':1,'claimToken':'token','stage':'queued','title':'Synthetic sample'}
            receipt={'status':'registered','objectKey':'sample-key','mediaId':'media','metadataRevision':1,'assetId':job['asset_id'],'uploadId':'upload','workId':'job','processorStatus':'ready'}
            clock=[0];parts=[];checkpoints=[];first=[True]
            def panel(_job,address,data=None,method=None):
                if address=='uploads/upload' and first[0]:first[0]=False;raise runner.RemoteError(404)
                if address=='uploads':return {'status':'pending','assets':[{'parts':5,'partSize':2}]}
                if address.endswith('/parts'):return {'size':2}
                return receipt
            def put(grant,source,offset,length,cancel):
                parts.append(offset);clock[0]=[0,.2,2.2,2.4,2.6][len(parts)-1];return 'confirmed-etag'
            lost=[]
            def api(address,data):
                if address.endswith('/checkpoint'):
                    if data.get('uploadedBytes')==6 and not lost:
                        lost.append(data.copy())
                        raise runner.RemoteError(502)
                    checkpoints.append(data)
                return {'ok':True}
            with patch.object(worker,'panel',side_effect=panel),patch.object(worker,'download',return_value=path),patch.object(worker,'put_part',side_effect=put),patch.object(worker,'api',side_effect=api),patch.object(worker,'heartbeat'),patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),redirect_stdout(io.StringIO()):
                self.assertEqual(worker.process(job),'completed')
            upload=[entry for entry in checkpoints if entry['stage']=='uploading']
            self.assertEqual(lost,[upload[2]])
            self.assertEqual(parts,[0,2,4,6,8])
            self.assertEqual([entry['uploadedBytes'] for entry in upload],[0,2,6,10])
            self.assertTrue(all('bytes' not in entry for entry in upload))
            self.assertEqual(next(entry for entry in checkpoints if entry['stage']=='downloaded')['bytes'],10)

    def test_registered_sync_error_reports_its_safe_operation_without_private_details(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            job={'id':'job','asset_id':'00000000-0000-4000-8000-000000000000','upload_id':'upload','generation':1,'claimToken':'token','stage':'queued','reference_code':'ABC-001','metadata_version':1,'metadata_synced_version':0}
            receipt={'status':'registered','objectKey':'sample-key','mediaId':'media','metadataRevision':1,'assetId':job['asset_id'],'uploadId':'upload','workId':'job','processorStatus':'ready'}
            def request(address,*args,**kwargs):
                if address.endswith('/sync-metadata'):raise runner.RemoteError(503,'request_failed','PRIVATE_SIGNED_URL_AND_TOKEN')
                return {'ok':True}
            with patch.object(worker,'panel',return_value=receipt),patch.object(runner,'json_request',side_effect=request),patch.object(worker,'heartbeat'),redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(worker.process(job),'retry')
            self.assertIn('stage=registered operation=sync_metadata code=request_failed HTTP 503',errors.getvalue())
            self.assertNotIn('PRIVATE_SIGNED_URL_AND_TOKEN',errors.getvalue());self.assertNotIn('https://',errors.getvalue())


class UavContract(unittest.TestCase):
    def test_latest_feeds_report_dates_and_codes(self):
        from uav_downloader.apps.watch_categories import SITES
        from tempfile import TemporaryDirectory
        for provider,config in SITES.items():
            if provider not in {'JableTV','MissAV','SupJav'}:continue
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


    def test_source_adapter_failures_have_safe_distinct_codes_without_private_messages(self):
        from uav_downloader.web import queue
        import threading
        cases=[('settings',ValueError('PRIVATE_URL_AND_TOKEN'),'source_settings_invalid',400),
               ('download',ValueError('Video resolution failed'),'source_resolution_failed',502),
               ('download',ValueError('Adapter destination escaped configured download root'),'unsafe_download_destination',409)]
        for phase,error,code,status in cases:
            with self.subTest(code=code),TemporaryDirectory() as root:
                worker=runner.Worker('https://flow.example.test','fixture',root);worker.api=lambda *args:None
                job={'id':'test','stage':'queued','source_url':'https://jable.tv/videos/abc-001/','quality':'highest','generation':1,'claimToken':'test'}
                target='validate_job' if phase=='settings' else 'run_download'
                with patch.object(queue,target,side_effect=error),self.assertRaises(runner.RemoteError) as caught:
                    worker.download(job,Path(root),threading.Event())
                self.assertEqual(caught.exception.code,code);self.assertEqual(caught.exception.status,status)
                self.assertNotIn('PRIVATE_URL_AND_TOKEN',str(caught.exception))

    def test_segment_progress_is_throttled_and_never_reported_as_bytes(self):
        from uav_downloader.web import queue
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            job={'id':'fixture','generation':1,'claimToken':'test','stage':'queued','source_url':'https://jable.tv/videos/abc-001/','quality':'highest'}
            def adapter(settings,folder,cancel,progress):
                for done in [0,1,2,3,20]:progress(done,20,0,'segments')
                (folder/'file.mp4').write_bytes(b'fixture')
                return True
            with patch.object(queue,'run_download',side_effect=adapter),patch.object(worker,'api') as send:
                worker.download(job,Path(root),runner.threading.Event())
            reports=[call.args[1] for call in send.call_args_list if 'segmentsDone' in call.args[1]]
            self.assertEqual([row['segmentsDone'] for row in reports],[0,20])
            self.assertTrue(all(row['segmentsTotal']==20 and 'bytes' not in row for row in reports))

    def test_unknown_source_value_errors_are_never_misclassified(self):
        from uav_downloader.web import queue
        import threading
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root);worker.api=lambda *args:None
            job={'id':'test','stage':'queued','source_url':'https://jable.tv/videos/abc-001/','quality':'highest','generation':1,'claimToken':'test'}
            with patch.object(queue,'run_download',side_effect=ValueError('Unexpected private value')),self.assertRaises(ValueError):
                worker.download(job,Path(root),threading.Event())


class MetadataSelectionContract(unittest.TestCase):
    def task(self,**changes):
        return {'id':'selection','claimToken':'claim','referenceCode':'ABC-001','metadataVersion':0,
                'metadataSystem':'jav','selectedProviders':['javbus'],**changes}

    def run_task(self,task,**mocks):
        from contextlib import ExitStack
        worker=object.__new__(runner.Worker);worker.api=unittest.mock.Mock(return_value={})
        with ExitStack() as stack:
            for name,value in mocks.items():stack.enter_context(patch.object(runner,name,**value))
            worker._lookup_metadata(task)
        return worker.api

    def test_invalid_selections_report_safe_results_without_requests(self):
        invalid=[{'metadataSystem':'other'},{'metadataSystem':[]},{'metadataSystem':None},
                 {'selectedProviders':None},{'selectedProviders':'javbus'}, {'selectedProviders':[{}]},
                 {'selectedProviders':['unknown']},{'selectedProviders':[]},
                 {'metadataSystem':'source','selectedProviders':['javbus']},
                 {'metadataSystem':'by-source','selectedProviders':[]}, {'lookupProviders':['javbus']}]
        for change in invalid:
            with self.subTest(change=change),patch.object(runner,'public_html',side_effect=AssertionError('No external request')):
                api=self.run_task(self.task(**change))
                self.assertEqual(api.call_count,1)
                self.assertEqual(api.call_args.args[0],'/metadata/selection/result')
                self.assertEqual(api.call_args.args[1]['candidates'],[])
                self.assertEqual(api.call_args.args[1]['errors'][0]['provider'],'metadata-selection')
        missing=self.task();missing.pop('metadataSystem')
        self.assertIn('system',self.run_task(missing).call_args.args[1]['errors'][0]['error'])

    def test_only_selected_main_catalog_runs(self):
        task=self.task(sourceUrl='https://rexporn.pro/watch/123')
        with patch.object(runner,'javbus_metadata',side_effect=ValueError('fixture unavailable')) as selected, \
             patch.object(runner,'public_html',side_effect=AssertionError('No source or unselected catalog request')), \
             patch.object(runner,'custom_source_metadata',side_effect=AssertionError('No source route')), \
             patch.object(runner,'libredmm_metadata',side_effect=AssertionError('Unselected catalog')):
            api=self.run_task(task)
        selected.assert_called_once_with('ABC-001')
        self.assertEqual([error['provider'] for error in api.call_args.args[1]['errors']],['javbus'])
        self.assertEqual(task['referenceCode'],'ABC-001')

    def test_jav_requires_explicit_release_and_never_infers_custom_source_id(self):
        for release in ['',None,'RexPorn 123','https://missav.ai/abc-001','Title ABC-001']:
            with self.subTest(release=release),patch.object(runner,'public_html',side_effect=AssertionError('No source request')), \
                 patch.object(runner,'custom_source_metadata',side_effect=AssertionError('No source route')), \
                 patch.object(runner,'javbus_metadata') as catalog:
                api=self.run_task(self.task(referenceCode=release,sourceUrl='https://rexporn.pro/watch/123'))
                catalog.assert_not_called()
                self.assertIn('explicit Release',api.call_args.args[1]['errors'][0]['error'])

    def test_source_and_by_source_use_exact_custom_page(self):
        address='https://rexporn.pro/watch/123'
        for system,providers in [('source',[]),('by-source',['javbus'])]:
            value={'provider':'source-rexporn','patch':{'title':'Actual page title'},'provenance':{'title':{}},'projectData':{}}
            with self.subTest(system=system),patch.object(runner,'custom_source_metadata',return_value=value) as source, \
                 patch.object(runner,'public_html',side_effect=AssertionError('No catalog request')), \
                 patch.object(runner,'javbus_metadata') as catalog:
                api=self.run_task(self.task(metadataSystem=system,selectedProviders=providers,referenceCode='',sourceUrl=address))
                source.assert_called_once_with('RexPorn',address,deadline=None)
                catalog.assert_not_called()
                self.assertEqual(api.call_args.args[1]['candidates'][0]['referenceCode'],'')

    def test_source_unavailable_and_incompatible_repairs_never_fallback(self):
        for task in [self.task(metadataSystem='source',selectedProviders=[],sourceUrl='https://jable.tv/videos/abc-001/'),
                     self.task(metadataSystem='source',selectedProviders=[],sourceUrl='https://rexporn.pro/watch/123',lookupProviders=['saved-text']),
                     self.task(metadataSystem='by-source',sourceUrl='https://rexporn.pro/watch/123',lookupProviders=['jav321'])]:
            with self.subTest(task=task),patch.object(runner,'public_html',side_effect=AssertionError('No request')),patch.object(runner,'javbus_metadata') as catalog:
                api=self.run_task(task)
                catalog.assert_not_called()
                self.assertEqual(api.call_args.args[1]['errors'][0]['provider'],'metadata-selection')

    def test_by_source_jav_retains_source_release_guard_and_selection(self):
        worker=object.__new__(runner.Worker)
        worker.api=unittest.mock.Mock(side_effect=[{'referenceCode':'IPTD-318'},{}])
        task=self.task(metadataSystem='by-source',sourceUrl='https://missav.ai/dm80/iptd-318',referenceCode='DM-80')
        with patch.object(runner,'public_html',return_value='<meta itemprop="productID" content="IPTD-318">'), \
             patch.object(runner,'javbus_metadata',side_effect=ValueError('fixture unavailable')) as selected, \
             patch.object(runner,'libredmm_metadata',side_effect=AssertionError('Unselected catalog')):
            worker._lookup_metadata(task)
        selected.assert_called_once_with('IPTD-318')
        self.assertEqual(worker.api.call_args_list[0].args[0],'/metadata/selection/reference')
        self.assertEqual(task['referenceCode'],'DM-80')

    def test_dedicated_catalogs_require_exact_selected_provider(self):
        for release,provider,function in [('FC2-PPV-123456','fc2','fc2_metadata'),('MUSUME-122526-01','10musume','studio_release_metadata'),('PACOPACOMAMA-122526-100','pacopacomama','studio_release_metadata')]:
            for allowed in [False,True]:
                with self.subTest(release=release,allowed=allowed),patch.object(runner,function,side_effect=ValueError('fixture unavailable')) as catalog, \
                     patch.object(runner,'javbus_metadata',side_effect=AssertionError('Wrong release catalog')):
                    api=self.run_task(self.task(referenceCode=release,selectedProviders=[provider] if allowed else ['javbus']))
                    self.assertEqual(catalog.call_count,1 if allowed else 0)
                    if allowed:catalog.assert_called_once_with(release)
                    else:self.assertEqual(api.call_args.args[1]['errors'][0]['provider'],'metadata-selection')

    def test_scoped_repair_intersects_selection(self):
        for allowed in [False,True]:
            with self.subTest(allowed=allowed),patch.object(runner,'jav321_metadata',side_effect=ValueError('fixture unavailable')) as catalog, \
                 patch.object(runner,'javbus_metadata',side_effect=AssertionError('Outside repair scope')):
                api=self.run_task(self.task(lookupProviders=['jav321'],selectedProviders=['jav321'] if allowed else ['javbus']))
                self.assertEqual(catalog.call_count,1 if allowed else 0)
                if not allowed:self.assertEqual(api.call_args.args[1]['errors'][0]['provider'],'metadata-selection')

    def test_saved_text_is_filtered_to_selected_provider(self):
        hints=[{'provider':'javbus'},{'provider':'jav321'}]
        with patch.object(runner,'metadata_text_candidates',return_value=[]) as saved, \
             patch.object(runner,'javbus_metadata',side_effect=AssertionError('Saved text must not fetch catalog')):
            self.run_task(self.task(lookupProviders=['saved-text'],textHints=hints))
        saved.assert_called_once_with('ABC-001',[{'provider':'javbus'}])

    def test_release_cohort_repair_does_not_widen_selection(self):
        with patch.object(runner,'_release_target',return_value={'contentId':'fixture'}), \
             patch.object(runner,'javbus_metadata',side_effect=ValueError('fixture unavailable')) as selected, \
             patch.object(runner,'r18dev_metadata',side_effect=AssertionError('Unselected anchor')), \
             patch.object(runner,'libredmm_metadata',side_effect=AssertionError('Unselected anchor')):
            api=self.run_task(self.task(lookupProviders=['release-cohort']))
        selected.assert_called_once_with('ABC-001')
        self.assertIn('release-cohort',[error['provider'] for error in api.call_args.args[1]['errors']])

    def test_invalid_release_repair_target_reports_result(self):
        api=self.run_task(self.task(lookupProviders=['release-cohort']))
        self.assertIn('verified target',api.call_args.args[1]['errors'][0]['error'])

    def test_explicit_profile_enrichment_does_not_expand_provider_selection(self):
        candidate={'provider':'javbus','projectData':{'entities':[{'kind':'performer','name':'\u5c71\u7530\u592a\u90ce','provider':'javbus','sourceId':'fixture'}]}}
        with patch.object(runner,'enrich_javguru_profiles') as guru,patch.object(runner,'releaseindex_performer') as index,patch.object(runner,'wikidata_performer') as wiki:
            runner.enrich_cast_profiles([candidate],selected_providers={'javbus'})
            guru.assert_not_called();index.assert_not_called();wiki.assert_not_called()
            runner.enrich_cast_profiles([candidate],selected_providers={'javguru'})
            guru.assert_called_once_with([candidate]);index.assert_not_called();wiki.assert_not_called()
        self.assertEqual(candidate['projectData']['entities'][0]['name'],'\u5c71\u7530\u592a\u90ce')

    def test_selected_success_preserves_real_cast_and_identity_validation(self):
        candidate=runner.javbus_metadata('ABC-001',HTML)
        with patch.object(runner,'javbus_metadata',return_value=candidate), \
             patch.object(runner,'public_html',side_effect=AssertionError('No extra provider requests')), \
             patch.object(runner,'releaseindex_performer',side_effect=AssertionError('Unselected identity service')), \
             patch.object(runner,'wikidata_performer',side_effect=AssertionError('Unselected identity service')):
            api=self.run_task(self.task())
        result=api.call_args.args[1]
        self.assertEqual(result['errors'],[])
        self.assertEqual(result['candidates'][0]['patch']['performers'],['Sample performer'])
        self.assertEqual(result['candidates'][0]['patch']['referenceCode'],'ABC-001')
        self.assertEqual(result['candidates'][0]['projectData']['releaseCohort']['status'],'unanchored')
        candidate['referenceCode']='ABC-002'
        with patch.object(runner,'javbus_metadata',return_value=candidate):
            result=self.run_task(self.task()).call_args.args[1]
        self.assertEqual(result['candidates'],[])
        self.assertEqual(result['errors'][0]['provider'],'multi-source')

    def test_legacy_unscoped_lookup_still_uses_all_general_catalogs(self):
        from contextlib import ExitStack
        task=self.task();task.pop('metadataSystem');task.pop('selectedProviders')
        names=['libredmm_metadata','r18dev_metadata','jav321_metadata','english_catalog_metadata',
               'avchecker_metadata','javtrailers_metadata','javlibrary_metadata','javdb_with_hints',
               'javbus_metadata','javguru_metadata']
        with ExitStack() as stack:
            calls={name:stack.enter_context(patch.object(runner,name,side_effect=ValueError('fixture unavailable'))) for name in names}
            self.run_task(task)
        for name,lookup in calls.items():
            with self.subTest(provider=name):self.assertEqual(lookup.call_count,2 if name=='english_catalog_metadata' else 1)

    def test_legacy_scoped_repair_keeps_existing_catalog_selection(self):
        task=self.task(lookupProviders=['jav321']);task.pop('metadataSystem');task.pop('selectedProviders')
        with patch.object(runner,'jav321_metadata',side_effect=ValueError('fixture unavailable')) as catalog, \
             patch.object(runner,'javbus_metadata',side_effect=AssertionError('Outside repair scope')):
            self.run_task(task)
        catalog.assert_called_once_with('ABC-001')


class BrowseContract(unittest.TestCase):
    def test_metadata_resolves_source_before_lookup_and_preserves_original_task(self):
        class LookupReached(BaseException): pass
        worker=object.__new__(runner.Worker)
        worker.api=unittest.mock.Mock(return_value={'referenceCode':'IPTD-318'})
        task={'id':'fixture','claimToken':'fixture','sourceUrl':'https://missav.ai/dm80/iptd-318','referenceCode':'DM-80','metadataVersion':0}
        with patch.object(runner,'public_html',return_value='<meta itemprop="productID" content="IPTD-318">'), patch.object(runner,'libredmm_metadata',side_effect=LookupReached) as lookup:
            with self.assertRaises(LookupReached):worker._lookup_metadata(task)
            lookup.assert_called_once_with('IPTD-318')
        self.assertEqual(task['referenceCode'],'DM-80')
        self.assertEqual(worker.api.call_args.args[0],'/metadata/fixture/reference')
        self.assertEqual(worker.api.call_args.args[1]['expectedVersion'],0)

    def test_source_conflict_finishes_for_review_without_looking_up_wrong_code(self):
        worker=object.__new__(runner.Worker)
        worker.api=unittest.mock.Mock(side_effect=[runner.RemoteError(409),{}])
        task={'id':'fixture','claimToken':'fixture','sourceUrl':'https://missav.ai/dm80/iptd-318','referenceCode':'DM-80','metadataVersion':1}
        with patch.object(runner,'public_html',return_value=''),patch.object(runner,'libredmm_metadata') as lookup:
            worker._lookup_metadata(task)
            lookup.assert_not_called()
        self.assertEqual(worker.api.call_count,2)
        self.assertEqual(worker.api.call_args.args[0],'/metadata/fixture/result')
        self.assertEqual(worker.api.call_args.args[1]['candidates'],[])

    def test_source_identifier_does_not_depend_on_title_or_url(self):
        for slug,expected in [('c-3005','C-3005'),('musume-122526_01','MUSUME-122526-01'),('pacopacomama-122526_100','PACOPACOMAMA-122526-100'),('roe-536-uncensored-leak','ROE-536')]:
            self.assertEqual(runner.reference_from_source_record('https://missav.ai/'+slug,'')['referenceCode'],expected)
            self.assertEqual(runner.infer_reference_code(slug+' Example'),expected)
        for malformed in ['musume-122526','musume-122526_012','pacopacomama-122526_10','C-3005 ABC-001']:
            self.assertEqual(runner.infer_reference_code(malformed),'')
        source='https://jable.tv/videos/dm-13/'
        for markup in ['<h1>Unrelated title</h1><dl><dt>\u54c1\u756a</dt><dd>IPTD-318</dd></dl>', '<meta itemprop="productID" content="IPTD-318">', '<script type="application/ld+json">{"@type":"VideoObject","identifier":"IPTD-318"}</script>']:
            result=runner.reference_from_source_record(source, markup)
            self.assertEqual(result['status'], 'verified')
            self.assertEqual(result['referenceCode'], 'IPTD-318')
        self.assertEqual(runner.reference_from_source_record(source, '<h1>FSET-335</h1>')['status'], 'unavailable')
        self.assertEqual(runner.reference_from_source_record(source, '<meta itemprop="sku" content="IPTD-318"><meta itemprop="sku" content="FSET-335">')['status'], 'conflict')

    def test_distribution_tags_are_not_genres(self):
        for tag in ['LTX Crack', 'LTX\u7834\u89e3']:
            self.assertEqual(runner.non_content_tag_reason(tag), 'technical_format')
        self.assertIsNone(runner.non_content_tag_reason('Crack of Dawn'))

    def test_title_code_wins_over_internal_url_and_compilations_stay_unresolved(self):
        self.assertEqual(runner.infer_reference_code('https://example.test/dm-13', 'FSET-335 Example'), 'FSET-335')
        self.assertEqual(runner.infer_reference_code('ABC-001 DEF-002', 'https://example.test/dm-13'), '')
        self.assertEqual(runner.infer_reference_code('EP 10 HD1080 Example'), '')
        self.assertEqual(runner.infer_reference_code('https://cdn-dm-13.example.test/watch?id=ABC-001'), '')

    @staticmethod
    def task(provider='JableTV', **values):
        return {'id': 'browse-fixture', 'provider': provider, 'category': 'latest', 'page': 1,
                'offset': 0, 'query': '', 'claimToken': 'c' * 43, **values}

    def test_each_adapter_lists_its_category_and_correct_page_without_a_download(self):
        from uav_downloader.apps.watch_categories import SITES
        for provider, config in SITES.items():
            if provider not in {'JableTV','MissAV','SupJav'}:continue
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
                elif provider == 'MissAV':
                    self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['page'], ['3'])
                else:
                    self.assertIn('/3', urllib.parse.urlsplit(url).path)

    def test_each_adapter_uses_its_own_search_url_and_does_not_reuse_the_last_site(self):
        from uav_downloader.apps.watch_categories import SITES
        expected = {'JableTV': 'jable.tv', 'MissAV': 'missav.ai', 'SupJav': 'supjav.com'}
        for provider, config in SITES.items():
            if provider not in expected:continue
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
            self.assertEqual(reports[0][1], {'claimToken': 'c' * 43, 'items': [], 'hasNext': False, 'nextOffset': None, 'error': 'The source catalog could not be read (RuntimeError).'})
            worker.api = lambda *_args: (_ for _ in ()).throw(runner.RemoteError(409, 'stale'))
            with patch.object(runner, 'browse_listing', return_value={'items': [], 'hasNext': False, 'nextOffset': None}):
                worker.browse(self.task())

    def test_shared_worker_browses_then_transfers(self):
        with TemporaryDirectory() as root:
            for purpose in ('browse', 'transfer'):
                worker = runner.Worker('https://flow.example.test', 'fixture', root)
                worker.purpose = purpose
                worker.shared_worker = True
                events = []
                def api(path, data):
                    if path == '/browse/claim' and not events:
                        return {'task': self.task()}
                    if path == '/claim' and len(events) < 2:
                        return {'job': {'id': 'transfer'}}
                    return {}
                worker.api = api
                worker.browse = lambda task: events.append('browse')
                worker.process = lambda job: events.append(job['id']) or 'completed'
                self.assertEqual(worker.run()['completed'], 1)
                self.assertEqual(events, ['browse', 'transfer'])

    def test_once_browses_before_other_work_and_never_queues_or_downloads(self):
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            worker.purpose = 'browse'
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

    def test_warm_browser_reuses_one_runner_and_resets_idle_after_a_later_page(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.purpose='browse';worker.browse_idle_seconds=6;worker.deadline=1000
            clock=[0];calls=[]
            def api(path,data):
                self.assertEqual(path,'/browse/claim')
                calls.append(clock[0])
                return {'task':self.task()} if len(calls) in {1,3} else {'task':None}
            def wait(seconds):clock[0]+=seconds
            with patch.object(worker,'api',side_effect=api),patch.object(worker,'browse') as browse,patch.object(worker.stop,'wait',side_effect=wait),patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]):
                outcomes=worker.run()
            self.assertEqual(browse.call_count,2)
            self.assertEqual(clock[0],9)
            self.assertEqual(sum(outcomes.values()),0)

    def test_warm_browser_retries_transient_claim_errors_but_stops_on_disabled_credentials(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.purpose='browse';worker.browse_idle_seconds=6;worker.deadline=1000
            clock=[0]
            def wait(seconds):clock[0]+=seconds
            with patch.object(worker,'api',side_effect=[TimeoutError('PRIVATE_URL'),{'task':None},{'task':None}]),patch.object(worker.stop,'wait',side_effect=wait),patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),redirect_stderr(io.StringIO()) as errors:
                worker.run()
            self.assertEqual(clock[0],6)
            self.assertNotIn('PRIVATE_URL',errors.getvalue())
            worker.deadline=runner.time.monotonic()+1000
            with patch.object(worker,'api',side_effect=runner.RemoteError(403,'disabled')),self.assertRaises(runner.RemoteError):
                worker.run()

    def test_warm_browser_respects_stop_and_worker_deadline(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.purpose='browse';worker.browse_idle_seconds=300
            with patch.object(worker,'api') as api:
                worker.stop.set();worker.run();api.assert_not_called()
                worker.stop.clear();worker.deadline=runner.time.monotonic()+40
                worker.run();api.assert_not_called()

    def test_transfer_role_never_claims_source_pages(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.purpose='transfer';calls=[]
            def api(path,data):
                calls.append(path)
                if path=='/metadata/claim':return {'task':None}
                if path=='/scans/claim':return {'scan':None}
                if path=='/claim':return {'job':None}
                self.fail('Transfer worker claimed browse work')
            worker.api=api;worker.run()
            self.assertEqual(calls,['/metadata/claim','/scans/claim','/claim'])

    def test_invalid_listing_result_is_reported_once_without_stopping_the_warm_runner(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            task=self.task()
            with patch.object(runner,'browse_listing',return_value={'items':[],'hasNext':False,'nextOffset':None}),patch.object(worker,'api',side_effect=[runner.RemoteError(400,'unsafe_private_code','PRIVATE_URL'),{'ok':True}]) as api,redirect_stderr(io.StringIO()) as errors:
                worker.browse(task)
            self.assertEqual(api.call_count,2)
            self.assertEqual(api.call_args.args[1]['error'],'Flow rejected this source listing (HTTP 400).')
            self.assertNotIn('PRIVATE_URL',errors.getvalue())
            with patch.object(runner,'browse_listing',return_value={'items':[],'hasNext':False,'nextOffset':None}),patch.object(worker,'api',side_effect=TimeoutError('PRIVATE_URL')),redirect_stderr(io.StringIO()) as errors:
                worker.browse(task)
            self.assertNotIn('PRIVATE_URL',errors.getvalue())


class FiniteLifecycle(unittest.TestCase):
    def test_cached_browsing_activity_extends_the_authoritative_idle_window(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.purpose='browse';worker.browse_idle_seconds=3600;worker.deadline=21000
            worker.browse_idle_until=103600
            clock=[0];calls=[]
            def claim(path,data):
                self.assertEqual(path,'/browse/claim')
                calls.append(clock[0])
                # A cached page request updates the server session without
                # creating a listing task. Polls themselves do not extend it.
                return {'task':None,'idleUntil':103600 if clock[0]<3597 else 107197}
            with patch.object(worker,'api',side_effect=claim),patch.object(worker.stop,'wait',side_effect=lambda seconds:clock.__setitem__(0,clock[0]+seconds)),patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),patch.object(runner.time,'time',side_effect=lambda:100000+clock[0]):
                result=worker.run()
            self.assertEqual(clock[0],7197)
            self.assertEqual(sum(result.values()),0)
            self.assertGreater(len(calls),1200)

    def test_expired_server_session_stops_without_extending_it_locally(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.purpose='browse';worker.browse_idle_seconds=3600;worker.deadline=21000
            with patch.object(worker,'api',return_value={'task':None,'idleUntil':100000}) as api,patch.object(worker.stop,'wait') as wait,patch.object(runner.time,'monotonic',return_value=0),patch.object(runner.time,'time',return_value=100000):
                worker.run()
            api.assert_called_once_with('/browse/claim',{})
            wait.assert_not_called()

    def test_one_transfer_runner_drains_multiple_files_then_stops_when_empty(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            jobs=[{'id':'file-one'},{'id':'file-two'},None];processed=[];calls=[]
            def claim(path,data):
                calls.append(path)
                if path=='/metadata/claim':return {'task':None}
                if path=='/scans/claim':return {'scan':None}
                if path=='/claim':return {'job':jobs.pop(0)}
                self.fail('Wrong queue '+path)
            def process(job):processed.append(job['id']);return 'completed'
            with patch.object(worker,'api',side_effect=claim),patch.object(worker,'process',side_effect=process),patch.object(worker.stop,'wait') as wait:
                result=worker.run()
            self.assertEqual(processed,['file-one','file-two'])
            self.assertEqual(result['completed'],2)
            self.assertEqual(calls.count('/claim'),3)
            wait.assert_not_called()

    def test_processing_poll_reuses_the_runner_and_once_never_waits(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.deadline=1000;clock=[0];served=[False]
            def claim(path,data):
                if path=='/metadata/claim':return {'task':None}
                if path=='/scans/claim':return {'scan':None}
                self.assertEqual(path,'/claim')
                if clock[0]<60:return {'job':None,'nextWakeAt':100060,'hasAuxiliary':False}
                if not served[0]:served[0]=True;return {'job':{'id':'registered-media'}}
                return {'job':None,'nextWakeAt':None,'hasAuxiliary':False}
            with patch.object(worker,'api',side_effect=claim),patch.object(worker,'process',return_value='completed') as process,patch.object(worker.stop,'wait',side_effect=lambda seconds:clock.__setitem__(0,clock[0]+seconds)) as wait,patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),patch.object(runner.time,'time',side_effect=lambda:100000+clock[0]):
                self.assertEqual(worker.run()['completed'],1)
                self.assertEqual(wait.call_args_list, [unittest.mock.call(30),unittest.mock.call(30)])
                process.assert_called_once_with({'id':'registered-media'})
                clock[0]=0;wait.reset_mock();process.reset_mock()
                worker.run(once=True)
                wait.assert_not_called();process.assert_not_called()

    def test_processing_wait_respects_shutdown_deadline_and_stop(self):
        with TemporaryDirectory() as root:
            for stop in (False,True):
                worker=runner.Worker('https://flow.example.test','fixture',root)
                worker.deadline=50;clock=[0]
                def claim(path,data):
                    if path=='/metadata/claim':return {'task':None}
                    if path=='/scans/claim':return {'scan':None}
                    return {'job':None,'nextWakeAt':100060}
                def wait(seconds):
                    clock[0]+=seconds
                    if stop:worker.stop.set()
                with patch.object(worker,'api',side_effect=claim) as api,patch.object(worker.stop,'wait',side_effect=wait),patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),patch.object(runner.time,'time',side_effect=lambda:100000+clock[0]):
                    worker.run()
                self.assertEqual(clock[0],5)
                self.assertEqual(api.call_count,3)

    def test_auxiliary_work_queued_during_claim_is_processed_before_exit(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            iterations=[0]
            def claim(path,data):
                if path=='/metadata/claim':
                    iterations[0]+=1
                    return {'task':{'id':'metadata-fixture'}} if iterations[0]==2 else {'task':None}
                if path=='/scans/claim':return {'scan':None}
                return {'job':None,'hasAuxiliary':iterations[0]==1}
            with patch.object(worker,'api',side_effect=claim),patch.object(worker,'lookup_metadata') as lookup:
                worker.run()
            lookup.assert_called_once_with({'id':'metadata-fixture'})
            self.assertEqual(iterations[0],3)

    def test_each_transfer_claim_phase_recovers_a_transient_outage(self):
        with TemporaryDirectory() as root:
            for failed_path in ['/metadata/claim','/scans/claim','/claim']:
                with self.subTest(path=failed_path):
                    worker=runner.Worker('https://flow.example.test','fixture',root)
                    worker.deadline=1000;clock=[0];failed=[False];processed=[False]
                    def claim(path,data):
                        if path==failed_path and not failed[0]:
                            failed[0]=True;raise TimeoutError('PRIVATE_SERVER_MESSAGE')
                        if path=='/metadata/claim':return {'task':None}
                        if path=='/scans/claim':return {'scan':None}
                        self.assertEqual(path,'/claim')
                        if not processed[0]:processed[0]=True;return {'job':{'id':'unrelated-transfer'}}
                        return {'job':None}
                    with patch.object(worker,'api',side_effect=claim),patch.object(worker,'process',return_value='completed'),patch.object(worker.stop,'wait',side_effect=lambda seconds:clock.__setitem__(0,clock[0]+seconds)),patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),redirect_stderr(io.StringIO()) as errors:
                        result=worker.run()
                    self.assertEqual(result['completed'],1)
                    self.assertEqual(clock[0],3)
                    self.assertIsNone(worker.claim_retry_deadline)
                    self.assertNotIn('PRIVATE_SERVER_MESSAGE',errors.getvalue())

    def test_transfer_control_outage_retry_is_bounded_and_auth_rejection_is_not_retried(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.deadline=1000;clock=[0]
            with patch.object(worker,'api',side_effect=runner.RemoteError(503)),patch.object(worker.stop,'wait',side_effect=lambda seconds:clock.__setitem__(0,clock[0]+seconds)),patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),redirect_stderr(io.StringIO()),self.assertRaises(runner.RemoteError):
                worker.run()
            self.assertEqual(clock[0],300)
            worker.claim_retry_deadline=None;worker.deadline=runner.time.monotonic()+1000
            with patch.object(worker,'api',side_effect=runner.RemoteError(401)) as api,patch.object(worker.stop,'wait') as wait,self.assertRaises(runner.RemoteError):
                worker.run()
            self.assertEqual(api.call_count,1);wait.assert_not_called()

    def test_recovery_deadline_bounds_the_actual_http_timeout(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.claim_retry_deadline=300
            with patch.object(runner.time,'monotonic',return_value=297),patch.object(runner,'json_request',return_value={'task':None}) as request:
                worker.api('/metadata/claim',{})
            self.assertEqual(request.call_args.kwargs['timeout'],3)
            with patch.object(runner.time,'monotonic',return_value=300),patch.object(runner,'json_request') as request,self.assertRaises(TimeoutError):
                worker.api('/metadata/claim',{})
            request.assert_not_called()


class ProbeDiagnostics(unittest.TestCase):
    secret = 'NEVER_LOG_THIS_CREDENTIAL'

    def test_identity_exchange_retries_only_transient_network_and_server_failures(self):
        with TemporaryDirectory() as root:
            environment = self.environment(root)
            calls = []
            def request(url, token=None, data=None, **kwargs):
                calls.append((url, token, data, kwargs))
                if 'github.example.test' in url:
                    if sum('github.example.test' in item[0] for item in calls) == 1:
                        raise TimeoutError('private timeout')
                    return {'value': self.secret}
                if sum('github.example.test' not in item[0] for item in calls) == 1:
                    raise runner.RemoteError(503, 'private', self.secret)
                return {'token': 'worker-session-token'}

            with patch.dict(os.environ, environment, clear=True), patch.object(runner, 'json_request', side_effect=request), \
                    patch.object(runner.time, 'sleep') as wait, redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(runner.runtime_token('https://flow.example.test', 'fixture-account'), 'worker-session-token')

            self.assertEqual(len(calls), 4)
            self.assertEqual([call.args[0] for call in wait.call_args_list], [1, 1])
            exchange = [item for item in calls if 'github.example.test' not in item[0]]
            self.assertEqual(exchange[0][2], exchange[1][2])
            self.assertEqual(exchange[0][2]['assertion'], self.secret)
            self.assertTrue(all(item[3].get('expected_origin') == 'https://flow.example.test' for item in exchange))
            self.assertNotIn(self.secret, errors.getvalue())
            self.assertNotIn('https://', errors.getvalue())

    def test_identity_exchange_does_not_retry_authorization_failures(self):
        with TemporaryDirectory() as root:
            calls = []
            def request(url, *_args, **_kwargs):
                calls.append(url)
                if 'github.example.test' in url:
                    return {'value': self.secret}
                raise runner.RemoteError(403, 'private', self.secret, flow=True)

            with patch.dict(os.environ, self.environment(root), clear=True), patch.object(runner, 'json_request', side_effect=request), \
                    patch.object(runner.time, 'sleep') as wait, redirect_stderr(io.StringIO()) as errors:
                with self.assertRaises(runner.RemoteError):
                    runner.runtime_token('https://flow.example.test', 'fixture-account')

            self.assertEqual(len(calls), 2)
            wait.assert_not_called()
            self.assertNotIn(self.secret, errors.getvalue())

    def test_identity_exchange_retries_are_bounded(self):
        with TemporaryDirectory() as root:
            calls = []
            def request(url, *_args, **_kwargs):
                calls.append(url)
                if 'github.example.test' in url:
                    return {'value': self.secret}
                raise TimeoutError('private timeout')

            with patch.dict(os.environ, self.environment(root), clear=True), patch.object(runner, 'json_request', side_effect=request), \
                    patch.object(runner.time, 'sleep') as wait:
                with self.assertRaises(TimeoutError):
                    runner.runtime_token('https://flow.example.test', 'fixture-account')

            self.assertEqual(len(calls), 4)
            self.assertEqual([call.args[0] for call in wait.call_args_list], [1, 2])

    def test_startup_read_recovers_from_transient_failures_without_replaying_mutations(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test',self.secret,root,max_seconds=300)
            failures=[runner.RemoteError(503,'private',self.secret),urllib.error.URLError(self.secret),runner.RemoteError(429,'private',self.secret)]
            with patch.object(worker,'api',side_effect=[*failures,{'hasWork':True}]) as api,patch.object(worker.stop,'wait',return_value=False) as wait,redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(worker.initial_state(),{'hasWork':True})
            self.assertEqual(api.call_args_list,[unittest.mock.call('/work-state')]*4)
            self.assertEqual([call.args[0] for call in wait.call_args_list],[2,4,8])
            self.assertIsNone(worker.claim_retry_deadline)
            self.assertNotIn(self.secret,errors.getvalue())

    def test_startup_authorization_failures_never_retry(self):
        with TemporaryDirectory() as root:
            for status in (401,403,409):
                with self.subTest(status=status):
                    worker=runner.Worker('https://flow.example.test',self.secret,root,max_seconds=300)
                    with patch.object(worker,'api',side_effect=runner.RemoteError(status,'private',self.secret)) as api,patch.object(worker.stop,'wait') as wait:
                        with self.assertRaises(runner.RemoteError):worker.initial_state()
                    self.assertEqual(api.call_count,1);wait.assert_not_called()
                    self.assertIsNone(worker.claim_retry_deadline)

    def test_startup_outage_is_bounded_and_preserves_prior_deadline(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test',self.secret,root,max_seconds=300)
            worker.claim_retry_deadline=123
            with patch.object(worker,'api',side_effect=runner.RemoteError(503,'private',self.secret)) as api,patch.object(worker.stop,'wait',return_value=False),redirect_stderr(io.StringIO()):
                with self.assertRaises(runner.RemoteError):worker.initial_state()
            self.assertEqual(api.call_count,5)
            self.assertEqual(worker.claim_retry_deadline,123)

    def test_startup_recovery_obeys_runner_budget_and_stop(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test',self.secret,root,max_seconds=300)
            with patch.object(worker,'api',side_effect=runner.RemoteError(503,'private',self.secret)) as api,patch.object(worker.stop,'wait',return_value=True),redirect_stderr(io.StringIO()):
                with self.assertRaises(InterruptedError):worker.initial_state()
            self.assertEqual(api.call_count,1)
            worker.deadline=runner.time.monotonic()+40
            with patch.object(runner,'json_request') as request,patch.object(worker.stop,'wait') as wait:
                with self.assertRaises(TimeoutError):worker.initial_state()
                request.assert_not_called();wait.assert_not_called()
            self.assertIsNone(worker.claim_retry_deadline)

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
                    self.assertEqual(output.read_text(), 'has_work=' + str(due).lower() + '\nbrowser_required=false\n')
                    self.assertIn('Queued work is available.' if due else 'No work is due.', out)

    def test_probe_requires_playwright_only_for_due_source_state_flag(self):
        with TemporaryDirectory() as root:
            cases = [
                ({'hasWork': True, 'purpose': 'transfer', 'browserRequired': True}, True),
                ({'hasWork': True, 'purpose': 'browse', 'browserRequired': True}, True),
                ({'hasWork': False, 'purpose': 'transfer', 'browserRequired': True}, False),
                ({'hasWork': False, 'purpose': 'browse', 'browserRequired': True}, False),
                ({'hasWork': True, 'purpose': 'transfer'}, False),
            ]
            for index, (state, expected) in enumerate(cases):
                with self.subTest(state=state):
                    output = Path(root) / str(index)
                    status, _, _ = self.invoke(self.environment(root, FLOW_WORKER_TOKEN=self.secret,
                                                                 GITHUB_OUTPUT=str(output)),
                                               lambda *_args, _state=state, **_kwargs: _state)
                    self.assertEqual(status, 0)
                    self.assertEqual(output.read_text().splitlines()[-1],
                                     'browser_required=' + str(expected).lower())

    def test_runtime_uses_the_credential_purpose_from_work_state(self):
        with TemporaryDirectory() as root:
            purposes=[]
            def run(worker,once=False):
                purposes.append((worker.purpose,worker.browse_idle_seconds))
                return {key:0 for key in ['completed','processing','blocked','failed','retry']}
            with patch.dict(os.environ,self.environment(root,FLOW_WORKER_TOKEN=self.secret,FLOW_WORKER_PURPOSE='transfer',FLOW_BROWSE_IDLE_SECONDS='300'),clear=True),patch.object(runner.sys,'argv',['flow-worker.py','--once']),patch.object(runner,'json_request',return_value={'purpose':'browse','hasWork':True,'idleSeconds':3600}),patch.object(runner.Worker,'run',run),redirect_stdout(io.StringIO()):
                self.assertEqual(runner.entrypoint(),0)
            self.assertEqual(purposes,[('browse',3600)])

    def test_finite_runner_retires_once_after_completion_or_failure(self):
        with TemporaryDirectory() as root:
            for failure in (False,True):
                with self.subTest(failure=failure):
                    calls=[]
                    def response(url,*_args,**_kwargs):
                        calls.append(url.rsplit('/',1)[-1])
                        return {'purpose':'transfer','hasWork':True}
                    result={key:0 for key in ['completed','processing','blocked','failed','retry']}
                    with patch.dict(os.environ,self.environment(root,FLOW_WORKER_TOKEN=self.secret),clear=True),patch.object(runner.sys,'argv',['flow-worker.py','--once']),patch.object(runner,'json_request',side_effect=response),patch.object(runner.Worker,'run',side_effect=runner.RemoteError(503,'private',self.secret) if failure else None,return_value=result),redirect_stdout(io.StringIO()),redirect_stderr(io.StringIO()) as errors:
                        self.assertEqual(runner.entrypoint(),1 if failure else 0)
                    self.assertEqual(calls,['work-state','retire'])
                    self.assertNotIn(self.secret,errors.getvalue())

    def test_finite_work_state_failure_retires_but_probe_never_does(self):
        with TemporaryDirectory() as root:
            for probe in (False,True):
                with self.subTest(probe=probe):
                    calls=[]
                    def response(url,*_args,**_kwargs):
                        path=url.rsplit('/',1)[-1];calls.append(path)
                        if path=='work-state':raise runner.RemoteError(503,'private',self.secret)
                        return {'retired':True}
                    with patch.dict(os.environ,self.environment(root,FLOW_WORKER_TOKEN=self.secret),clear=True),patch.object(runner.sys,'argv',['flow-worker.py','--probe' if probe else '--once']),patch.object(runner,'json_request',side_effect=response),patch.object(runner.threading.Event,'wait',return_value=False),redirect_stdout(io.StringIO()),redirect_stderr(io.StringIO()) as errors:
                        self.assertEqual(runner.entrypoint(),1)
                    self.assertEqual(calls,['work-state']*5+([] if probe else ['retire']))
                    self.assertNotIn(self.secret,errors.getvalue())

    def test_retirement_failure_does_not_turn_a_completed_run_into_failure(self):
        with TemporaryDirectory() as root:
            calls=[]
            def response(url,*_args,**_kwargs):
                path=url.rsplit('/',1)[-1];calls.append(path)
                if path=='retire':raise runner.RemoteError(503,'private',self.secret)
                return {'purpose':'transfer','hasWork':True}
            result={key:0 for key in ['completed','processing','blocked','failed','retry']}
            with patch.dict(os.environ,self.environment(root,FLOW_WORKER_TOKEN=self.secret),clear=True),patch.object(runner.sys,'argv',['flow-worker.py','--once']),patch.object(runner,'json_request',side_effect=response),patch.object(runner.Worker,'run',return_value=result),redirect_stdout(io.StringIO()),redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(runner.entrypoint(),0)
            self.assertEqual(calls,['work-state','retire'])
            self.assertIn('retiring the finite runner',errors.getvalue())
            self.assertNotIn(self.secret,errors.getvalue())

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

class CustomSourceAdapterContract(unittest.TestCase):
    def test_flow_api_prefers_ipv4_without_mutating_the_global_resolver(self):
        from unittest.mock import MagicMock
        addresses=[(runner.socket.AF_INET6,runner.socket.SOCK_STREAM,6,'',('::1',443,0,0)),(runner.socket.AF_INET,runner.socket.SOCK_STREAM,6,'',('127.0.0.1',443))]
        connection=MagicMock()
        with patch.object(runner.socket,'getaddrinfo',return_value=addresses) as resolve,patch.object(runner.socket,'socket',return_value=connection) as create:
            self.assertIs(runner._flow_api_connection(('flow.example.test',443),20),connection)
            create.assert_called_once_with(runner.socket.AF_INET,runner.socket.SOCK_STREAM,6)
            connection.connect.assert_called_once_with(('127.0.0.1',443))
            self.assertIs(runner.socket.getaddrinfo,resolve)
            connection.close.assert_not_called()

    def test_flow_api_retains_ipv6_fallback_and_closes_failed_sockets(self):
        from unittest.mock import MagicMock
        addresses=[(runner.socket.AF_INET6,runner.socket.SOCK_STREAM,6,'',('::1',443,0,0)),(runner.socket.AF_INET,runner.socket.SOCK_STREAM,6,'',('127.0.0.1',443))]
        first,second=MagicMock(),MagicMock();first.connect.side_effect=OSError('Unavailable address')
        with patch.object(runner.socket,'getaddrinfo',return_value=addresses),patch.object(runner.socket,'socket',side_effect=[first,second]):
            self.assertIs(runner._flow_api_connection(('flow.example.test',443),20),second)
        first.close.assert_called_once();second.connect.assert_called_once_with(('::1',443,0,0))

    @staticmethod
    def soup(markup):
        from bs4 import BeautifulSoup
        return BeautifulSoup(markup, 'html.parser')

    def test_source_failures_are_classified_without_leaking_signed_urls(self):
        cases=[(ValueError('Provider default download control is unavailable'),'source_control_missing'),
               (ValueError('Provider video transfer ended before completion'),'download_incomplete'),
               (TimeoutError('https://cdn.example/file?secret=hidden'),'source_timeout'),
               (ValueError('https://cdn.example/file?secret=hidden'),'source_download_failed'),
               (urllib.error.HTTPError('https://cdn.example/?secret=hidden',403,'Forbidden',{},None),'source_http_403')]
        for error,expected in cases:
            self.assertEqual(runner.custom_download_failure(error),expected)

    def test_source_display_font_decoding_is_explicit_not_a_name_guess(self):
        self.assertEqual(runner.custom_display_text('Yhzv Enl','Tahoma_ROT13'),'Lumi Ray')
        self.assertEqual(runner.custom_display_text('Yhzv Enl','Tahoma'),'Yhzv Enl')
        self.assertEqual(runner.custom_display_text('Person One','Tahoma'),'Person One')

    def test_source_credits_verify_public_css_without_another_browser_request(self):
        soup=self.soup('''<link rel="stylesheet" href="https://evil.example/trap.css">
          <link rel="stylesheet" href="/css/source.css"><h1>Source title</h1>
          <div id="info_v"><span class="rtt"><a href="/pornstar/Luxmi-Raxy">Yhzv Enl</a></span></div>''')
        css=self.soup('.rtt, .rtt a {font-family: Tahoma_ROT13;}')
        with patch.object(runner,'_custom_detail',return_value=soup),patch.object(runner,'public_html',return_value=css) as request,patch.object(runner,'custom_playwright_available',return_value=False):
            value=runner.custom_source_metadata('RexPorn','https://rexporn.pro/watch/123')
        self.assertEqual(value['patch']['performers'],['Lumi Ray'])
        self.assertEqual(request.call_args.args[0],'https://rexporn.pro/css/source.css')
        self.assertEqual(request.call_count,1)

    def test_unknown_display_font_never_saves_encoded_credit_labels(self):
        soup=self.soup('<h1>Source title</h1><div id="info_v"><span class="rtt">Yhzv Enl</span></div>')
        with patch.object(runner,'_custom_detail',return_value=soup),self.assertRaisesRegex(ValueError,'font could not be verified'):
            runner.custom_source_metadata('RexPorn','https://rexporn.pro/watch/123')
        for css in ['.other {font-family:Tahoma_ROT13;}', '.rtt {font-family:Tahoma;}', '.rtt {background:url(Tahoma_ROT13);}']:
            self.assertFalse(runner.custom_display_font(css))

    def test_source_metadata_uses_credited_detail_cast_not_recommended_videos(self):
        soup=self.soup('''<h1>Actual video title</h1><div class="block-details">
          <span class="description">An independent synopsis.</span>
          <a href="/models/person-one/">Person One</a><a href="/models/person-two/">Person Two</a>
          <a href="/models/person-one/">Person One</a><a href="/categories/drama/">Drama</a>
          <a href="/categories/4k/">4K</a></div>
          <section><a href="/models/unrelated/">Recommended Person</a></section>''')
        url='https://www.fullporn.to/videos/123/example-title/'
        value=runner.custom_source_metadata('FullPorn',url,detail_soup=soup)
        self.assertEqual(value['referenceCode'],'')
        self.assertEqual(value['patch']['performers'],['Person One','Person Two'])
        self.assertEqual(value['patch']['semanticDescription'],'An independent synopsis.')
        self.assertEqual(value['patch']['tags'],['Drama'])
        self.assertEqual(value['projectData']['sourceIdentity']['sourceUrl'],url)
        self.assertTrue(all(proof['sourceUrl']==url for proof in value['provenance'].values()))

    def test_source_lookup_does_not_require_or_invent_a_jav_release(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            task={'id':'task','claimToken':'claim','sourceUrl':'https://rexporn.pro/watch/123','referenceCode':'','metadataVersion':0}
            value={'provider':'source-rexporn','referenceCode':'','patch':{'title':'Actual title'},'provenance':{'title':{'referenceCode':''}},'projectData':{}}
            sent=[]
            worker.api=lambda path,data:sent.append((path,data))
            with patch.object(runner,'custom_source_metadata',return_value=value),patch.object(runner,'public_html',side_effect=AssertionError('JAV lookup must not run')):
                worker._lookup_metadata(task)
            self.assertEqual(sent[0][0],'/metadata/task/result')
            self.assertEqual(sent[0][1]['candidates'][0]['referenceCode'],'')
            self.assertEqual(sent[0][1]['errors'],[])

    def test_custom_download_preserves_control_plane_failures_and_stop(self):
        import threading
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.deadline=runner.time.monotonic()+500
            worker.checkpoint=lambda *_args,**_kwargs:None
            job={'id':'fixture','source_url':'https://rexporn.pro/watch/123','quality':'provider-default'}
            error=runner.RemoteError(503,'database_connection_interrupted','Retry')
            with patch.object(runner,'download_custom_media_source',side_effect=error),self.assertRaises(runner.RemoteError) as caught:
                worker.download(job,Path(root),threading.Event())
            self.assertIs(caught.exception,error)
            with patch.object(runner,'download_custom_media_source',side_effect=runner.StopWork()),self.assertRaises(runner.StopWork):
                worker.download(job,Path(root),threading.Event())
            denied=urllib.error.HTTPError('https://cdn.example/?secret=hidden',403,'Forbidden',{},None)
            with patch.object(runner,'download_custom_media_source',side_effect=denied),self.assertRaises(runner.RemoteError) as caught:
                worker.download(job,Path(root),threading.Event())
            self.assertEqual(caught.exception.code,'source_resolve_403')
            self.assertEqual(caught.exception.operation,'resolve_source')
            self.assertEqual(caught.exception.status,403)
            def stream_failure(*_args,**kwargs):
                kwargs['on_resolved']()
                raise urllib.error.HTTPError('https://cdn.example/?secret=hidden',403,'Forbidden',{},None)
            with patch.object(runner,'download_custom_media_source',side_effect=stream_failure),self.assertRaises(runner.RemoteError) as caught:
                worker.download(job,Path(root),threading.Event())
            self.assertEqual(caught.exception.code,'source_http_403')
            self.assertEqual(caught.exception.status,403)
            self.assertEqual(caught.exception.operation,'download_source')
            self.assertNotIn('secret',str(caught.exception))

    def test_page_and_media_allowlists_reject_lookalike_hosts_and_ambiguous_paths(self):
        valid = {
            'JOSPorn': 'https://josporn.club/videos/123/',
            'JoysPorn': 'https://joysporn.com/view/123/',
            'RexPorn': 'https://rexporn.pro/watch/123/',
            'FullPorn': 'https://www.fullporn.to/videos/123/example-title/',
        }
        for provider, url in valid.items():
            with self.subTest(provider=provider):
                self.assertEqual(runner.custom_source_url(provider, url), url)
                for bad in (url.replace('https://', 'http://'),
                            url.replace('://', '://attacker.test@'),
                            url.replace(urllib.parse.urlsplit(url).netloc, urllib.parse.urlsplit(url).netloc + '.attacker.test'),
                            url + '?redirect=https://attacker.test/'):
                    with self.subTest(bad=bad), self.assertRaises(ValueError):
                        runner.custom_source_url(provider, bad)
        for bad in ('https://vstor.top.evil.test/file.mp4', 'https://attacker.test/file.mp4',
                    'https://vstor.top/%252e%252e/file.mp4', 'https://vstor.top/file.m3u8'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                runner.custom_source_url('JoysPorn', bad, kind='media')
        self.assertEqual(runner.custom_source_url('FullPorn','https://d305369.fpvcdn.com/source.mp4?signature=fixture',kind='media'),
                         'https://d305369.fpvcdn.com/source.mp4?signature=fixture')
        for bad in ['https://fpvcdn.com.evil.test/source.mp4','https://edge.invalid/source.mp4','http://d1.fpvcdn.com/source.mp4','https://user@d1.fpvcdn.com/source.mp4']:
            with self.assertRaises(ValueError):runner.custom_source_url('FullPorn',bad,kind='media')

    def test_targets_and_pagination_use_exact_provider_routes(self):
        expected = {
            'JoysPorn': {'feed:latest': 'https://joysporn.com/', 'feed:popular': 'https://joysporn.com/apapu/',
                         'feed:top-rated': 'https://joysporn.com/viewsing/'},
            'RexPorn': {'feed:latest': 'https://rexporn.pro/', 'feed:popular': 'https://rexporn.pro/most-popular',
                        'feed:top-rated': 'https://rexporn.pro/top-rated'},
            'FullPorn': {'feed:latest': 'https://www.fullporn.to/', 'feed:popular': 'https://www.fullporn.to/most-popular/',
                         'feed:top-rated': 'https://www.fullporn.to/top-rated/'},
        }
        for provider, feeds in expected.items():
            for category, url in feeds.items():
                with self.subTest(provider=provider, category=category):
                    base, _ = runner._custom_base(provider, category, '')
                    self.assertEqual(base, url)
                    self.assertEqual(runner.custom_source_url(provider,base,kind='listing'),base)
                    parsed = urllib.parse.urlsplit(runner._custom_page_url(provider, base, 2))
                    if provider == 'JoysPorn':
                        self.assertTrue(parsed.path.endswith('/page/2/'))
                    elif provider == 'RexPorn':
                        self.assertTrue(parsed.path.endswith('/page-2.html'))
                    else:
                        self.assertTrue(parsed.path.endswith('/2/'))
        self.assertEqual(runner._custom_base('JoysPorn', 'category:17', '', 'https://joysporn.com/cat/17')[0],
                         'https://joysporn.com/cat/17')
        self.assertEqual(runner._custom_base('FullPorn', 'feed:latest', 'ABC-001')[0],
                         'https://www.fullporn.to/search/?q=ABC-001')
        joy_base, joy_form = runner._custom_base('JoysPorn', 'feed:latest', 'ABC-001')
        self.assertEqual(joy_base, 'https://joysporn.com/')
        self.assertEqual(joy_form, {'story': 'ABC-001', 'do': 'search', 'subaction': 'search'})

    def test_rex_and_full_search_pagination_follows_only_source_links(self):
        for provider, query, first_page, expected_second in (
                ('RexPorn', 'ABC-001', '<a href="/videos/search/page-2.html?query=ABC-001">2</a>',
                 'https://rexporn.pro/videos/search/page-2.html?query=ABC-001'),
                ('FullPorn', 'ABC-001', '<a href="/search/2/?q=ABC-001">2</a>',
                 'https://www.fullporn.to/search/2/?q=ABC-001')):
            with self.subTest(provider=provider):
                empty_first = self.soup(first_page)
                second_page = self.soup('<div class="video"><a href="' +
                    ('/watch/123/' if provider == 'RexPorn' else '/videos/123/example-title/') +
                    '" title="Result"><img src="/image.jpg"></a></div>')
                pages = []
                def fetch(_provider, url, **_kwargs):
                    pages.append(url)
                    return empty_first if len(pages) == 1 else second_page
                with patch.object(runner, '_custom_fetch_html', side_effect=fetch):
                    result = runner.custom_browse_listing({'provider': provider, 'category': 'feed:latest',
                                                           'query': query, 'page': 2, 'offset': 0})
                self.assertEqual(pages[1], expected_second)
                self.assertEqual(len(result['items']), 1)

    def test_normal_source_controls_with_cloudflare_scripts_are_not_a_challenge(self):
        self.assertFalse(runner._custom_is_challenge('Normal video title', '<script src="/cdn-cgi/challenge-platform/test"></script><button id="dlink">Download</button>', True))
        self.assertTrue(runner._custom_is_challenge('Just a moment...', '<div>Checking your browser</div>', False))
        self.assertTrue(runner._custom_is_challenge('Loading', '<script>cf-chl-token</script>', False))

    def test_terminal_cloudflare_block_is_not_offered_as_manual_verification(self):
        from unittest.mock import MagicMock
        markup='<title>Attention Required!</title><div id="cf-error-details"><h1>Sorry, you have been blocked</h1><p>You are unable to access this site</p></div>'
        page=MagicMock();page.title.return_value='Attention Required!';page.content.return_value=markup
        worker=MagicMock()
        with patch.object(runner._VERIFICATION,'worker',worker,create=True):
            with self.assertRaisesRegex(ValueError,'no interactive verification') as caught:
                runner._manual_source_verification(page,'HQPorner','h1')
        worker.api.assert_not_called();page.screenshot.assert_not_called()
        self.assertEqual(runner.custom_download_failure(caught.exception),'source_access_blocked')
        self.assertIn('not a checkbox challenge',runner.source_browse_failure(caught.exception))
        self.assertFalse(runner._custom_is_challenge('Normal page','<h1>Sorry, you have been blocked</h1>',True))

    def test_category_index_passes_actual_url_validation(self):
        self.assertEqual(runner.custom_source_url('FullPorn', 'https://www.fullporn.to/categories/', kind='listing'), 'https://www.fullporn.to/categories/')
        with self.assertRaises(ValueError):
            runner.custom_source_url('FullPorn', 'https://www.fullporn.to/categories/../../private/', kind='listing')

    def test_joysporn_title_in_outer_card_is_not_discarded(self):
        html = self.soup('<div class="video_c"><div class="vidimage"><a href="/view/123"><img src="/image.jpg"></a></div><h2 class="vidtitle">Verified card title</h2></div>')
        rows = runner._custom_video_rows('JoysPorn', html, 'https://joysporn.com/')
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['title'], 'Verified card title')

    def test_dynamic_categories_and_listing_rows_are_fixture_driven(self):
        fixtures = {
            'JoysPorn': self.soup('<a href="/cat/17">Solo</a>'),
            'RexPorn': self.soup('<div class="leftsidec"><a href="/full-hd">Full HD</a></div>'),
            'FullPorn': self.soup('<a href="/categories/solo/">Solo</a><a href="/en/categories/solo/">Filtered locale</a>'),
        }
        with patch.object(runner, '_custom_fetch_html', side_effect=lambda provider, *_args, **_kwargs: fixtures[provider]):
            expected_ids = {'JoysPorn': 'category:17', 'RexPorn': 'category:full-hd', 'FullPorn': 'category:solo'}
            for provider, expected_id in expected_ids.items():
                with self.subTest(provider=provider):
                    categories = runner._custom_categories(provider)
                    self.assertEqual([item['id'] for item in categories], [expected_id])

        listing = self.soup('''<div class="video"><a href="/view/123/" title="A sample title"><img src="/images/one.jpg"></a>
            <time datetime="2026-06-01"></time><span>12:34</span></div>
            <a href="https://attacker.test/view/999"><img src="https://attacker.test/x.jpg"></a>''')
        with patch.object(runner, '_custom_fetch_html', return_value=listing):
            result = runner.custom_browse_listing({'provider': 'JoysPorn', 'category': 'feed:latest', 'page': 1, 'offset': 0})
        self.assertEqual(len(result['items']), 1)
        item = result['items'][0]
        self.assertEqual(item['url'], 'https://joysporn.com/view/123/')
        self.assertEqual(item['title'], 'A sample title')
        self.assertEqual(item['thumbnail'], 'https://joysporn.com/images/one.jpg')
        self.assertEqual(item['duration'], '12:34')
        self.assertEqual(item['quality'], {'status': 'not_checked', 'options': []})
        self.assertIsInstance(item['publishedAt'], int)

    def test_custom_listing_offset_keeps_every_row_across_payload_chunks(self):
        cards = ''.join('<div class="video"><a href="/videos/' + str(index) + '/sample-title/" title="Sample ' +
                        str(index) + '"><img src="/images/' + str(index) + '.jpg"></a></div>'
                        for index in range(105))
        listing = self.soup(cards)
        task = {'provider': 'FullPorn', 'category': 'feed:latest', 'page': 1, 'offset': 0}
        with patch.object(runner, '_custom_fetch_html', return_value=listing):
            first = runner.custom_browse_listing(task)
            second = runner.custom_browse_listing({**task, 'offset': first['nextOffset']})
        self.assertEqual(len(first['items']), 100)
        self.assertEqual(first['nextOffset'], 100)
        self.assertTrue(first['hasNext'])
        self.assertEqual(len(second['items']), 5)
        self.assertIsNone(second['nextOffset'])
        self.assertFalse(second['hasNext'])
        self.assertEqual([item['url'] for item in first['items'] + second['items']],
                         ['https://www.fullporn.to/videos/' + str(index) + '/sample-title/' for index in range(105)])

    def test_fullporn_quality_exposes_only_verified_numeric_options(self):
        detail = self.soup('''<h1>Sample</h1><video>
            <source src="/media/a.mp4?sig=one" type="video/mp4" label="480p">
            <source src="/media/b.mp4?sig=two" type="video/mp4" label="720p">
            <source src="/media/c.mp4?sig=three" type="video/mp4" label="2160p">
            <source src="https://evil.example/c.mp4" type="video/mp4" label="1080p">
            <source src="/media/nope.mp4" type="video/webm" label="1080p">
            </video>''')
        page = 'https://www.fullporn.to/videos/123/example-title/'
        with patch.object(runner, '_custom_detail', return_value=detail) as fetch:
            quality = runner.custom_quality('FullPorn', page)
            fetch.assert_called_once()
        self.assertEqual(quality, {'status': 'available', 'options': ['2160', '720', '480']})
        with patch.object(runner, '_custom_detail', return_value=detail):
            highest = runner.resolve_custom_media_source('FullPorn', page, 'highest')
            selected = runner.resolve_custom_media_source('FullPorn', page, '720')
            self.assertEqual(highest['quality'], '2160')
            self.assertEqual(selected['quality'], '720')
            self.assertTrue(selected['url'].startswith('https://www.fullporn.to/media/b.mp4?'))
            with self.assertRaises(ValueError):
                runner.resolve_custom_media_source('FullPorn', page, '1080')
        with patch.object(runner, '_custom_fetch_html', return_value=detail):
            result = runner.custom_browse_listing({'provider': 'FullPorn', 'category': '__quality__', 'query': page,
                                                   'page': 1, 'offset': 0})
        self.assertEqual(result['items'][0]['quality'], quality)
        self.assertNotIn('/media/', json.dumps(result))

    def test_joys_and_rex_preserve_source_advertised_resolutions(self):
        for provider, page in (('JoysPorn', 'https://joysporn.com/view/123/'),
                               ('RexPorn', 'https://rexporn.pro/watch/123/')):
            with self.subTest(provider=provider), patch.object(runner, 'custom_playwright_available', return_value=True), \
                    patch.object(runner, '_playwright_provider_source',
                    return_value={'options':['1080','720'],'quality':'720','url':'https://edge.vstor.top/path/video.mp4?ephemeral=secret'}) as click:
                quality = runner.custom_quality(provider, page)
                self.assertEqual(quality, {'status': 'available', 'options': ['1080','720']})
                click.assert_called_once()
                resolved = runner.resolve_custom_media_source(provider, page, '720')
                self.assertEqual(resolved['quality'], '720')
                self.assertNotIn('secret',json.dumps(quality))

    def test_joys_and_rex_are_browse_only_until_playwright_is_provisioned(self):
        for provider, page in (('JoysPorn', 'https://joysporn.com/view/123/'),
                               ('RexPorn', 'https://rexporn.pro/watch/123/')):
            with self.subTest(provider=provider), patch.object(runner, 'custom_playwright_available', return_value=False):
                self.assertEqual(runner.custom_quality(provider, page), {'status': 'unavailable', 'options': []})
                with self.assertRaisesRegex(ValueError, 'not enabled'):
                    runner.resolve_custom_media_source(provider, page, 'provider-default')

    def test_josporn_rendered_categories_slugged_videos_and_quality_sources(self):
        fixture = self.soup('<div id="leftcategories"><a href="/amateur/">Amateur</a></div><div class="preview_screen"><a href="/videos/123-a-valid-title"><img alt="Fixture title" src="/poster.jpg"></a></div>')
        with patch.object(runner, 'custom_playwright_available', return_value=True), patch.object(runner, '_jos_rendered_html', return_value=fixture):
            self.assertEqual(runner._custom_categories('JOSPorn')[0]['id'], 'category:amateur')
            listing = runner.custom_browse_listing({'provider':'JOSPorn','category':'feed:latest','page':1,'offset':0})
            self.assertEqual(len(listing['items']),1)
            self.assertEqual(listing['items'][0]['title'],'Fixture title')
        sources = runner._jos_quality_sources(self.soup('<script>var files="[360p] https://cdn8.servisehost.com/a.mp4,[720p] https://evil.example/no.mp4"</script>'), 'https://josporn.club/videos/123-a-valid-title')
        self.assertEqual(list(sources), ['360'])
        self.assertEqual(runner._custom_page_url('JOSPorn','https://josporn.club/',2),'https://josporn.club/latest-updates-video/page/2/')
        with self.assertRaises(ValueError):
            runner.custom_source_url('JOSPorn','https://josporn.club/videos/../admin',kind='detail')

    def test_josporn_challenge_fails_closed(self):
        challenge = self.soup('<title>Just a moment...</title><p>Checking your browser</p>')
        with patch.object(runner, 'custom_playwright_available', return_value=True), patch.object(runner, '_jos_rendered_html', return_value=challenge), self.assertRaisesRegex(ValueError, 'challenge'):
            runner._custom_categories('JOSPorn')
        with patch.object(runner, 'custom_playwright_available', return_value=True), patch.object(runner, '_jos_rendered_html', return_value=challenge):
            with self.assertRaises(ValueError):
                runner.custom_browse_listing({'provider': 'JOSPorn', 'category': 'feed:latest', 'page': 1, 'offset': 0})

    def test_provider_text_decoding_is_limited_to_observed_charsets(self):
        page = self.soup('<title>Fixture</title>')
        page.original_encoding = 'windows-1252'
        with patch.object(runner, 'custom_playwright_available', return_value=True), patch.object(runner, '_custom_rendered_html', return_value=page), self.assertRaisesRegex(ValueError, 'encoding'):
            runner._custom_fetch_html('FullPorn', 'https://www.fullporn.to/', kind='listing')
        page.original_encoding = 'windows-1251'
        with patch.object(runner, 'custom_playwright_available', return_value=True), patch.object(runner, '_custom_rendered_html', return_value=page):
            self.assertIs(runner._custom_fetch_html('JoysPorn', 'https://joysporn.com/', kind='listing'), page)

    def test_custom_transfer_streams_validated_bytes_and_removes_partial_on_cancel(self):
        import threading
        class Response:
            def __init__(self):
                self.headers = {'Content-Type': 'video/mp4', 'Content-Length': '6'}
                self.parts = [b'abc', b'def', b'']
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def geturl(self): return 'https://d305369.fpvcdn.com/media/video.mp4'
            def read1(self, _size): return self.parts.pop(0)
            def read(self, size=-1): return self.read1(size)
        class Opener:
            def open(self, *_args, **_kwargs): return Response()

        page = 'https://www.fullporn.to/videos/123/example-title/'
        resolved = {'url': 'https://www.fullporn.to/media/video.mp4', 'quality': '720', 'referer': page, 'provider': 'FullPorn'}
        with TemporaryDirectory() as root, patch.object(runner, 'resolve_custom_media_source', return_value=resolved), \
                patch.object(runner, '_reference_media_open', side_effect=lambda *_args,**_kwargs:Response()):
            progress = []
            path = runner.download_custom_media_source('FullPorn', page, '720', root, threading.Event(),
                                                       lambda done, total, *_: progress.append((done, total)))
            self.assertEqual(path.read_bytes(), b'abcdef')
            self.assertEqual(progress, [(3, 6), (6, 6)])
            cancel = threading.Event()
            def cancel_after_first(*_args): cancel.set()
            with self.assertRaises(runner.StopWork):
                runner.download_custom_media_source('FullPorn', page, '720', root, cancel, cancel_after_first)
            self.assertFalse((Path(root) / 'source-720.mp4.partial').exists())

    def test_custom_worker_download_uses_progress_and_keeps_uav_path_separate(self):
        import threading
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            worker.deadline = runner.time.monotonic() + 500
            worker.checkpoint = lambda *_args, **_kwargs: None
            page = 'https://www.fullporn.to/videos/123/example-title/'
            output = Path(root) / 'custom.mp4'
            def download(*_args, **kwargs):
                progress = _args[5]
                progress(5, 10, 0, 'bytes')
                output.write_bytes(b'video')
                return output
            job = {'id': 'fixture', 'asset_id': 'asset', 'source_url': page, 'quality': '720', 'generation': 1,
                   'claimToken': 'claim'}
            with patch.object(runner, 'download_custom_media_source', side_effect=download) as custom, \
                    patch.dict('sys.modules', {'uav_downloader': None}):
                result = worker.download(job, Path(root), threading.Event())
            self.assertEqual(result, output)
            custom.assert_called_once()
            self.assertTrue((Path(root) / 'download-complete.json').is_file())

    def test_custom_watcher_uses_custom_listing_and_exact_category_url(self):
        import threading
        with TemporaryDirectory() as root:
            worker = runner.Worker('https://flow.example.test', 'fixture', root)
            worker.deadline = runner.time.monotonic() + 500
            sent, listed = [], []
            worker.api = lambda path, data: sent.append((path, data))
            def categories(provider, **_kwargs):
                return [{'id': 'category:solo', 'url': 'https://www.fullporn.to/categories/solo/', 'name': 'Solo'}]
            def listing(task, **_kwargs):
                listed.append(task)
                item = {'url': 'https://www.fullporn.to/videos/123/example-title/', 'title': 'Sample',
                        'referenceCode': '', 'publishedAt': 1800000000}
                return {'items': [item], 'hasNext': False, 'nextOffset': None}
            with patch.object(runner, '_custom_categories', side_effect=categories), \
                    patch.object(runner, 'custom_browse_listing', side_effect=listing):
                worker.scan({'id': 'scan', 'provider': 'FullPorn', 'category': 'category:solo', 'baseline': 0,
                             'claimToken': 'claim'})
            self.assertEqual(listed[0]['query'], 'https://www.fullporn.to/categories/solo/')
            self.assertEqual(sent[-1][0], '/scans/scan/result')
            reported = [item for _, data in sent for item in data.get('items', [])]
            self.assertEqual(reported[0]['url'], 'https://www.fullporn.to/videos/123/example-title/')
            self.assertTrue(sent[-1][1]['complete'])


class CustomNavigationWatcherRegression(unittest.TestCase):
    @staticmethod
    def soup(value):
        from bs4 import BeautifulSoup
        return BeautifulSoup(value,'html.parser')

    def setUp(self):
        runner._SOURCE_PAGES.links={}

    def test_jos_ignores_other_feed_header_and_accepts_live_thumbnail_host(self):
        html=self.soup('<header><a href="/latest-updates-video/page/2/">Other feed</a></header>'
                       '<a href="/search/sample/page-2/">2</a><a href="/videos/99-title"><img src="https://vid.josporn.red/example.jpg" alt="Sample"></a>')
        base='https://josporn.club/search/?text=sample'
        self.assertEqual(runner._source_page_link('JOSPorn',html,base,2),'https://josporn.club/search/sample/page-2/')
        self.assertEqual(runner._custom_video_rows('JOSPorn',html,base)[0]['thumbnail'],'https://vid.josporn.red/example.jpg')
        self.assertIsNone(runner._source_page_link('JOSPorn',self.soup('<a href="https://example.org/search/foo/page-2/">2</a>'),base,2))

    def test_rex_recovery_walks_native_next_and_reuses_verified_continuation(self):
        base='https://rexporn.pro/videos/search/?query=sample'
        pages=[self.soup(f'<a href="/videos/search/{n}/?query=sample">Next</a>') for n in [2,3,4,5]]
        with patch.object(runner,'_custom_fetch_html',side_effect=pages) as fetch:
            task={'provider':'RexPorn','query':'sample','page':3}
            self.assertTrue(runner.custom_browse_listing(task)['hasNext'])
            self.assertTrue(runner.custom_browse_listing({**task,'page':4})['hasNext'])
        self.assertEqual([call.args[1] for call in fetch.call_args_list],[base]+[
            f'https://rexporn.pro/videos/search/{n}/?query=sample' for n in [2,3,4]])

    def test_full_repeated_first_page_does_not_masquerade_as_search_page_two(self):
        page=self.soup('<div class="pagination"><li class="page-current">1</li><a href="/search/2/?q=sample">2</a></div>')
        with patch.object(runner,'_custom_fetch_html',return_value=page):
            with self.assertRaisesRegex(ValueError,'different catalog page') as caught:
                runner.custom_browse_listing({'provider':'FullPorn','query':'sample','page':2})
        self.assertIn('wrong page',runner.source_browse_failure(caught.exception))

    def test_joy_native_pagination_requires_matching_button(self):
        page=self.soup('<a href="#" onclick="javascript:list_submit(2); return(false)">2</a>')
        self.assertTrue(runner._custom_has_next('JoysPorn',page,'https://joysporn.com/',1))
        self.assertFalse(runner._custom_has_next('JoysPorn',page,'https://joysporn.com/',2))
        self.assertIsNone(runner._joy_page_number('list_submit(3)','2'))
        self.assertIsNone(runner._joy_page_number('list_submit(3); other()','3'))
        with patch.object(runner,'custom_playwright_available',return_value=True),patch.object(runner,'_custom_fetch_html',return_value=page) as fetch:
            runner.custom_browse_listing({'provider':'JoysPorn','query':'sample','page':2})
            self.assertEqual(fetch.call_args.kwargs['form']['_flowPage'],2)

    def test_watcher_keeps_undated_unknown_and_first_page_exact(self):
        for provider in ['RexPorn','FullPorn','JoysPorn','JOSPorn']:
            with self.subTest(provider=provider),TemporaryDirectory() as root:
                worker=runner.Worker('https://flow.example.test','fixture',root)
                worker.deadline=runner.time.monotonic()+500
                sent=[]
                worker.api=lambda path,data:sent.append(data)
                urls=[runner.CUSTOM_SOURCE_SITES[provider]['root']+str(i) for i in range(3)]
                items=[{'url':url,'title':'Sample ABC-123','publishedAt':None} for url in urls]
                result={'items':items,'hasNext':True,'nextOffset':None}
                details=[self.soup('<meta property="video:release_date" content="2024-01-01T00:00:00Z">'),
                         self.soup('<footer>2024-01-02</footer>')]
                with patch.object(runner,'custom_browse_listing',return_value=result) as listing,patch.object(runner,'_custom_detail',side_effect=details) as detail:
                    worker.scan({'id':'scan','provider':provider,'baseline':1800000000,'knownUrls':[urls[1]],'claimToken':'test'})
                self.assertEqual(sent[-1]['firstPageUrls'],urls)
                self.assertTrue(sent[-1]['complete'])
                self.assertEqual(listing.call_count,1)
                expected=provider in {'RexPorn','FullPorn'}
                self.assertEqual(detail.call_count,2 if expected else 0)
                rows=[item for data in sent for item in data['items']]
                self.assertEqual([it['url'] for it in rows],[urls[0],urls[2]])
                self.assertEqual([it['referenceCode'] for it in rows],['',''])
                self.assertEqual([it['publishedAt'] for it in rows],[1704067200 if expected else None,None])

    def test_failed_scan_does_not_commit_anchor_or_expose_url(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            worker.deadline=runner.time.monotonic()+500
            sent=[]
            worker.api=lambda path,data:sent.append(data)
            with patch.object(runner,'custom_browse_listing',side_effect=urllib.error.HTTPError('https://example.org/private',403,'secret',{},None)):
                worker.scan({'id':'scan','provider':'JoysPorn','baseline':0,'claimToken':'test'})
            self.assertNotIn('firstPageUrls',sent[-1])
            self.assertEqual(sent[-1]['error'],'The source website returned HTTP 403.')


class HQSourceAdapterContract(unittest.TestCase):
    def setUp(self):
        runner._HQ_TRANSPORT.routes={}

    def tearDown(self):
        runner._HQ_TRANSPORT.routes={}

    def test_transient_http_server_errors_reach_browser_after_http_retries(self):
        page=self.soup('<h1>Fixture ready</h1>')
        for status in (408,425,500,502,503,504):
            runner._HQ_TRANSPORT.routes={}
            error=urllib.error.HTTPError('https://hqporner.com/',status,'fixture',{},None)
            with patch.object(runner,'_hq_http_html',side_effect=error),patch.object(runner,'_hq_rendered_html',return_value=page) as browser,patch.object(runner,'custom_playwright_available',return_value=True):
                self.assertIs(runner._hq_html('https://hqporner.com/'),page)
                browser.assert_called_once()

    def test_terminal_http_errors_do_not_trigger_browser_retries(self):
        for status in (400,401,404,410,429):
            error=urllib.error.HTTPError('https://hqporner.com/',status,'fixture',{},None)
            with patch.object(runner,'_hq_http_html',side_effect=error),patch.object(runner,'_hq_rendered_html') as browser,patch.object(runner,'custom_playwright_available',return_value=True):
                with self.assertRaises(urllib.error.HTTPError):runner._hq_html('https://hqporner.com/')
                browser.assert_not_called()

    def test_preferred_browser_failover_preserves_flow_control_errors(self):
        runner._HQ_TRANSPORT.routes={'hqporner.com':runner.time.monotonic()+300}
        control=runner.RemoteError(401,'invalid_worker')
        with patch.object(runner,'_hq_rendered_html',side_effect=ConnectionError('fixture')),patch.object(runner,'_hq_http_html',side_effect=control),patch.object(runner,'custom_playwright_available',return_value=True):
            with self.assertRaises(runner.RemoteError) as caught:runner._hq_html('https://hqporner.com/')
            self.assertIs(caught.exception,control)

    def test_stream_timeout_base_exception_retries_and_discards_cached_http(self):
        from curl_cffi.requests.exceptions import RequestException
        from unittest.mock import MagicMock
        page=self.soup('<h1>Recovered</h1>');session=MagicMock()
        with patch.object(runner._SOURCE_HTTP,'state',{'session':session},create=True),patch.object(runner,'_hq_read_html',side_effect=[RequestException('private',28),page]) as read,patch.object(runner.time,'sleep'):
            self.assertIs(runner._hq_http_html('https://hqporner.com/'),page)
            self.assertIsNone(runner._SOURCE_HTTP.state);session.close.assert_called_once();self.assertEqual(read.call_count,2)

    def test_base_stream_network_errors_reach_ordinary_browser_fallback(self):
        from curl_cffi.requests.exceptions import RequestException
        page=self.soup('<h1>Recovered</h1>')
        for code in (28,92):
            runner._HQ_TRANSPORT.routes={}
            with patch.object(runner,'_hq_http_html',side_effect=RequestException('private',code)),patch.object(runner,'_hq_rendered_html',return_value=page) as browser,patch.object(runner,'custom_playwright_available',return_value=True):
                self.assertIs(runner._hq_html('https://hqporner.com/'),page);browser.assert_called_once()

    def test_transient_http_then_blocked_browser_rechecks_fresh_http_once(self):
        from curl_cffi.requests.exceptions import RequestException
        page=self.soup('<h1>Recovered by HTTP</h1>')
        blocked=ValueError('Provider blocked this worker; no interactive verification is available')
        with patch.object(runner,'_hq_http_html',side_effect=[RequestException('private',28),page]) as http,patch.object(runner,'_hq_rendered_html',side_effect=blocked),patch.object(runner,'custom_playwright_available',return_value=True):
            self.assertIs(runner._hq_html('https://hqporner.com/'),page);self.assertEqual(http.call_count,2)
            self.assertNotIn('hqporner.com',runner._HQ_TRANSPORT.routes)
        runner._HQ_TRANSPORT.routes={}
        with patch.object(runner,'_hq_http_html',side_effect=urllib.error.HTTPError('https://hqporner.com/',403,'private',{},None)) as http,patch.object(runner,'_hq_rendered_html',side_effect=blocked),patch.object(runner,'custom_playwright_available',return_value=True):
            with self.assertRaises(ValueError):runner._hq_html('https://hqporner.com/')
            http.assert_called_once()

    def test_invalid_curl_configuration_is_not_retried_or_sent_to_browser(self):
        from curl_cffi.requests.exceptions import RequestException
        for code in (0,43):
            with patch.object(runner,'_hq_read_html',side_effect=RequestException('private',code)) as read,patch.object(runner,'_hq_rendered_html') as browser,patch.object(runner,'custom_playwright_available',return_value=True),patch.object(runner.time,'sleep'):
                with self.assertRaises(RequestException):runner._hq_html('https://hqporner.com/')
                read.assert_called_once();browser.assert_not_called()

    def test_http_recheck_does_not_outlive_real_cancellation(self):
        from curl_cffi.requests.exceptions import RequestException
        cancelled=[False]
        def blocked(*_args,**_kwargs):
            cancelled[0]=True;raise ValueError('Provider blocked this worker; no interactive verification is available')
        with patch.object(runner,'_hq_http_html',side_effect=RequestException('private',28)) as http,patch.object(runner,'_hq_rendered_html',side_effect=blocked),patch.object(runner,'custom_playwright_available',return_value=True):
            with self.assertRaises(runner.StopWork):runner._hq_html('https://hqporner.com/',cancel_check=lambda:cancelled[0])
            http.assert_called_once()

    def test_browser_control_errors_are_never_hidden_by_http_recheck(self):
        from curl_cffi.requests.exceptions import RequestException
        for error in (runner.RemoteError(401,'private'),runner.RemoteError(429,'private')):
            runner._HQ_TRANSPORT.routes={}
            with patch.object(runner,'_hq_http_html',side_effect=RequestException('private',28)) as http,patch.object(runner,'_hq_rendered_html',side_effect=error),patch.object(runner,'custom_playwright_available',return_value=True):
                with self.assertRaises(runner.RemoteError) as caught:runner._hq_html('https://hqporner.com/')
                self.assertIs(caught.exception,error);http.assert_called_once()

    def test_stream_failure_preserves_original_error_and_reopens_session(self):
        from curl_cffi.requests.exceptions import RequestException
        from unittest.mock import MagicMock
        first,second=MagicMock(),MagicMock()
        timeout=RequestException('private signed URL',28)
        def body():
            yield b'<h1>Partial'
            raise timeout
        for session in (first,second):
            session.get.return_value.status_code=200;session.get.return_value.url='https://hqporner.com/'
        first.get.return_value.iter_content.return_value=body()
        first.get.return_value.close.side_effect=RuntimeError('private cleanup')
        first.close.side_effect=RuntimeError('private cleanup')
        second.get.return_value.iter_content.return_value=iter([b'<h1>Recovered</h1>'])
        with patch.object(runner._SOURCE_HTTP,'state',None,create=True),patch('curl_cffi.requests.Session',side_effect=[first,second]) as factory:
            with self.assertRaises(RequestException) as caught:runner._hq_read_html('https://hqporner.com/')
            self.assertIs(caught.exception,timeout);self.assertIsNone(runner._SOURCE_HTTP.state)
            self.assertEqual(runner._hq_read_html('https://hqporner.com/').h1.text,'Recovered');self.assertEqual(factory.call_count,2)
            runner.close_source_http()

    def test_http_denial_is_not_replaced_by_a_cleanup_timeout(self):
        from curl_cffi.requests.exceptions import RequestException
        from unittest.mock import MagicMock
        session=MagicMock();session.get.return_value.status_code=403
        session.get.return_value.close.side_effect=RequestException('private',28)
        with patch.object(runner._SOURCE_HTTP,'state',None,create=True),patch('curl_cffi.requests.Session',return_value=session):
            with self.assertRaises(urllib.error.HTTPError) as caught:runner._hq_open('https://hqporner.com/')
            self.assertEqual(caught.exception.code,403);self.assertIsNone(runner._SOURCE_HTTP.state)

    def test_curl_timeout_diagnostics_include_only_numeric_code(self):
        from curl_cffi.requests.exceptions import RequestException
        error=RequestException('https://private.test/?signed=SECRET',28)
        self.assertEqual(runner.custom_download_failure(error),'source_timeout')
        self.assertEqual(runner.source_browse_failure(error),'The source website did not respond before the request deadline.')
        with redirect_stderr(io.StringIO()) as logs:runner.report_failure(error,phase='fetching a source listing')
        self.assertIn('curl 28',logs.getvalue());self.assertNotIn('SECRET',logs.getvalue())

    def test_dual_transport_keeps_fast_http_when_it_works(self):
        page=self.soup('<h3 class="meta-data-title"><a href="/hdporn/1-test.html">Test</a></h3>')
        with patch.object(runner,'_hq_http_html',return_value=page) as http,patch.object(runner,'_hq_rendered_html') as browser,patch.object(runner,'custom_playwright_available',return_value=True):
            self.assertIs(runner._hq_html('https://hqporner.com/'),page)
            self.assertIs(runner._hq_html('https://hqporner.com/'),page)
            self.assertEqual(http.call_count,2);browser.assert_not_called()

    def test_dual_transport_uses_browser_after_denial_and_reuses_choice_then_reprobes_http(self):
        page=self.soup('<h3 class="meta-data-title"><a>Test</a></h3>')
        denied=urllib.error.HTTPError('https://hqporner.com/',403,'fixture',{},None)
        with patch.object(runner,'_hq_http_html',side_effect=[denied,page]) as http,patch.object(runner,'_hq_rendered_html',return_value=page) as browser,patch.object(runner,'custom_playwright_available',return_value=True):
            runner._hq_html('https://hqporner.com/')
            runner._hq_html('https://hqporner.com/categories')
            self.assertEqual(http.call_count,1);self.assertEqual(browser.call_count,2)
            runner._HQ_TRANSPORT.routes['hqporner.com']=0
            self.assertIs(runner._hq_html('https://hqporner.com/'),page)
            self.assertEqual(http.call_count,2);self.assertEqual(browser.call_count,2)

    def test_dual_transport_recovers_http_if_preferred_browser_breaks(self):
        page=self.soup('<h1>Public title</h1>')
        runner._HQ_TRANSPORT.routes={'hqporner.com':runner.time.monotonic()+300}
        with patch.object(runner,'_hq_http_html',return_value=page) as http,patch.object(runner,'_hq_rendered_html',side_effect=ConnectionError('fixture')),patch.object(runner,'custom_playwright_available',return_value=True):
            self.assertIs(runner._hq_html('https://hqporner.com/'),page)
            self.assertNotIn('hqporner.com',runner._HQ_TRANSPORT.routes)
            self.assertGreater(http.call_args.kwargs['deadline'],runner.time.monotonic()+25)

    def test_dual_transport_detects_http_200_challenge_but_does_not_replay_404_or_429(self):
        challenge=self.soup('<title>Just a moment...</title>Checking your browser')
        page=self.soup('<h1>Public title</h1>')
        with patch.object(runner,'_hq_http_html',return_value=challenge),patch.object(runner,'_hq_rendered_html',return_value=page) as browser,patch.object(runner,'custom_playwright_available',return_value=True):
            self.assertIs(runner._hq_html('https://hqporner.com/'),page)
            browser.assert_called_once()
        for status in [404,410,429]:
            runner._HQ_TRANSPORT.routes={}
            with patch.object(runner,'_hq_http_html',side_effect=urllib.error.HTTPError('https://hqporner.com/',status,'fixture',{},None)),patch.object(runner,'_hq_rendered_html') as browser,patch.object(runner,'custom_playwright_available',return_value=True):
                with self.assertRaises(urllib.error.HTTPError):runner._hq_html('https://hqporner.com/')
                browser.assert_not_called()

    def test_dual_transport_does_not_hide_denial_when_browser_runtime_is_missing(self):
        with patch.object(runner,'_hq_http_html',side_effect=urllib.error.HTTPError('https://hqporner.com/',403,'fixture',{},None)),patch.object(runner,'_hq_rendered_html') as browser,patch.object(runner,'custom_playwright_available',return_value=False):
            with self.assertRaises(urllib.error.HTTPError):runner._hq_html('https://hqporner.com/')
            browser.assert_not_called()

    def test_dual_transport_validates_before_network_and_respects_cancellation(self):
        with patch.object(runner,'_hq_http_html') as http,patch.object(runner,'_hq_rendered_html') as browser:
            with self.assertRaises(ValueError):runner._hq_html('https://evil.test/')
            with self.assertRaises(runner.StopWork):runner._hq_html('https://hqporner.com/',cancel_check=lambda:True)
            http.assert_not_called();browser.assert_not_called()

    def test_dual_transport_reserves_time_for_browser_without_hiding_real_cancellation(self):
        page=self.soup('<h1>Public title</h1>')
        with patch.object(runner,'_hq_http_html',side_effect=runner.StopWork()) as http,patch.object(runner,'_hq_rendered_html',return_value=page) as browser,patch.object(runner,'custom_playwright_available',return_value=True):
            deadline=runner.time.monotonic()+60
            self.assertIs(runner._hq_html('https://hqporner.com/',deadline=deadline),page)
            # The reference's 20-second HTTP budget still leaves about forty
            # seconds for Chrome; allow ordinary call/setup clock overhead.
            self.assertLess(http.call_args.kwargs['deadline'],deadline-39)
            browser.assert_called_once()
        runner._HQ_TRANSPORT.routes={}
        cancelled=[False]
        def cancel_http(*_args,**_kwargs):
            cancelled[0]=True
            raise runner.StopWork()
        with patch.object(runner,'_hq_http_html',side_effect=cancel_http),patch.object(runner,'_hq_rendered_html') as browser,patch.object(runner,'custom_playwright_available',return_value=True):
            with self.assertRaises(runner.StopWork):runner._hq_html('https://hqporner.com/',cancel_check=lambda:cancelled[0])
            browser.assert_not_called()

    def test_hq_chrome_reads_rendered_content_and_validates_final_document(self):
        from contextlib import nullcontext
        from unittest.mock import MagicMock
        page=MagicMock();context=MagicMock()
        page.goto.return_value.status=403
        page.url='https://hqporner.com/'
        page.content.return_value='<h3 class="meta-data-title"><a href="/hdporn/1-test.html">Test</a></h3>'
        with patch.object(runner,'_source_browser',side_effect=lambda *_:nullcontext({'page':page,'context':context})) as browser:
            result=runner._hq_rendered_html(page.url)
            self.assertEqual(result._flow_source_url,page.url)
            self.assertIsNotNone(result.select_one('h3.meta-data-title a'))
            browser.assert_called_once()
            self.assertEqual(browser.call_args.args[0],'HQPorner')
            page.url='https://evil.test/'
            with self.assertRaises(ValueError):runner._hq_rendered_html('https://hqporner.com/')

    def test_hq_chrome_reports_a_real_challenge_instead_of_accepting_its_html(self):
        from contextlib import nullcontext
        from unittest.mock import MagicMock
        from playwright.sync_api import TimeoutError as BrowserTimeout
        page=MagicMock();context=MagicMock()
        page.goto.return_value.status=403
        clock=[0]
        def waiting(**_kwargs):
            clock[0]+=26
            raise BrowserTimeout('fixture')
        page.locator.return_value.first.wait_for.side_effect=waiting
        page.content.return_value='<title>Just a moment...</title><p>Checking your browser</p>'
        with patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]),patch.object(runner,'_source_browser',side_effect=lambda *_:nullcontext({'page':page,'context':context})):
            with self.assertRaisesRegex(ValueError,'access challenge'):runner._hq_rendered_html('https://hqporner.com/')

    def test_hq_waits_for_automatic_verification_without_reload_or_widget_click(self):
        from unittest.mock import MagicMock
        from playwright.sync_api import TimeoutError as BrowserTimeout
        page=MagicMock();attempts=[0]
        page.title.side_effect=lambda:'Just a moment...' if attempts[0]<2 else 'Public source'
        page.content.return_value='<title>Just a moment...</title>'
        def waiting(**_kwargs):
            attempts[0]+=1
            if attempts[0]==1:raise BrowserTimeout('fixture')
        page.locator.return_value.first.wait_for.side_effect=waiting
        runner._hq_wait_for_document(page,MagicMock(status=403),'https://hqporner.com/','h3 a')
        self.assertEqual(page.locator.return_value.first.wait_for.call_count,2)
        page.goto.assert_not_called();page.reload.assert_not_called();page.click.assert_not_called()
        page.locator.return_value.first.click.assert_not_called()

    def test_hq_offers_manual_session_after_automatic_wait(self):
        from unittest.mock import MagicMock
        from playwright.sync_api import TimeoutError as BrowserTimeout
        page=MagicMock()
        page.title.return_value='Just a moment...'
        page.content.return_value='Checking your browser'
        page.locator.return_value.first.wait_for.side_effect=BrowserTimeout('fixture')
        with patch.object(runner.time,'monotonic',side_effect=[0,0,12]),patch.object(runner,'_manual_source_verification',return_value=True) as manual:
            runner._hq_wait_for_document(page,MagicMock(status=403),'https://hqporner.com/','h3 a')
            manual.assert_called_once_with(page,'HQPorner','h3 a',cancel_check=None,deadline=None)
        page.click.assert_not_called()

    def test_hq_verification_wait_cancels_between_short_waits(self):
        from unittest.mock import MagicMock
        from playwright.sync_api import TimeoutError as BrowserTimeout
        page=MagicMock();page.title.return_value='Just a moment...';page.content.return_value='Checking your browser'
        cancelled=[False]
        def waiting(**_kwargs):
            cancelled[0]=True
            raise BrowserTimeout('fixture')
        page.locator.return_value.first.wait_for.side_effect=waiting
        with self.assertRaises(runner.StopWork):
            runner._hq_wait_for_document(page,MagicMock(status=403),'https://hqporner.com/','h3 a',cancel_check=lambda:cancelled[0])

    def test_hq_allows_verification_resources_but_blocks_movies_and_untrusted_hosts(self):
        from contextlib import nullcontext
        from unittest.mock import MagicMock
        page=MagicMock();context=MagicMock();page.url='https://hqporner.com/'
        page.content.return_value='<h3 class="meta-data-title"><a>Title</a></h3>'
        with patch.object(runner,'_source_browser',side_effect=lambda *_:nullcontext({'page':page,'context':context})):
            runner._hq_rendered_html(page.url)
        callback=context.route.call_args.args[1]
        for url,kind,allowed in [('https://challenges.cloudflare.com/image','image',True),('https://hqporner.com/font.woff','font',True),('https://hqporner.com/video.mp4','document',False),('https://untrusted.test/code.js','script',False)]:
            route=MagicMock();route.request.url=url;route.request.resource_type=kind
            callback(route)
            self.assertEqual(route.continue_.called,allowed)
            self.assertEqual(route.abort.called,not allowed)

    def test_alternate_embed_host_supports_rotating_public_cdns(self):
        page=self.soup('<div id="playerWrapper"><iframe src="//mydaddy.cc/video/fixture/"></iframe></div>')
        embed=self.soup("""<script>const markup='<a href="//tops.mydaddy.cc/source/720.mp4?signature=fixture">720p</a>';</script>""")
        with patch.object(runner,'_hq_html',return_value=embed):
            result=runner.custom_quality('HQPorner','https://hqporner.com/hdporn/1-fixture.html',detail_soup=page)
        self.assertEqual(result,{'status':'available','options':['720']})
        for host in ['127.0.0.1','localhost','tops.mydaddy.cc.evil.test','cdn.internal','tops.mydaddy.cc:444']:
            with self.assertRaises(ValueError):runner.custom_source_url('HQPorner','https://'+host+'/source/720.mp4',kind='media')

    @staticmethod
    def soup(value):
        from bs4 import BeautifulSoup
        return BeautifulSoup(value,'html.parser')

    def test_exact_routes_case_sensitive_identity_and_cdn_boundaries(self):
        page='https://hqporner.com/hdporn/129158-source_4K_title.html'
        self.assertEqual(runner.custom_provider_for_url(page),'HQPorner')
        for address in ['https://hqporner.com/hdporn/2','https://hqporner.com/category/big-tits/2','https://hqporner.com/?q=fixture&p=2']:
            self.assertEqual(runner.custom_source_url('HQPorner',address,kind='listing'),address)
        for address in ['https://hqporner.com.evil.test/hdporn/1-test.html','https://hqporner.com/hdporn/1-test.html?q=other','https://hqporner.com/hdporn/../1-test.html']:
            with self.assertRaises(ValueError):runner.custom_source_url('HQPorner',address)
        self.assertEqual(runner._hq_embed_url('https://mydaddy.cc/video/fixture/'),'https://mydaddy.cc/video/fixture/')
        self.assertEqual(runner.custom_source_url('HQPorner','https://s70.bigcdn.cc/source/720.mp4',kind='media'),'https://s70.bigcdn.cc/source/720.mp4')
        for address in ['https://mydaddy.cc.evil.test/video/fixture/','http://mydaddy.cc/video/fixture/','https://mydaddy.cc/%252e%252e/private']:
            with self.assertRaises(ValueError):runner._hq_embed_url(address)

    def test_live_site_pagination_patterns_keep_search_and_do_not_repeat_home(self):
        self.assertEqual(runner._custom_page_url('HQPorner','https://hqporner.com/',2),'https://hqporner.com/hdporn/2')
        self.assertEqual(runner._custom_page_url('HQPorner','https://hqporner.com/?q=sample',3),'https://hqporner.com/?q=sample&p=3')
        self.assertEqual(runner._custom_page_url('HQPorner','https://hqporner.com/top/week',2),'https://hqporner.com/top/week/2')
        self.assertTrue(runner._custom_has_next('HQPorner',self.soup('<a href="/hdporn/2">Next</a>'),'https://hqporner.com/',1))
        self.assertTrue(runner._custom_has_next('HQPorner',self.soup('<a href="/?q=sample&amp;p=3">3</a>'),'https://hqporner.com/?q=sample',2))

    def test_categories_deduplicate_routes_and_cards_preserve_uppercase_slugs(self):
        categories=self.soup('<h3><a href="/category/test">Test</a><a href="/category/test">Alias</a><a href="/studio/unrelated">Studio</a></h3>')
        with patch.object(runner,'_custom_fetch_html',return_value=categories):
            result=runner._custom_categories('HQPorner')
            self.assertEqual(len(result),1);self.assertEqual(result[0]['id'],'category:test')
        cards=self.soup('<div class="6u"><a href="/hdporn/1-Sample_4K.html"><img src="https://fastporndelivery.hqporner.com/one.jpg"></a><h3 class="meta-data-title"><a href="/hdporn/1-Sample_4K.html">Source title</a></h3><span class="fa-clock-o">12:34</span></div>')
        rows=runner._hq_video_rows(cards,'https://hqporner.com/')
        self.assertEqual(len(rows),1);self.assertTrue(rows[0]['url'].endswith('Sample_4K.html'))
        self.assertEqual(rows[0]['duration'],'12:34');self.assertIsNone(rows[0]['publishedAt'])
        self.assertEqual(rows[0]['referenceCode'],'')

    def test_hq_catalog_to_transfer_with_fixture_documents(self):
        import threading
        listing=self.soup('<div class="6u"><a href="/hdporn/1-fixture.html"><img src="https://fastporndelivery.hqporner.com/one.jpg"></a><h3 class="meta-data-title"><a href="/hdporn/1-fixture.html">Fixture</a></h3></div>')
        detail=self.soup('<h1>Fixture</h1><div id="playerWrapper"><iframe src="//mydaddy.cc/video/fixture/"></iframe></div>')
        url='https://s70.bigcdn.cc/one/720.mp4'
        embed=self.soup('<a href="'+url+'">720p</a>')
        data=b'fixture'*20000
        response=io.BytesIO(data)
        response.headers={'Content-Type':'video/mp4','Content-Length':str(len(data))}
        response.geturl=lambda:url
        progress=[]
        with TemporaryDirectory() as folder,patch.object(runner,'_hq_html',side_effect=[listing,detail,embed]),patch.object(runner,'_hq_open',return_value=response) as media:
            row=runner.browse_listing({'provider':'HQPorner'})['items'][0]
            output=runner.download_custom_media_source('HQPorner',row['url'],'highest',folder,threading.Event(),lambda done,*args:progress.append(done))
            self.assertEqual(media.call_args.args[0],url)
            self.assertEqual(output.read_bytes(),data)
            self.assertEqual(progress[-1],len(data))

    def test_quality_uses_only_public_embed_download_links_and_trusted_hosts(self):
        page=self.soup('<script>var video={url:"/blocks/altplayer.php?i=//mydaddy.cc/video/fixture/"};</script>')
        embed=self.soup('<a href="https://s70.bigcdn.cc/one/360.mp4?signature=fixture">360p</a><a href="https://s70.bigcdn.cc/one/1080.mp4">1080p</a><a href="https://evil.test/720.mp4">720p</a>')
        with patch.object(runner,'_hq_html',return_value=embed):
            sources=runner._hq_quality_sources(page,'https://hqporner.com/hdporn/1-fixture.html')
            self.assertEqual(set(sources),{'360','1080'})

    def test_details_carry_source_fields_without_signed_media_urls(self):
        url='https://hqporner.com/hdporn/1-fixture.html'
        page=self.soup('<h1>Actual source title</h1><li class="fa-clock-o">12:34</li><li class="fa-calendar">today</li><li class="fa-star-o"><a href="/actress/person-one">Person One</a><a href="/actress/person-two">Person Two</a></li><a class="tag-link" href="/category/drama">Drama</a><a href="/actress/recommended">Unrelated</a>')
        with patch.object(runner,'_custom_detail',return_value=page),patch.object(runner,'custom_quality',return_value={'status':'available','options':['1080','720']}):
            result=runner.custom_browse_listing({'provider':'HQPorner','category':'__details__','query':url,'page':1,'offset':0})
        item=result['items'][0];self.assertEqual(item['title'],'Actual source title')
        self.assertEqual(item['metadata']['patch']['performers'],['Person One','Person Two'])
        self.assertEqual(item['metadata']['patch']['tags'],['Drama'])
        self.assertEqual(item['duration'],'12:34');self.assertIsInstance(item['publishedAt'],int)
        self.assertEqual(item['metadata']['projectData']['publicationDatePrecision'],'day')

    def test_relative_day_dates_anchor_source_evidence_not_first_discovery(self):
        fetched=runner.datetime(2026,12,28,15,30,tzinfo=runner.timezone.utc).timestamp()
        today=int(runner.datetime(2026,12,28,tzinfo=runner.timezone.utc).timestamp())
        self.assertEqual(runner.hq_date_label('today',fetched),today)
        self.assertEqual(runner.hq_date_label('yesterday',fetched),today-86400)
        self.assertEqual(runner.hq_date_label('2 days ago',fetched),today-2*86400)
        self.assertIsNone(runner.hq_date_label('a while ago',fetched))

    def test_jos_labeled_cast_and_current_story_tags_do_not_collect_sidebar_people(self):
        page=self.soup('<aside id="leftcategories"><a href="/drama/">Drama</a></aside><h1>Actual title</h1><div class="contentlist"><p class="story_description">Pornstars: First Person, Second Person - Source synopsis.</p><a href="/drama/">Drama</a><a href="/not-a-category/">Not a category</a></div><aside><a href="/actress/other">Other Person</a></aside>')
        value=runner.custom_source_metadata('JOSPorn','https://josporn.club/videos/1-fixture',detail_soup=page)
        self.assertEqual(value['patch']['performers'],['First Person','Second Person'])
        self.assertEqual(value['patch']['tags'],['Drama'])

    def test_long_source_titles_are_not_repurposed_as_descriptions(self):
        title='Actual source title '+('extended '*50)
        page=self.soup('<h1>'+title+'</h1><meta name="description" content="'+title+'">')
        value=runner.custom_source_metadata('HQPorner','https://hqporner.com/hdporn/1-fixture.html',detail_soup=page)
        self.assertEqual(len(value['patch']['title']),255)
        self.assertNotIn('semanticDescription',value['patch'])
        self.assertEqual(value['projectData']['originalTitle'],title.strip())

    def test_hq_sdk_targets_have_equivalent_source_navigation(self):
        self.assertEqual(runner._custom_base('HQPorner','feed:performer','Lexi Luna')[0],'https://hqporner.com/actress/lexi-luna')
        self.assertEqual(runner._custom_base('HQPorner','performer:Lexi_Luna','')[0],'https://hqporner.com/actress/Lexi_Luna')
        self.assertEqual(runner._custom_base('HQPorner','feed:brazzers','')[0],'https://hqporner.com/studio/free-brazzers-videos')
        self.assertEqual(runner._custom_base('HQPorner','feed:random','')[0],'https://hqporner.com/random-porn')
        with self.assertRaises(ValueError):runner._custom_base('HQPorner','feed:performer','https://evil.test/actress/name')

    def test_details_retain_metadata_when_source_download_inspection_is_rejected(self):
        page=self.soup('<h1>Source EPISODE-123 title</h1>')
        with patch.object(runner,'_custom_detail',return_value=page),patch.object(runner,'custom_quality',side_effect=urllib.error.HTTPError('https://hqporner.com/',403,'Denied',{},None)):
            result=runner.custom_browse_listing({'provider':'HQPorner','category':'__details__','query':'https://hqporner.com/hdporn/1-fixture.html','page':1,'offset':0})
        item=result['items'][0]
        self.assertEqual(item['quality'],{'status':'unavailable','options':[]})
        self.assertEqual(item['metadata']['patch']['title'],'Source EPISODE-123 title')
        self.assertEqual(item['referenceCode'],'')


class HostedSourceParityRegression(unittest.TestCase):
    def test_navigation_timeout_retains_only_an_observed_challenge_document(self):
        from unittest.mock import MagicMock
        page=MagicMock();response=MagicMock();response.request.resource_type='document';response.frame=page.main_frame
        listeners={}
        page.on.side_effect=lambda event,callback:listeners.__setitem__(event,callback)
        def navigate(*_args,**_kwargs):
            listeners['response'](response)
            raise TimeoutError('navigation timed out')
        page.goto.side_effect=navigate;page.title.return_value='Just a moment...';page.content.return_value='<title>Just a moment...</title>'
        self.assertIs(runner._source_goto(page,'https://hqporner.com/',timeout=1000),response)
        page.remove_listener.assert_called_once()
        page.title.return_value='Normal source';page.content.return_value='<h1>Normal source</h1>'
        with self.assertRaises(TimeoutError):runner._source_goto(page,'https://hqporner.com/',timeout=1000)

    def test_native_source_keeps_normal_transport_and_only_opens_browser_for_explicit_challenges(self):
        from unittest.mock import MagicMock
        browser=MagicMock();browser.fetch_page.return_value=[{'title':'Native result'}]
        with patch.object(runner,'_native_verified_response') as rendered:
            self.assertEqual(runner._native_listing('JableTV',browser,'fixture'),[{'title':'Native result'}])
            browser.fetch_page.assert_called_once_with('fixture');rendered.assert_not_called()
            browser.fetch_page.side_effect=RuntimeError('Unrecognized source document')
            with self.assertRaises(RuntimeError):runner._native_listing('JableTV',browser,'fixture')
            rendered.assert_not_called()

    def test_blocked_jav_listing_reuses_maintained_parser_without_modifying_its_session(self):
        from unittest.mock import MagicMock
        import requests
        # These are HTML/parser tests, not Windows WMI availability tests. Let
        # Python use its normal fallback when the host WMI provider is stalled.
        with patch('platform._wmi_query',side_effect=OSError('WMI unavailable'),create=True):
            from uav_downloader.sites.jabletv import JableTVBrowser
            from uav_downloader.sites.base import MirrorsBlockedError
        original=JableTVBrowser.fetch_page.__func__
        response=requests.Response();response.status_code=200;response.url='https://jable.tv/latest-updates/'
        response._content=b'<div id="list_videos_fixture"><div class="video-img-box"><img data-src="https://jable.tv/poster.jpg"><div class="detail"><h6><a href="https://jable.tv/videos/abc-123/">Native fixture</a></h6></div><span class="label">12:34</span></div></div>'
        session=MagicMock();session.headers={'User-Agent':'Original session'}
        def fetching(cls,url):
            if cls is JableTVBrowser:raise MirrorsBlockedError(url)
            return original(cls,url)
        with patch.object(JableTVBrowser,'fetch_page',classmethod(fetching)),patch.object(JableTVBrowser,'_get_scraper',return_value=session),patch.object(runner,'custom_playwright_available',return_value=True),patch.object(runner._VERIFICATION,'worker',object(),create=True),patch.object(runner,'_native_verified_response',return_value=response) as rendered:
            rows=runner._native_listing('JableTV',JableTVBrowser,response.url)
        self.assertEqual(rows[0]['title'],'Native fixture')
        self.assertEqual(session.headers,{'User-Agent':'Original session'})
        rendered.assert_called_once()

    def test_challenged_native_session_initialization_does_not_block_browser_fallback(self):
        from uav_downloader.sites.jabletv import JableTVBrowser
        from uav_downloader.sites.base import MirrorsBlockedError
        def fetching(cls,url):
            if cls is JableTVBrowser:return cls._get_scraper()
            return [{'title':cls._get_scraper().get(url).text}]
        response=type('Rendered',(),{'text':'Verified native document'})()
        with patch.object(JableTVBrowser,'fetch_page',classmethod(fetching)),patch.object(JableTVBrowser,'_get_scraper',side_effect=MirrorsBlockedError('fixture')) as native,patch.object(runner,'custom_playwright_available',return_value=True),patch.object(runner._VERIFICATION,'worker',object(),create=True),patch.object(runner,'_native_verified_response',return_value=response) as rendered:
            self.assertEqual(runner._native_listing('JableTV',JableTVBrowser,'https://jable.tv/'),[{'title':'Verified native document'}])
            native.assert_called_once();rendered.assert_called_once()

    def test_native_mirror_retries_cannot_swallow_browser_cancel_or_credential_failure(self):
        from unittest.mock import MagicMock
        from uav_downloader.sites.supjav import SupJavBrowser
        from uav_downloader.sites.base import MirrorsBlockedError
        original=SupJavBrowser.fetch_page.__func__
        def fetching(cls,url):
            if cls is SupJavBrowser:raise MirrorsBlockedError(url)
            return original(cls,url)
        session=MagicMock();session.headers={}
        for error in (runner.StopWork(),runner.RemoteError(401,'revoked'),ValueError('Provider access challenge; automatic browsing is disabled')):
            with patch.object(SupJavBrowser,'fetch_page',classmethod(fetching)),patch.object(SupJavBrowser,'_get_scraper',return_value=session),patch.object(runner,'custom_playwright_available',return_value=True),patch.object(runner._VERIFICATION,'worker',object(),create=True),patch.object(runner,'_native_verified_response',side_effect=error) as rendered:
                with self.assertRaises(type(error)):
                    runner._native_listing('SupJav',SupJavBrowser,'https://supjav.com/')
                rendered.assert_called_once()

    def test_manual_verification_relays_operator_input_then_resumes_the_same_page(self):
        from unittest.mock import MagicMock
        page=MagicMock();worker=MagicMock();worker.stop.is_set.return_value=False
        worker.deadline=runner.time.monotonic()+600
        page.viewport_size={'width':1280,'height':720};page.screenshot.return_value=b'\xff\xd8\xfffixture'
        solved=[False]
        page.title.side_effect=lambda:'Public source' if solved[0] else 'Just a moment...'
        page.content.side_effect=lambda:'<h1>Public source</h1>' if solved[0] else '<title>Just a moment...</title>'
        page.locator.return_value.count.side_effect=lambda:int(solved[0])
        page.mouse.click.side_effect=lambda *_:solved.__setitem__(0,True)
        calls=[]
        def api(path,data):
            calls.append((path,data))
            if path.endswith('/open'):return {'id':'fixture'}
            if path.endswith('/frame'):return {'active':True,'serverTime':1000,'viewedAt':999,'frameVersion':1,'inputs':[{'id':1,'frame_version':1,'kind':'move','x':12,'y':20},{'id':2,'frame_version':1,'kind':'click','created_at':999,'x':12,'y':34}]}
            return {'ok':True}
        worker.api.side_effect=api
        with patch.object(runner._VERIFICATION,'worker',worker,create=True):
            self.assertTrue(runner._manual_source_verification(page,'RexPorn','h1'))
        page.mouse.move.assert_called_once_with(12,20)
        page.mouse.click.assert_called_once_with(12,34)
        self.assertEqual(page.bring_to_front.call_count,2)
        page.goto.assert_not_called();page.reload.assert_not_called()
        self.assertEqual(calls[-1],('/verification/fixture/close',{'completed':True}))

    def test_manual_verification_drops_stale_actions_and_cleans_up_on_operator_cancel(self):
        from unittest.mock import MagicMock
        page=MagicMock();worker=MagicMock();worker.stop.is_set.return_value=False
        worker.deadline=runner.time.monotonic()+600
        page.viewport_size={'width':1280,'height':720};page.screenshot.return_value=b'\xff\xd8\xfffixture'
        page.title.return_value='Just a moment...';page.content.return_value='<title>Just a moment...</title>'
        worker.api.side_effect=[{'id':'fixture'},{'active':True,'viewedAt':runner.time.time(),'frameVersion':10,'inputs':[{'id':1,'frame_version':1,'kind':'click','x':12,'y':34}]},{'active':False},{}]
        with patch.object(runner._VERIFICATION,'worker',worker,create=True):
            self.assertFalse(runner._manual_source_verification(page,'JoysPorn','h1'))
        page.mouse.click.assert_not_called()
        page.bring_to_front.assert_not_called()
        self.assertEqual(worker.api.call_args.args,('/verification/fixture/close',{'completed':False}))

    def test_navigation_during_verification_capture_recovers_without_reloading(self):
        from unittest.mock import MagicMock
        from playwright.sync_api import Error
        page=MagicMock();worker=MagicMock();worker.stop.is_set.return_value=False;worker.deadline=runner.time.monotonic()+600
        page.title.return_value='Just a moment...';page.content.return_value='<title>Just a moment...</title>';page.viewport_size={'width':640,'height':360}
        page.screenshot.side_effect=[Error('Execution context was destroyed; private address'),b'\xff\xd8\xfffixture']
        worker.api.side_effect=[{'id':'fixture'},{'active':False},{}]
        with patch.object(runner._VERIFICATION,'worker',worker,create=True):self.assertFalse(runner._manual_source_verification(page,'LocalFixture','h1'))
        self.assertEqual(page.screenshot.call_count,2);page.goto.assert_not_called();page.reload.assert_not_called()

    def test_cloudflare_diagnostics_expose_only_structured_rejection_codes(self):
        self.assertEqual(runner._cloudflare_verification_code('[Cloudflare Turnstile] Error: 600010.'),'600010')
        self.assertIsNone(runner._cloudflare_verification_code('Private access token returned HTTP 401'))
        message=runner.source_browse_failure(ValueError('Cloudflare verification failed (code 600010).'))
        self.assertIn('600010',message);self.assertNotIn('could not be read (Error)',message)

    def test_accepted_recent_gestures_survive_new_frames_but_expired_or_future_inputs_do_not(self):
        from unittest.mock import MagicMock
        for stamp,version,expected in [(runner.time.time(),1,True),(str(runner.time.time()),1,True),(runner.time.time()-20,10,False),(runner.time.time(),11,False),('invalid',10,False)]:
            page=MagicMock();worker=MagicMock();worker.stop.is_set.return_value=False
            worker.deadline=runner.time.monotonic()+600
            page.viewport_size={'width':1280,'height':720};page.screenshot.return_value=b'\xff\xd8\xfffixture'
            page.title.return_value='Just a moment...';page.content.return_value='<title>Just a moment...</title>'
            worker.api.side_effect=[{'id':'fixture'},{'active':True,'viewedAt':runner.time.time(),'frameVersion':10,'inputs':[{'id':1,'frame_version':version,'created_at':stamp,'kind':'click','x':12,'y':34}]},{'active':False},{}]
            with patch.object(runner._VERIFICATION,'worker',worker,create=True):
                self.assertFalse(runner._manual_source_verification(page,'LocalFixture','h1'))
            self.assertEqual(page.mouse.click.call_count,int(expected))

    def test_hq_browser_state_survives_idle_close_without_being_given_to_other_sites(self):
        import types,sys
        from unittest.mock import MagicMock
        manager=MagicMock();playwright=manager.__enter__.return_value
        browser=playwright.chromium.launch.return_value;browser.is_connected.return_value=True
        persistent=playwright.chromium.launch_persistent_context
        module=types.SimpleNamespace(sync_playwright=lambda:manager)
        self.addCleanup(runner._finish_source_session)
        with patch.dict(sys.modules,{'playwright.sync_api':module}):
            with runner._source_browser('HQPorner',1000) as state:pass
            state['last_used']-=31
            folder=persistent.call_args.args[0]
            runner.close_source_browser(idle_only=True)
            persistent.return_value.close.assert_called_once()
            runner._SOURCE_BROWSER.hq_closed-=600
            with runner._source_browser('HQPorner',1000):pass
            self.assertEqual(persistent.call_args.args[0],folder)
            with runner._source_browser('JoysPorn',1000):pass
            self.assertNotIn('storage_state',browser.new_context.call_args.kwargs)
            with runner._source_browser('JAVGuru',1000):pass
            self.assertNotEqual(persistent.call_args.args[0],folder)
            runner._SOURCE_BROWSER.hq_closed-=3601
            with runner._source_browser('HQPorner',1000):pass
            self.assertNotEqual(persistent.call_args.args[0],folder)
            self.assertFalse(Path(folder).exists())

    def test_rendered_sources_never_fall_back_to_plain_http_when_runtime_is_missing(self):
        for provider in ['JOSPorn','JoysPorn','RexPorn','FullPorn']:
            with self.subTest(provider=provider),patch.object(runner,'custom_playwright_available',return_value=False),patch.object(runner,'public_html') as plain:
                with self.assertRaisesRegex(ValueError,'browser runtime') as error:
                    runner._custom_fetch_html(provider,runner.CUSTOM_SOURCE_SITES[provider]['root'])
                self.assertEqual(runner.custom_download_failure(error.exception),'source_browser_missing')
                plain.assert_not_called()

    def test_javguru_source_fields_match_the_site_map(self):
        from bs4 import BeautifulSoup
        soup=BeautifulSoup('<h1>Fixture</h1><article class="inside-article"><ul class="infoleft"><li>Director: Example</li><li>Release Date: 2021-09-02</li><li>Series: Sample</li></ul></article>','html.parser')
        result=runner._page_fields('JAVGuru','https://jav.guru/123/test/',soup)
        for key,expected in [('director','Example'),('series','Sample'),('releaseDate','2021-09-02')]:
            self.assertEqual(result['projectData'][key],expected)
            self.assertEqual(result['projectData']['fieldProvenance'][key]['provider'],'source-javguru')

    def test_fullporner_media_quality_ignores_numeric_id_and_signed_query(self):
        from bs4 import BeautifulSoup
        root='https://xiaoshenke.net/vid/1234/'
        cdn='https://v8.xiaoshenke.net/s2/c1/1234/1080/token/1234567890'
        urls=[root+'480',root+'720?q=/480',cdn]
        soup=BeautifulSoup(''.join(f'<source src="{url}">' for url in urls),'html.parser')
        self.assertEqual(runner._catalog_files('FullPorner','https://fullporner.com/',soup),dict(zip(['480','720','1080'],urls)))
        for invalid in (cdn.replace('/c1/','/other/'),cdn.replace('v8.','other.')):
            with self.assertRaises(ValueError):
                runner.custom_source_url('FullPorner',invalid,kind='media')

    def test_fullporner_curl_redirect_denial_has_distinct_failure(self):
        from unittest.mock import MagicMock
        first=MagicMock();first.stdout=io.BytesIO(b'HTTP/1.1 302 Found\r\nLocation: https://v8.xiaoshenke.net/s2/c1/1234/1080/token/1234567890\r\n\r\n');first.poll.return_value=0
        second=MagicMock();second.stdout=io.BytesIO(b'HTTP/2 403\r\n\r\n');second.poll.return_value=0
        with patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner,'_public_media_route',return_value='edge:443:1.1.1.1') as pin,patch.object(runner.subprocess,'Popen',side_effect=[first,second]):
            with self.assertRaises(runner.urllib.error.HTTPError) as error:
                runner._reference_media_open('FullPorner','https://xiaoshenke.net/vid/1234/1080',timeout=30)
            self.assertEqual(pin.call_count,2)
            self.assertEqual(runner.custom_download_failure(error.exception),'source_redirect_403')

    def test_reference_curl_stream_validates_each_redirect_and_combines_duplicate_headers(self):
        from unittest.mock import MagicMock
        first=MagicMock();first.stdout=io.BytesIO(b'HTTP/1.1 302 Found\r\nLocation: https://edge.vstor.top/video.mp4\r\n\r\n');first.poll.return_value=0
        second=MagicMock();second.stdout=io.BytesIO(b'HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 6\r\nContent-Length: 6\r\n\r\nabcdef');second.poll.return_value=0;second.wait.return_value=0
        with patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner,'_public_media_route',return_value='edge.vstor.top:443:1.1.1.1') as pin,patch.object(runner.subprocess,'Popen',side_effect=[first,second]) as launch:
            with runner._reference_media_open('RexPorn','https://first.vstor.top/video.mp4',referer='https://rexporn.pro/watch/123/',timeout=30) as response:
                self.assertEqual(response.geturl(),'https://edge.vstor.top/video.mp4')
                self.assertEqual(runner._source_media_length(response.headers),6)
                self.assertEqual(response.read1(6),b'abcdef')
                self.assertEqual(response.read1(6),b'')
            self.assertEqual(pin.call_count,2)
            command=launch.call_args.args[0]
            self.assertIn('--resolve',command)
            self.assertIn('--noproxy',command)
            self.assertIn('Referer: https://rexporn.pro/watch/123/',command)
            self.assertNotIn('--insecure',command)
            self.assertFalse(launch.call_args.kwargs.get('shell',False))
            self.assertTrue(first.stdout.closed)
            self.assertTrue(second.stdout.closed)

    def test_media_stream_preserves_the_exact_source_detail_referer(self):
        detail='https://joysporn.com/view/9416/'
        media='https://first.vstor.top/video.mp4?signature=fixture'
        with patch.object(runner,'_reference_media_open',return_value='opened') as open_media:
            self.assertEqual(runner._curl_media_open('JoysPorn',media,referer=detail,timeout=12),'opened')
        self.assertEqual(open_media.call_args.args,('JoysPorn',media))
        self.assertEqual(open_media.call_args.kwargs['referer'],detail)

        with patch.object(runner,'_hq_open',return_value='opened') as open_hq:
            self.assertEqual(runner._curl_media_open('HQPorner','https://cdn.example/video.mp4',referer='https://hqporner.com/hdporn/123-example.html',timeout=12),'opened')
        self.assertEqual(open_hq.call_args.kwargs['referer'],'https://hqporner.com/hdporn/123-example.html')

    def test_download_completion_waits_for_eof_and_honors_late_cancellation(self):
        import threading
        from unittest.mock import MagicMock
        resolved={'url':'https://first.vstor.top/video.mp4','quality':'720','referer':'https://joysporn.com/view/9416'}
        for case in ('cancel','broken','overflow','zero','unknown'):
            cancel=threading.Event()
            response=MagicMock()
            response.__enter__.return_value=response
            response.geturl.return_value=resolved['url']
            headers={'Content-Type':'video/mp4'}
            if case!='unknown':headers['Content-Length']='0' if case=='zero' else '6'
            response.headers=headers
            def pieces():
                yield b'abcdef'
                if case=='cancel':cancel.set()
                if case=='broken':raise runner.http.client.IncompleteRead(b'')
                if case=='overflow':yield b'g'
                yield b''
            response.read1.side_effect=pieces()
            progress=MagicMock()
            with self.subTest(case=case),TemporaryDirectory() as root,patch.object(runner,'resolve_custom_media_source',return_value=resolved),patch.object(runner,'_curl_media_open',return_value=response) as open_media:
                def download():
                    return runner.download_custom_media_source('JoysPorn',resolved['referer'],'720',root,cancel,progress)
                if case=='unknown':
                    self.assertEqual(download().read_bytes(),b'abcdef')
                    progress.assert_called_with(6,6,0,'bytes')
                else:
                    with self.assertRaises(runner.StopWork if case=='cancel' else runner.http.client.IncompleteRead if case=='broken' else ValueError):
                        download()
                    self.assertEqual(list(Path(root).iterdir()),[])
                    progress.assert_not_called()
                self.assertEqual(open_media.call_args.kwargs['referer'],resolved['referer'])

    def test_joys_media_http2_headers_and_invalid_responses(self):
        from unittest.mock import MagicMock
        import threading
        resolved={'url':'https://first.vstor.top/video.mp4','quality':'720','referer':'https://joysporn.com/view/9416'}
        for headers,expected in [
            (b'200\r\ncontent-type: video/mp4\r\ncontent-length: 6',None),
            (b'200\r\ncOnTeNt-TyPe: application/octet-stream\r\ncontent-length: 7','download_incomplete'),
            (b'206\r\ncontent-type: video/mp4\r\ncontent-range: bytes 1-6/7','download_incomplete'),
            (b'200\r\ncontent-type: text/html','source_not_video'),
            (b'200\r\ncontent-type: application/octet-stream','source_not_video'),
            (b'206\r\ncontent-type: video/mp4','download_incomplete'),
            (b'200\r\nContent-Type: video/mp4\r\ncontent-type: text/html','source_not_video'),
            (b'403\r\ncontent-type: text/html','source_http_403')]:
            process=MagicMock();process.stdout=io.BytesIO(b'HTTP/2 '+headers+b'\r\n\r\n'+(b'<html>denied' if headers.endswith(b'octet-stream') else b'abcdef'))
            process.poll.return_value=0;process.wait.return_value=0
            with self.subTest(headers=headers), TemporaryDirectory() as root,patch.object(runner,'resolve_custom_media_source',return_value=resolved),patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner,'_public_media_route',return_value='first.vstor.top:443:1.1.1.1'),patch.object(runner.subprocess,'Popen',return_value=process):
                progress=MagicMock()
                def download():
                    return runner.download_custom_media_source('JoysPorn',resolved['referer'],'720',root,threading.Event(),progress)
                if expected:
                    with self.assertRaises(Exception) as caught:download()
                    self.assertEqual(runner.custom_download_failure(caught.exception),expected)
                    self.assertEqual(list(Path(root).iterdir()),[])
                else:
                    self.assertEqual(download().read_bytes(),b'abcdef')
                    progress.assert_called_with(6,6,0,'bytes')
                self.assertTrue(process.stdout.closed)

    def test_reference_curl_rejects_private_redirect_before_spawning_another_process(self):
        from unittest.mock import MagicMock
        process=MagicMock();process.stdout=io.BytesIO(b'HTTP/1.1 302 Found\r\nLocation: https://private.vstor.top/video.mp4\r\n\r\n');process.poll.return_value=0
        with patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner,'_public_media_route',side_effect=['first.vstor.top:443:1.1.1.1',ValueError('Media requires a publicly routable address')]),patch.object(runner.subprocess,'Popen',return_value=process) as launch:
            with self.assertRaisesRegex(ValueError,'publicly routable'):
                runner._reference_media_open('JoysPorn','https://first.vstor.top/video.mp4',timeout=30)
            launch.assert_called_once()
            self.assertTrue(process.stdout.closed)

    def test_reference_curl_failure_never_looks_like_successful_eof(self):
        from unittest.mock import MagicMock
        for code,error in [(28,TimeoutError),(18,runner.http.client.IncompleteRead)]:
            process=MagicMock();process.stdout=io.BytesIO(b'');process.wait.return_value=code
            with self.assertRaises(error):runner._CurlMediaResponse(process,'fixture',{}).read1(100)

    def test_rotating_cdn_pins_public_addresses_and_revalidates_redirects(self):
        from curl_cffi import CurlOpt
        url='https://new-edge.media-distribution.com/v/1080.mp4?sig=sample'
        for provider in runner.CUSTOM_SOURCE_SITES:
            self.assertEqual(runner.custom_source_url(provider,url,kind='media'),url)
            with self.assertRaises(ValueError):runner.custom_source_url(provider,url,kind='detail')
        def dns(*addresses):return [(0,0,0,'',(ip,443)) for ip in addresses]
        with patch.object(runner.socket,'getaddrinfo',side_effect=[dns('1.1.1.1'),dns('127.0.0.1')]),patch('curl_cffi.requests.Session') as factory:
            session=factory.return_value
            response=session.get.return_value
            response.status_code=302
            response.headers={'Location':'https://second.media-distribution.com/next.mp4'}
            with self.assertRaisesRegex(ValueError,'publicly routable'):
                runner._hq_open(url,kind='media',timeout=8)
            self.assertEqual(factory.call_args.kwargs['curl_options'][CurlOpt.RESOLVE],['new-edge.media-distribution.com:443:1.1.1.1'])
            session.get.assert_called_once()
            self.assertFalse(session.get.call_args.kwargs['allow_redirects'])
            session.close.assert_called_once()
        for ip in ['169.254.169.254','10.0.0.1','100.64.0.1','::1','::ffff:127.0.0.1','fc00::1','64:ff9b::a00:1','224.1.1.1']:
            with patch.object(runner.socket,'getaddrinfo',return_value=dns('1.1.1.1',ip)),self.assertRaises(ValueError):
                runner._public_media_route(url)

    def test_hq_only_retries_transient_catalog_failures(self):
        url='https://hqporner.com/'
        for code,attempts in [(403,1),(404,1),(429,1),(503,4)]:
            error=urllib.error.HTTPError(url,code,'unavailable',{},None)
            with patch.object(runner,'_hq_read_html',side_effect=error) as read,patch.object(runner.time,'sleep'),self.assertRaises(urllib.error.HTTPError):
                runner._hq_html(url)
            self.assertEqual(read.call_count,attempts)

    def test_progress_does_not_hold_download_and_fences_failure(self):
        for fail in (False,True):
            with self.subTest(fail=fail),TemporaryDirectory() as root:
                worker=runner.Worker('https://flow.example.test','fixture',root)
                cancel=runner.threading.Event()
                advanced=runner.threading.Event()
                job={'source_url':'https://rexporn.pro/watch/123','quality':'highest'}
                seen=[]
                def checkpoint(*args,**kw):
                    if 'bytes' not in kw:return
                    seen.append(kw['bytes'])
                    self.assertTrue(advanced.wait(2))
                    if fail:raise runner.RemoteError(409,'claim_lost')
                def stream(provider,url,quality,folder,cancel,progress,**kwargs):
                    progress(1,10,0,'bytes')
                    progress(10,10,0,'bytes')
                    advanced.set()
                    return folder/'sample.mp4'
                worker.checkpoint=checkpoint
                with patch.object(runner,'download_custom_media_source',side_effect=stream):
                    if fail:
                        with self.assertRaises(runner.RemoteError):worker.download(job,Path(root),cancel)
                        self.assertTrue(cancel.is_set())
                    else:
                        worker.download(job,Path(root),cancel)
                        self.assertEqual(seen,[1,10])
                    self.assertEqual((Path(root)/'download-complete.json').exists(),not fail)

    def test_hq_catalog_reuses_session_but_releases_responses_and_expires(self):
        with patch('curl_cffi.requests.Session') as factory:
            session=factory.return_value
            response=session.get.return_value
            response.status_code=200
            response.url='https://hqporner.com/'
            for _ in range(2):
                with runner._hq_open(response.url):pass
            factory.assert_called_once()
            self.assertEqual(response.close.call_count,2)
            session.close.assert_not_called()
            runner._SOURCE_HTTP.state['last_used']-=31
            runner.close_source_http(idle_only=True)
            session.close.assert_not_called()
            with runner._hq_open(response.url):pass
            factory.assert_called_once()
            runner._SOURCE_HTTP.state['last_used']-=3601
            runner.close_source_http(idle_only=True)
            session.close.assert_called_once()

    def setUp(self):
        runner.close_source_browser()
        runner._SOURCE_BROWSER.profiles={}

    def tearDown(self):
        runner.close_source_browser()
        runner._SOURCE_BROWSER.profiles={}

    def test_browser_driver_recovery_terminates_only_its_owned_process_tree(self):
        import subprocess,sys
        from types import SimpleNamespace
        first=subprocess.Popen([sys.executable,'-I','-c','import time; time.sleep(30)'])
        sibling=subprocess.Popen([sys.executable,'-I','-c','import time; time.sleep(30)'])
        manager=SimpleNamespace(_client=SimpleNamespace(_transport=SimpleNamespace(_proc=first)))
        try:
            driver=runner._source_driver_process(manager)
            self.assertEqual(driver.pid,first.pid)
            runner._stop_source_driver(driver);first.wait(timeout=5)
            self.assertIsNone(sibling.poll())
            manager._client._transport._proc=SimpleNamespace(pid=os.getpid())
            with self.assertRaises(ValueError):runner._source_driver_process(manager)
        finally:
            for process in (first,sibling):
                try:
                    owned=runner._source_driver_process(SimpleNamespace(_client=SimpleNamespace(_transport=SimpleNamespace(_proc=process))))
                    if owned:runner._stop_source_driver(owned)
                    process.wait(timeout=5)
                except (ProcessLookupError,subprocess.TimeoutExpired):pass

    def test_local_visible_browser_waits_for_operator_without_remote_control(self):
        from unittest.mock import MagicMock
        page=MagicMock();worker=MagicMock()
        worker.deadline=runner.time.monotonic()+600
        worker.stop.is_set.return_value=False
        page.is_closed.return_value=False
        page.title.side_effect=['Just a moment...', 'Just a moment...', 'Ready']
        page.content.side_effect=['Checking your browser','Checking your browser','<main>Ready</main>']
        page.locator.return_value.count.side_effect=[0,0,1,1]
        with patch.object(runner.sys,'platform','win32'),patch.object(runner,'LOCAL_VISIBLE_CHROME',True),patch.object(runner._VERIFICATION,'worker',worker,create=True):
            self.assertFalse(runner._source_browser_launch_options(1000)['headless'])
            self.assertTrue(runner._manual_source_verification(page,'LocalFixture','main'))
            page.title.side_effect=None;page.title.return_value='Just a moment...'
            page.content.side_effect=None;page.content.return_value='Checking your browser'
            page.locator.return_value.count.side_effect=None
            worker.stop.is_set.return_value=True
            with self.assertRaises(runner.StopWork):runner._manual_source_verification(page,'LocalFixture','main')
        worker.api.assert_not_called()
        page.mouse.click.assert_not_called();page.screenshot.assert_not_called()
        page.reload.assert_not_called();page.goto.assert_not_called()

    def test_remote_headed_browser_requires_private_display_and_local_windows_stays_hidden(self):
        with TemporaryDirectory() as root:
            authority=Path(root)/'authority';authority.write_bytes(b'fixture')
            environment={'FLOW_BROWSER_VIRTUAL_DISPLAY':'1','DISPLAY':':99','XAUTHORITY':str(authority)}
            with patch.dict(runner.os.environ,environment),patch.object(runner.sys,'platform','win32'):
                self.assertTrue(runner._source_browser_launch_options(1000)['headless'])
            with patch.dict(runner.os.environ,environment),patch.object(runner.sys,'platform','linux'):
                self.assertFalse(runner._source_browser_launch_options(1000)['headless'])
                runner.os.environ['DISPLAY']=''
                with self.assertRaises(ValueError):runner._source_browser_launch_options(1000)
                runner.os.environ['DISPLAY']='remote.example:99'
                with self.assertRaises(ValueError):runner._source_browser_launch_options(1000)
                runner.os.environ['DISPLAY']=':99';runner.os.environ['XAUTHORITY']=str(authority)+'-missing'
                with self.assertRaises(ValueError):runner._source_browser_launch_options(1000)
            with patch.dict(runner.os.environ,{'FLOW_BROWSER_VIRTUAL_DISPLAY':'0'}),patch.object(runner.sys,'platform','linux'):
                self.assertTrue(runner._source_browser_launch_options(1000)['headless'])

    def test_browser_session_is_reused_and_resets_on_site_switch_and_idle(self):
        import types,sys
        from unittest.mock import MagicMock
        manager=MagicMock();playwright=manager.__enter__.return_value
        browser=playwright.chromium.launch.return_value;browser.is_connected.return_value=True
        module=types.SimpleNamespace(sync_playwright=lambda:manager)
        with patch.dict(sys.modules,{'playwright.sync_api':module}):
            with runner._source_browser('JOSPorn',1000) as first:first_page=first['page']
            with runner._source_browser('JOSPorn',1000) as second:self.assertIs(second['page'],first_page)
            playwright.chromium.launch.assert_called_once();browser.close.assert_not_called()
            with runner._source_browser('JoysPorn',1000):pass
            self.assertEqual(playwright.chromium.launch.call_count,2);self.assertEqual(browser.close.call_count,1)
            runner._SOURCE_BROWSER.state['last_used']=runner.time.monotonic()-31
            runner.close_source_browser(idle_only=True)
            self.assertEqual(browser.close.call_count,2);self.assertIsNone(runner._SOURCE_BROWSER.state)

    def test_reference_browser_sites_use_rendered_catalog_when_runtime_is_available(self):
        page=runner.BeautifulSoup('<title>Source catalog</title><h1>Source catalog</h1>','html.parser') if hasattr(runner,'BeautifulSoup') else self._source_soup()
        for provider in ['JoysPorn','RexPorn','FullPorn']:
            with patch.object(runner,'custom_playwright_available',return_value=True),patch.object(runner,'_custom_rendered_html',return_value=page) as rendered,patch.object(runner,'public_html') as direct:
                result=runner._custom_fetch_html(provider,runner.CUSTOM_SOURCE_SITES[provider]['root'])
            self.assertIs(result,page);rendered.assert_called_once();direct.assert_not_called()

    @staticmethod
    def _source_soup():
        from bs4 import BeautifulSoup
        return BeautifulSoup('<title>Source catalog</title><h1>Source catalog</h1>','html.parser')

    def test_all_custom_streams_use_source_root_referer_and_public_client_header(self):
        paths={'JoysPorn':'/view/123','RexPorn':'/watch/123',
               'FullPorn':'/videos/123/fixture','JOSPorn':'/videos/123-fixture'}
        for provider,path in paths.items():
            detail=runner.CUSTOM_SOURCE_SITES[provider]['root'].rstrip('/')+path
            with patch.object(runner,'_reference_media_open') as opened:
                runner._curl_media_open(provider,'fixture',referer=detail,timeout=9)
            opened.assert_called_once_with(provider,'fixture',referer=detail,timeout=9,deadline=None,cancel_check=None)

    def test_video_headers_accept_equivalent_duplicates_but_reject_html_and_partial_ranges(self):
        self.assertEqual(runner._source_media_type({'Content-Type':'video/mp4, application/octet-stream'}),'video/mp4')
        self.assertEqual(runner._source_media_length({'Content-Length':'6, 6'}),6)
        self.assertEqual(runner._source_media_length({'Content-Length':'6','Content-Range':'bytes 0-5/6'}),6)
        for value in ['', 'text/html', 'video/mp4, text/html']:
            with self.assertRaisesRegex(ValueError,'not a video'):runner._source_media_type({'Content-Type':value})
        for value in ['6, 7','-1','6x',',6']:
            with self.assertRaisesRegex(ValueError,'size headers'):runner._source_media_length({'Content-Length':value})
        for value in ['bytes 1-5/6','bytes 0-0/6','bytes 0-5/*']:
            with self.assertRaisesRegex(ValueError,'incomplete byte range'):runner._source_media_length({'Content-Range':value})

    def test_joy_popular_and_rated_use_native_feed_routes(self):
        self.assertEqual(runner._custom_base('JoysPorn','feed:popular','')[0],'https://joysporn.com/apapu/')
        self.assertEqual(runner._custom_base('JoysPorn','feed:top-rated','')[0],'https://joysporn.com/viewsing/')

    def test_source_resolution_waits_for_visible_control_before_classifying_initial_status(self):
        import types,sys
        from unittest.mock import MagicMock
        manager=MagicMock();playwright=manager.__enter__.return_value
        browser=playwright.chromium.launch.return_value
        page=browser.new_context.return_value.new_page.return_value
        page.goto.return_value.status=403
        page.title.return_value='Public source detail'
        page.content.return_value='<h1>Public source detail</h1><button id="dlink">Download</button>'
        page.locator.return_value.first.count.return_value=1
        page.locator.return_value.first.is_visible.return_value=True
        fake=types.ModuleType('playwright.sync_api');fake.sync_playwright=lambda:manager
        with patch.dict(sys.modules,{'playwright.sync_api':fake}),patch.object(runner,'custom_playwright_available',return_value=True),patch.object(runner,'_source_choice',return_value={'quality':'720','url':'fixture'}) as choice:
            result=runner._playwright_provider_source('JoysPorn','https://joysporn.com/view/9416',quality='720')
        self.assertEqual(result['quality'],'720');choice.assert_called_once()
        page.locator.return_value.first.wait_for.assert_called_once()

    def test_hq_transport_applies_reference_public_request_headers(self):
        with patch.object(runner,'_curl_source_open') as opened:
            runner._hq_open('https://hqporner.com/')
        self.assertEqual(opened.call_args.kwargs['referer'],'https://hqporner.com/')
        self.assertIn('Chrome/93.0.4577.63',opened.call_args.kwargs['headers']['User-Agent'])

    def test_jos_waits_for_normal_navigation_after_initial_non_success(self):
        import types,sys
        from unittest.mock import MagicMock
        class BrowserTimeout(Exception):pass
        manager=MagicMock();playwright=manager.__enter__.return_value
        browser=playwright.chromium.launch.return_value
        page=browser.new_context.return_value.new_page.return_value
        page.goto.return_value.status=503
        page.url='https://josporn.club/'
        page.content.return_value='<aside id="leftcategories"><a href="/amateur/">Amateur</a></aside>'
        module=types.SimpleNamespace(sync_playwright=lambda:manager,TimeoutError=BrowserTimeout)
        with patch.dict(sys.modules,{'playwright.sync_api':module}),patch.object(runner,'custom_playwright_available',return_value=True):
            soup=runner._jos_rendered_html('https://josporn.club/')
        self.assertEqual(playwright.chromium.launch.call_args.kwargs['channel'],'chrome')
        page.locator.return_value.first.wait_for.assert_called_once()
        self.assertIsNotNone(soup.select_one('#leftcategories a'))
        browser.close.assert_not_called()
        runner.close_source_browser();browser.close.assert_called_once()

    def test_hq_home_is_the_root_and_does_not_load_the_category_directory(self):
        from bs4 import BeautifulSoup
        with patch.object(runner,'_custom_fetch_html',return_value=BeautifulSoup('<a href="/hdporn/12-test.html">Test</a>','html.parser')) as fetch:
            runner.custom_browse_listing({'provider':'HQPorner','category':'feed:latest','page':1})
        self.assertEqual(fetch.call_count,1)
        self.assertEqual(fetch.call_args.args,('HQPorner','https://hqporner.com/'))

    def test_jos_shares_home_between_categories_and_listing(self):
        import types,sys
        from unittest.mock import MagicMock
        manager=MagicMock()
        page=manager.__enter__.return_value.chromium.launch.return_value.new_context.return_value.new_page.return_value
        page.goto.return_value.status=200
        page.url='https://josporn.club/'
        page.content.return_value='<aside id="leftcategories"><a href="/sample/">Sample</a></aside><a href="/videos/12-title"><img alt="Test"></a>'
        module=types.SimpleNamespace(sync_playwright=lambda:manager,TimeoutError=TimeoutError)
        with patch.dict(sys.modules,{'playwright.sync_api':module}),patch.object(runner,'custom_playwright_available',return_value=True):
            try:
                first=runner._jos_rendered_html(page.url)
                first.select_one('aside').decompose()
                second=runner._jos_rendered_html(page.url)
                self.assertIsNotNone(second.select_one('aside'))
                self.assertEqual(page.goto.call_count,1)
                runner._SOURCE_BROWSER.state['home']=(0,'',page.url)
                runner._jos_rendered_html(page.url)
                self.assertEqual(page.goto.call_count,2)
            finally:runner.close_source_browser()

    def test_one_transient_get_retry_without_replaying_denials_or_search_forms(self):
        for status,form,expected in [(503,None,2),(403,None,1),(429,None,1),(503,{'story':'test'},1)]:
            err=urllib.error.HTTPError('https://josporn.club/',status,'fixture',{},None)
            with patch.object(runner,'_custom_fetch_once',side_effect=err) as once,patch.object(runner.time,'sleep'):
                with self.assertRaises(urllib.error.HTTPError):
                    runner._custom_fetch_html('JOSPorn',err.url,form=form)
                self.assertEqual(once.call_count,expected)

    def test_browse_diagnostics_preserve_status_without_private_error_text(self):
        secret='DO_NOT_PRINT_PRIVATE_URL_OR_TOKEN'
        err=urllib.error.HTTPError('https://private.test/'+secret,403,secret,{},None)
        self.assertEqual(runner.source_browse_failure(err),'The source website returned HTTP 403.')
        self.assertNotIn(secret,runner.source_browse_failure(ValueError(secret)))
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            with patch.object(runner,'browse_listing',side_effect=err),patch.object(worker,'api') as api,redirect_stderr(io.StringIO()) as logs:
                worker.browse({'id':'fixture','provider':'HQPorner','claimToken':'c'*43})
            self.assertEqual(api.call_args.args[1]['error'],'The source website returned HTTP 403.')
            self.assertNotIn(secret,logs.getvalue())

    def test_stopping_browse_does_not_publish_a_source_failure(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            with patch.object(runner,'browse_listing',side_effect=runner.StopWork()),patch.object(worker,'api') as api:
                worker.browse({'id':'fixture','provider':'JOSPorn','claimToken':'c'*43})
            api.assert_not_called()

if __name__ == '__main__':
    unittest.main()
