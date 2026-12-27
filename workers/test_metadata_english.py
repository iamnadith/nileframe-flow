"""Offline coverage for English source identity, translation and HTTP bounds."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import urllib.parse

spec=importlib.util.spec_from_file_location('english_runner',Path(__file__).with_name('flow-worker.py'))
runner=importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

class WikidataIdentity(unittest.TestCase):
    native='\u590f\u82bd\u6dbc'
    def fixture(self, identifier='Q11430122'):
        def claim(value):return [{'mainsnak':{'datavalue':{'value':value}}}]
        entity={'id':identifier,'labels':{'en':{'value':'Ryo Natsume'},'ja':{'value':self.native}},'claims':{'P31':claim({'id':'Q5'}),'P106':claim({'id':'Q1079215'}),'P1559':claim({'language':'ja','text':self.native})}}
        return {'entities':{identifier:entity}}
    def test_exact_native_adult_identity(self):
        result=runner.wikidata_performer(self.native,{'search':[{'id':'Q11430122'}]},{'Q11430122':self.fixture()})
        self.assertEqual(result['name'],'Ryo Natsume');self.assertEqual(result['provider'],'wikidata')
    def test_ambiguous_or_incomplete_search_rejected(self):
        for search in [{'search':[]},{'search':[{'id':'Q1'}],'search-continue':1},{'search':[{'id':'Q1'}]*6}]:
            with self.assertRaises(ValueError):runner.wikidata_performer(self.native,search,{})
        with self.assertRaises(ValueError):runner.wikidata_performer(self.native,{'search':[{'id':'Q1'},{'id':'Q2'}]},{'Q1':self.fixture('Q1'),'Q2':self.fixture('Q2')})
    def test_homonym_nonadult_and_wrong_native_rejected(self):
        for prop in ['P31','P106']:
            fixture=self.fixture();fixture['entities']['Q11430122']['claims'][prop]=[]
            with self.assertRaises(ValueError):runner.wikidata_performer(self.native,{'search':[{'id':'Q11430122'}]},{'Q11430122':fixture})
        with self.assertRaises(ValueError):runner.wikidata_performer('\u5225\u540d',{'search':[{'id':'Q11430122'}]},{'Q11430122':self.fixture()})
    def test_fallback_and_no_sixteen_name_cutoff(self):
        names=['\u4f8b'+str(index) for index in range(20)]
        candidate={'projectData':{'entities':[{'kind':'performer','name':name} for name in names]}}
        def resolved(name):return {'provider':'wikidata','originalName':name,'name':'Verified Actor','status':'verified'}
        with patch.object(runner,'releaseindex_performer',side_effect=ValueError('Unavailable')),patch.object(runner,'wikidata_performer',side_effect=resolved) as lookup:
            runner.enrich_cast_profiles([candidate])
        self.assertEqual(lookup.call_count,20)
        self.assertEqual(sum(item['status']=='verified' for item in candidate['projectData']['performerLookups']),20)
    def test_continuation_skips_resolved_and_only_reuses_current_credits(self):
        native=self.native;candidate={'projectData':{'entities':[{'kind':'performer','name':native},{'kind':'performer','name':'\u5225\u540d'}]}}
        proof={'provider':'wikidata','status':'verified','originalName':native,'name':'Ryo Natsume'}
        runner.reuse_identity_hints([candidate],[proof,{**proof,'originalName':'Uncredited person'}])
        with patch.object(runner,'releaseindex_performer',return_value={**proof,'originalName':'\u5225\u540d'}) as lookup:runner.enrich_cast_profiles([candidate])
        lookup.assert_called_once_with('\u5225\u540d')
        self.assertEqual(len(candidate['projectData']['performerLookups']),2)

    def test_verified_bilingual_credit_does_not_consume_lookup_budget(self):
        candidate={'projectData':{'entities':[{'kind':'performer','provider':'r18dev','name':'Known Name','originalName':self.native},{'kind':'performer','provider':'javdb','name':self.native},{'kind':'performer','provider':'javdb','name':'\u5225\u540d'}]}}
        with patch.object(runner,'releaseindex_performer',return_value={'status':'verified','originalName':'\u5225\u540d','name':'Another Name'}) as lookup:runner.enrich_cast_profiles([candidate])
        lookup.assert_called_once_with('\u5225\u540d')

    def test_budget_exhaustion_is_visible(self):
        candidate={'projectData':{'entities':[{'kind':'performer','name':self.native}]}}
        token=runner._metadata_deadline.set(0)
        try:runner.enrich_cast_profiles([candidate])
        finally:runner._metadata_deadline.reset(token)
        self.assertEqual(candidate['projectData']['performerLookups'][0]['status'],'deferred')

class CatalogIdentity(unittest.TestCase):
    def test_redacted_english_title_never_beats_complete_published_title(self):
        def item(provider,title):
            proof={'provider':provider,'referenceCode':'ABC-001','sourceUrl':'https://r18.dev/example','fetchedAt':'2026-12-25T00:00:00Z'}
            return {'provider':provider,'referenceCode':'ABC-001','patch':{'referenceCode':'ABC-001','title':title},'provenance':{'referenceCode':proof,'title':proof},'projectData':{'englishTitleVerified':True,'original':{'title':'\u539f\u984c'}}}
        result=runner.english_metadata('ABC-001',[item('r18dev','Masked S******** title'),item('javtrailers','Complete source title')])
        self.assertEqual(result['patch']['title'],'Complete source title')
        result=runner.english_metadata('ABC-001',[item('r18dev','Masked S******** title')])
        self.assertNotIn('title',result['patch'])

    def test_multiple_search_hits_require_one_exact_profile_and_complete_checks(self):
        from bs4 import BeautifulSoup
        listing='<a href="/performer/first">First</a><a href="/performer/second">Second</a>'
        def profile(name,native):
            return BeautifulSoup('<h1 class="person-hero-name">'+name+'</h1><p class="person-aliases"><span class="aliases-label">Also credited as:</span>'+native+'</p>','html.parser')
        with patch.object(runner,'public_html',side_effect=[profile('Unrelated','別名'),profile('English Name','例名')]) as fetch:
            result=runner.releaseindex_performer('例名',listing)
        self.assertEqual(result['name'],'English Name');self.assertEqual(result['sourceId'],'/performer/second');self.assertEqual(fetch.call_count,2)
        with patch.object(runner,'public_html',side_effect=[profile('First','例名'),profile('Second','例名')]),self.assertRaises(ValueError):
            runner.releaseindex_performer('例名',listing)
        with patch.object(runner,'public_html',side_effect=[profile('English Name','例名'),TimeoutError('Fixture unavailable')]),self.assertRaises(TimeoutError):
            runner.releaseindex_performer('例名',listing)
        with patch.object(runner,'public_html') as fetch,self.assertRaises(ValueError):
            runner.releaseindex_performer('例名',''.join('<a href="/performer/person-'+str(i)+'">Person</a>' for i in range(6)))
        fetch.assert_not_called()

    def test_additional_native_male_credit_gets_profile_name_without_replacing_lead(self):
        profile={'provider':'releaseindex','sourceId':'/performer/english-actor','sourceUrl':'https://releaseindex.app/performer/english-actor','name':'English Actor','originalName':'男優','aliases':['男優'],'status':'verified','fetchedAt':'2026-12-24T00:00:00Z'}
        proof={'provider':'javdb','referenceCode':'ABC-001','sourceUrl':'https://javdb.com/v/example','fetchedAt':'2026-12-24T00:00:00Z'}
        record={'provider':'javdb','referenceCode':'ABC-001','patch':{'title':'A source title','performers':['English Lead','男優']},'provenance':{field:proof for field in ['title','performers']},'projectData':{'entities':[{'kind':'performer','provider':'javdb','sourceId':'lead','name':'English Lead','aliases':[]},{'kind':'performer','provider':'javdb','sourceId':'male','name':'男優','originalName':'男優','aliases':[]}]}}
        with patch.object(runner,'releaseindex_performer',return_value=profile) as lookup:runner.enrich_cast_profiles([record]);lookup.assert_called_once_with('男優')
        result=runner.english_metadata('ABC-001',[record]);self.assertEqual(result['patch']['performers'],['English Lead','English Actor'])
        actor=result['projectData']['cast'][1];self.assertEqual(actor['nameProvenance']['sourceUrl'],profile['sourceUrl']);self.assertIn('男優',actor['originalNames'])

    def test_all_gender_profile_search_requires_exact_native_alias(self):
        listing='<a href="mailto:help@example.test">Help</a><a href="/performer/example-name">Example Name</a>'
        profile='<h1 class="person-hero-name">Example Name</h1><p class="person-aliases"><span class="aliases-label">Also credited as:</span>Other Alias, 例名</p>'
        result=runner.releaseindex_performer('例名',listing,profile)
        self.assertEqual(result['name'],'Example Name');self.assertEqual(result['originalName'],'例名')
        with self.assertRaises(ValueError):runner.releaseindex_performer('別人',listing,profile)
        with self.assertRaises(ValueError):runner.releaseindex_performer('例名',listing+'<a href="/performer/other">Other</a>',profile)
        with self.assertRaises(ValueError):runner.releaseindex_performer('例名',listing.replace('/performer/example-name','https://evil.example/performer/example-name'),profile)

    JDB='''<div class="entry-content"><p><b>DVD ID:</b> ABC-001</p>
      <p><b>Title:</b> A source English title</p><p><b>Idol(s)/Actress(es):</b>
      <a href="/idols/example-name/">Example Name</a></p><p><b>Genre(s):</b>
      <a href="/genres/drama/">Drama</a></p></div>'''
    MOST='''<h1 class="page-header">ABC-001</h1><div class="card-block">
      <h2 class="card-title">ABC-001</h2><h2 class="card-title">A source English title</h2>
      <a href="/star/example/">Example Name</a></div><div class="card-block">
      <h2 class="card-title">OTHER-002</h2><a href="/star/other/">Other Actor</a></div>
      <script type="application/ld+json">{"description":"Promotional text"}</script>'''

    def test_catalogs_read_explicit_titles_not_promotional_descriptions(self):
        for provider,html in [('javdatabase',self.JDB),('javmost',self.MOST)]:
            with self.subTest(provider=provider):
                result=runner.english_catalog_metadata('ABC-001',provider,html)
                self.assertEqual(result['patch']['title'],'A source English title')
                self.assertEqual(result['patch']['performers'],['Example Name'])
                self.assertNotIn('semanticDescription',result['patch'])

    def test_wrong_or_duplicate_release_is_rejected(self):
        for html in [self.JDB.replace('ABC-001','OTHER-002'),self.JDB.replace('</div>','<p><b>DVD ID:</b> ABC-001</p></div>')]:
            with self.assertRaises(ValueError):runner.english_catalog_metadata('ABC-001','javdatabase',html)
        with self.assertRaises(ValueError):runner.english_catalog_metadata('ABC-001','javmost',self.MOST.replace('ABC-001','OTHER-002'))

    def test_untrusted_credit_links_are_not_collected(self):
        result=runner.english_catalog_metadata('ABC-001','javdatabase',self.JDB.replace('/idols/example-name/','https://evil.example/idols/example/'))
        self.assertNotIn('performers',result['patch'])

    def test_profile_requires_matching_heading_and_explicit_native_identity(self):
        credit={'sourceUrl':'https://www.javdatabase.com/idols/example-name/','name':'Example Name'}
        html='<h1 class="idol-name">Example Name - JAV Profile</h1><div class="entry-content"><p><b>JP:</b> 例名 <b>Alt:</b> Other Name<br><b>Height:</b> 160</p></div>'
        result=runner.javdatabase_performer(credit,html)
        self.assertEqual(result['originalName'],'例名');self.assertEqual(result['aliases'],['Other Name'])
        with self.assertRaises(ValueError):runner.javdatabase_performer(credit,html.replace('Example Name -','Wrong Name -'))
        with self.assertRaises(ValueError):runner.javdatabase_performer({**credit,'sourceUrl':'https://evil.example/idols/example-name/'},html)

    def test_nullable_r18_identifier_requires_exact_verified_product_chain(self):
        identity={'provider':'libredmm','referenceCode':'ABC-001','provenance':{'referenceCode':{'sourceUrl':'https://www.libredmm.com/movies/ABC-001'}},'projectData':{'contentId':'abc00001','preferredProduct':{'contentId':'abc00001','sourceUrl':'https://video.dmm.co.jp/av/content/?id=abc00001'}}}
        detail={'content_id':'abc00001','dvd_id':None,'title_en':'A source title','title_ja':'作品'}
        result=runner.r18dev_metadata('ABC-001',detail=detail,identity=identity)
        self.assertEqual(result['referenceCode'],'ABC-001')
        with self.assertRaises(ValueError):runner.r18dev_metadata('ABC-001',{'content_id':'abc00001'},detail)
        for change in [{'content_id':'other'},{'dvd_id':'OTHER-002'}]:
            with self.assertRaises(ValueError):runner.r18dev_metadata('ABC-001',detail={**detail,**change},identity=identity)

class EnglishTranslation(unittest.TestCase):
    def setUp(self):runner._translation_cache.clear()

    def test_unmatched_source_credit_needs_review_and_genre_overflow_is_retained(self):
        proof={'provider':'r18dev','referenceCode':'ABC-001','sourceUrl':'https://r18.dev/videos/vod/movies/detail/-/combined=abc00001/json','fetchedAt':'2026-12-24T00:00:00Z'}
        first={'provider':'r18dev','referenceCode':'ABC-001','patch':{'title':'Source title','performers':['Example Name'],'tags':['Genre '+str(i) for i in range(24)]},'provenance':{field:proof for field in ['title','performers','tags']},'projectData':{'entities':[{'kind':'performer','provider':'r18dev','sourceId':'1','name':'Example Name','originalName':'例名','aliases':[]}]}}
        otherproof={**proof,'provider':'javmost','sourceUrl':'https://www.javmost.ws/ABC-001/'}
        second={'provider':'javmost','referenceCode':'ABC-001','patch':{'performers':['Unknown Spelling'],'tags':['Additional Genre']},'provenance':{field:otherproof for field in ['performers','tags']},'projectData':{'entities':[{'kind':'performer','provider':'javmost','sourceId':'unknown','name':'Unknown Spelling','identityEvidence':'source-credit','aliases':[]}]}}
        result=runner.english_metadata('ABC-001',[first,second]);data=result['projectData']
        self.assertCountEqual(result['patch']['performers'],['Example Name','Unknown Spelling']);self.assertTrue(data['castSummary']['needsIdentityReview'])
        self.assertEqual(data['unresolvedCastCredits'][0]['name'],'Unknown Spelling')
        self.assertEqual(len(result['patch']['tags']),24);self.assertEqual(len(data['genres']),25)
        self.assertEqual(data['unsyncedTags'],['Additional Genre'])

    def test_published_title_is_preferred_to_declared_machine_title(self):
        proof={'provider':'r18dev','referenceCode':'ABC-001','sourceUrl':'https://r18.dev/videos/vod/movies/detail/-/combined=abc00001/json','fetchedAt':'2026-12-24T00:00:00Z'}
        first={'provider':'r18dev','referenceCode':'ABC-001','patch':{'title':'Machine source title'},'provenance':{'title':proof},'projectData':{'titleTranslationStatus':'declared-machine','englishTitleUsable':True}}
        second={'provider':'javdatabase','referenceCode':'ABC-001','patch':{'title':'Published source title'},'provenance':{'title':{**proof,'provider':'javdatabase','sourceUrl':'https://www.javdatabase.com/movies/abc-001/'}},'projectData':{'englishTitleSource':'source-published'}}
        self.assertEqual(runner.english_metadata('ABC-001',[first,second])['patch']['title'],'Published source title')

    def test_utf8_chunks_and_verified_names_are_preserved_and_cached_per_asset_code(self):
        calls=[]
        def response(url,**kwargs):
            text=urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)['q'][0];calls.append(text)
            self.assertLessEqual(len(text.encode('utf-8')),450)
            token='NFPROTECTEDNAME0000'
            return {'responseStatus':200,'responseData':{'translatedText':'English summary '+(token if token in text else '')}}
        source='例名。'+'これは説明です。'*55
        cast=[{'englishAvailable':True,'name':'Example Name','originalNames':['例名'],'aliases':[]}]
        with patch.object(runner,'public_html',side_effect=response):
            first=runner.translate_source_text('ABC-001',source,cast)
            self.assertIn('Example Name',first['text']);self.assertFalse(first['reviewed'])
            count=len(calls);self.assertGreater(count,1)
            self.assertEqual(runner.translate_source_text('ABC-001',source,cast),first);self.assertEqual(len(calls),count)
            runner.translate_source_text('OTHER-002',source,cast);self.assertGreater(len(calls),count)

    def test_quota_native_output_and_changed_names_are_rejected(self):
        cast=[{'englishAvailable':True,'name':'Example Name','originalNames':['例名'],'aliases':[]}]
        for response in [{'responseStatus':429},{'responseStatus':200,'quotaFinished':True},
                         {'responseStatus':200,'responseData':{'translatedText':'日本語'}},
                         {'responseStatus':200,'responseData':{'translatedText':'Changed actor name'}}]:
            with self.subTest(response=response),patch.object(runner,'public_html',return_value=response):
                with self.assertRaises(ValueError):runner.translate_source_text('ABC-001','例名の説明',cast)

    def test_translation_is_only_for_real_missing_source_fields(self):
        proof={'provider':'libredmm','referenceCode':'ABC-001','sourceUrl':'https://www.libredmm.com/movies/ABC-001','fetchedAt':'2026-12-24T00:00:00Z'}
        record={'provider':'libredmm','referenceCode':'ABC-001','patch':{'title':'Actual source title'},'provenance':{'title':proof,'referenceCode':proof},'projectData':{'original':{'title':'作品','semanticDescription':'実際の説明'}}}
        with patch.object(runner,'translate_source_text',return_value={'text':'An English synopsis.','engine':'fixture','reviewed':False}) as translate:
            result=runner.english_metadata('ABC-001',[record],translate_missing=True)
            self.assertEqual(result['patch']['title'],'Actual source title');self.assertEqual(result['patch']['semanticDescription'],'An English synopsis.')
            translate.assert_called_once();self.assertEqual(translate.call_args.args[1],'実際の説明')
            self.assertNotIn('caption',result['patch'])
        with patch.object(runner,'translate_source_text',side_effect=ValueError('quota')):
            result=runner.english_metadata('ABC-001',[record],translate_missing=True)
            self.assertNotIn('semanticDescription',result['patch']);self.assertEqual(result['projectData']['translationPending'],['semanticDescription'])

class CurlTransport(unittest.TestCase):
    def test_expired_shared_lookup_budget_performs_no_network_request(self):
        token=runner._metadata_deadline.set(runner.time.monotonic()-1)
        try:
            with patch.dict(os.environ,{'FLOW_METADATA_HTTP_CLIENT':'curl'}),patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner.subprocess,'run') as request:
                with self.assertRaises(TimeoutError):runner.public_html('https://example.test/a',allowed_hosts={'example.test'})
                request.assert_not_called()
        finally:runner._metadata_deadline.reset(token)

    def test_lookup_resets_budget_after_failure(self):
        worker=object.__new__(runner.Worker)
        with patch.object(worker,'_lookup_metadata',side_effect=ValueError('fixture')):
            with self.assertRaises(ValueError):worker.lookup_metadata({})
        self.assertIsNone(runner._metadata_deadline.get())

    def run_response(self,status=200,headers=b'',body=b'{"ok":true}',returncode=0):
        def run(args,**kwargs):
            self.assertNotIn('--insecure',args);self.assertNotIn('-k',args);self.assertNotIn('--location',args)
            self.assertFalse(kwargs.get('shell',False));self.assertIn('=https',args)
            Path(args[args.index('--output')+1]).write_bytes(body)
            Path(args[args.index('--dump-header')+1]).write_bytes(b'HTTP/2 '+str(status).encode()+b'\r\n'+headers+b'\r\n')
            return SimpleNamespace(returncode=returncode,stdout=str(status).encode())
        return run

    def test_bounded_json_and_trusted_redirect(self):
        with patch.dict(os.environ,{'FLOW_METADATA_HTTP_CLIENT':'curl'}),patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner.subprocess,'run',side_effect=self.run_response()):
            self.assertEqual(runner.public_html('https://example.test/a',allowed_hosts={'example.test'},as_json=True),{'ok':True})
        with patch.dict(os.environ,{'FLOW_METADATA_HTTP_CLIENT':'curl'}),patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner.subprocess,'run',side_effect=self.run_response(302,b'Location: https://evil.test/\r\n')) as fetch:
            with self.assertRaises(ValueError):runner.public_html('https://example.test/a',allowed_hosts={'example.test'})
            self.assertEqual(fetch.call_count,1)

    def test_timeout_size_and_http_failures_are_not_successful_metadata(self):
        for status,code,error in [(200,28,TimeoutError),(200,63,ValueError),(403,0,runner.urllib.error.HTTPError)]:
            with self.subTest(status=status,code=code),patch.dict(os.environ,{'FLOW_METADATA_HTTP_CLIENT':'curl'}),patch.object(runner.shutil,'which',return_value='curl'),patch.object(runner.subprocess,'run',side_effect=self.run_response(status,returncode=code)):
                with self.assertRaises(error):runner.public_html('https://example.test/a',allowed_hosts={'example.test'})

class LookupPhaseBudgets(unittest.TestCase):
    def test_optional_catalogs_and_profiles_leave_a_translation_window(self):
        from contextlib import ExitStack
        worker=object.__new__(runner.Worker)
        clock=[0];seen=[]
        worker.api=lambda *_args:{'autoApproved':True}
        def source(*_args,**_kwargs):
            seen.append(('source',runner._metadata_deadline.get()))
            clock[0]+=12
            return {'provider':'libredmm'}
        def profiles(_candidates):
            seen.append(('profiles',runner._metadata_deadline.get()))
            clock[0]=runner._metadata_deadline.get()
        def english(*_args,**_kwargs):
            seen.append(('translation',runner._metadata_deadline.get()-clock[0]))
            return {'patch':{},'projectData':{}}
        with ExitStack() as stack:
            stack.enter_context(patch.object(runner.time,'monotonic',side_effect=lambda:clock[0]))
            for method in ['libredmm_metadata','r18dev_metadata','english_catalog_metadata','avchecker_metadata','javtrailers_metadata','javlibrary_metadata','javdb_metadata','javbus_metadata','javguru_metadata']:
                stack.enter_context(patch.object(runner,method,side_effect=source))
            stack.enter_context(patch.object(runner,'enrich_cast_profiles',side_effect=profiles))
            stack.enter_context(patch.object(runner,'english_metadata',side_effect=english))
            stack.enter_context(patch.object(runner,'metadata_summary'))
            worker.lookup_metadata({'id':'fixture','referenceCode':'ABC-001','claimToken':'fixture'})
        self.assertEqual([value for phase,value in seen if phase=='source'],[135]*10)
        self.assertIn(('profiles',165),seen)
        self.assertIn(('translation',35),seen)
        self.assertIsNone(runner._metadata_deadline.get())

class ContentTagPolicy(unittest.TestCase):
    def test_exact_technical_and_retail_labels_only(self):
        excluded=['4K','４Ｋ','8K','Hi-Def','High Definition','HD','UHD','FHD','DVD','Blu-Ray','DOD','BOD','年代(DOD)','2000年代（DOD）','ハイビジョン','ブルーレイ','サンプル動画','Trailer','Bonus DVD','Exclusive Distribution','独占配信']
        for value in excluded:
            with self.subTest(value=value):self.assertIsNotNone(runner.non_content_tag_reason(value))
        genuine=['Drama','4P','Single Actress','Featured Actress','Exclusive','Mature Woman','Story HD Edition','DODGE','HDream','Couple','Compilation','VR','POV','Documentary','Bondage','Costume']
        for value in genuine:
            with self.subTest(value=value):self.assertIsNone(runner.non_content_tag_reason(value))

    def test_pipeline_preserves_content_and_excluded_source_evidence(self):
        proof={'provider':'javdb','referenceCode':'ABC-001','sourceUrl':'https://javdb.com/v/fixture','fetchedAt':'2026-12-24T00:00:00Z'}
        tags=['4K','Hi-Def','Exclusive Distribution','Drama','4P','Featured Actress']
        candidate={'provider':'javdb','referenceCode':'ABC-001','patch':{'title':'Actual title','tags':tags},'provenance':{'title':proof,'tags':proof,'referenceCode':proof},'projectData':{'original':{'title':'Actual title','tags':tags}}}
        result=runner.english_metadata('ABC-001',[candidate])
        self.assertEqual(result['patch']['tags'],['Drama','4P','Featured Actress'])
        self.assertEqual(candidate['projectData']['original']['tags'],tags)
        excluded=result['projectData']['excludedTags']
        self.assertCountEqual([x['value'] for x in excluded],['4K','Hi-Def','Exclusive Distribution'])
        self.assertTrue(all(x['provenance']==proof for x in excluded))

    def test_all_format_labels_cannot_leak_from_initial_selection(self):
        proof={'provider':'javdb','referenceCode':'ABC-001','sourceUrl':'https://javdb.com/v/fixture','fetchedAt':'2026-12-24T00:00:00Z'}
        c={'provider':'javdb','referenceCode':'ABC-001','patch':{'title':'Actual title','tags':['DOD','4K']},'provenance':{'title':proof,'tags':proof},'projectData':{'original':{'tags':['DOD','4K']}}}
        self.assertEqual(runner.english_metadata('ABC-001',[c])['patch']['tags'],[])

class StudioNameQuality(unittest.TestCase):
    def test_sentence_translations_and_one_letter_aliases_are_rejected(self):
        values=[
            "woman who has lost a man's affection or interest (as does a woman at the peak of her youth)",
            'amateur who works only for himself',
            '\u30b7\u30e5\u30ac\u30fc\u30ef\u30fc\u30af\u30b9\uff08T\uff09',
            '\u5236\u4f5c\u4f1a\u793e',
            None,
        ]
        for value in values:
            with self.subTest(value=value):self.assertEqual(runner.english_studio_name(value),'')

    def test_known_exact_alias_and_real_provider_names_are_preserved(self):
        self.assertEqual(runner.english_studio_name('\u8d64\u9762\u5973\u5b50'),'Red Face Girl')
        self.assertEqual(runner.english_studio_name('Attackers'),'Attackers')
        self.assertEqual(runner.english_studio_name('\u30de\u30c9\u30f3\u30ca(Madonna)'),'Madonna')

    def test_bad_studio_value_is_not_synced_and_original_is_retained(self):
        proof={'provider':'javdatabase','referenceCode':'ABC-001','sourceUrl':'https://www.javdatabase.com/movies/ABC-001/','fetchedAt':'2026-12-27T00:00:00Z'}
        native='\u72ec\u5360\u7d20\u4eba'
        bad='amateur who works only for himself'
        candidate={'provider':'javdatabase','referenceCode':'ABC-001','patch':{'title':'Verified Title','studio':bad},
                   'provenance':{'referenceCode':proof,'title':proof,'studio':proof},
                   'projectData':{'original':{'title':native,'studio':native}}}
        result=runner.english_metadata('ABC-001',[candidate])
        self.assertNotIn('studio',result['patch'])
        self.assertEqual(result['projectData']['original']['studio'],native)
        self.assertIn('studio',result['projectData']['presentation']['untranslatedFields'])
