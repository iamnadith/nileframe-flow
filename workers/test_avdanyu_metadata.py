import copy
import unittest
import importlib.util
import io
import urllib.error
from pathlib import Path
from tempfile import TemporaryDirectory
from contextlib import ExitStack,redirect_stderr
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('flow_avdanyu',Path(__file__).with_name('flow-worker.py'));runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)

def parse_avdanyu(code,identity,html,source_url,status=200):
    return runner.avdanyu_metadata(code,identity,html=html,source_url=source_url,status=status)

CODE = 'AUDIT-001'
CID = '1audit00001'
URL = 'https://avdanyuwiki.com/?s=' + CID
PRODUCT = '\u54c1\u756a'
MALE = '\u51fa\u6f14AV\u7537\u512a'
FEMALE = '\u51fa\u6f14\u5973\u512a'

def identity():
    proof = {'provider': 'libredmm', 'referenceCode': CODE, 'sourceUrl': 'https://www.libredmm.com/api/v1/movies/' + CODE, 'fetchedAt': '2026-01-01T00:00:00Z'}
    return {'provider': 'libredmm', 'referenceCode': CODE, 'provenance': {'referenceCode': proof},
            'projectData': {'contentId': CID, 'preferredProduct': {'contentId': CID, 'sourceUrl': 'https://video.dmm.co.jp/av/content/?id=' + CID}}}

def article(cid=CID, male='Credit One, Credit Two', female='Credit Three'):
    return '<article><h2>Fixture title</h2><div class="entry-content"><p>' + PRODUCT + '\uff1a' + cid + '<br>' + MALE + '\uff1a' + male + '<br>' + FEMALE + '\uff1a' + female + '</p></div></article>'

class StrictAVDanyu(unittest.TestCase):
    def parse(self, html, **kwargs):
        return parse_avdanyu(CODE, kwargs.pop('identity', identity()), html, kwargs.pop('url', URL), **kwargs)

    def test_exact_article_all_male_and_female_rows(self):
        result = self.parse('<main>' + article() + '</main>')
        self.assertEqual(result['patch']['performers'], ['Credit One', 'Credit Two', 'Credit Three'])
        self.assertEqual([e['gender'] for e in result['projectData']['entities']], ['male', 'male', 'female'])
        self.assertEqual(result['provenance']['performers']['sourceUrl'], URL)

    def test_native_names_and_repeated_credit_rows(self):
        page = article(male='\u592a\u90ce \u6b21\u90ce', female='\u82b1\u5b50')
        page = page.replace('</p>', '<br>' + MALE + ':\u592a\u90ce,\u4e09\u90ce</p>')
        result = self.parse(page)
        self.assertEqual(result['patch']['performers'], ['\u592a\u90ce', '\u6b21\u90ce', '\u82b1\u5b50', '\u4e09\u90ce'])

    def test_other_articles_and_sidebar_are_not_credits(self):
        page = '<aside>' + article(male='Sidebar Person') + '</aside><main>' + article('other00001', male='Wrong Release') + article() + '<div class="recommendations">' + article(male='Recommended Person') + '</div></main>'
        self.assertEqual(self.parse(page)['patch']['performers'], ['Credit One', 'Credit Two', 'Credit Three'])

    def test_related_nodes_inside_main_article_are_not_credits(self):
        page = article().replace('</div></article>', '<div class="related"><p>' + MALE + ':Wrong Credit</p></div></div></article>')
        self.assertNotIn('Wrong Credit', self.parse(page)['patch']['performers'])

    def test_nested_article_cannot_supply_main_product_or_credits(self):
        page = article().replace('</div></article>', article('other00001', male='Nested Person') + '</div></article>')
        self.assertEqual(self.parse(page)['patch']['performers'], ['Credit One', 'Credit Two', 'Credit Three'])
        for page in ['<article><div class="entry-content">' + article() + '</div></article>', '<article>' + article() + '</article>']:
            with self.assertRaises(ValueError): self.parse(page)

    def test_wrong_identity_and_prefix_suffix_guesses_are_rejected(self):
        for cid in ['audit00001', '01audit00001', '1audit001', 'other00001']:
            with self.subTest(cid=cid), self.assertRaises(ValueError): self.parse(article(cid))

    def test_multiple_exact_articles_and_conflicting_identity_rows_reject(self):
        for page in [article() + article(), article().replace('</p>', '<br>' + PRODUCT + ':different00001</p>')]:
            with self.assertRaises(ValueError): self.parse(page)

    def test_no_main_credit_row_and_unlabelled_names_reject(self):
        for page in ['<main>' + PRODUCT + ':' + CID + '<p>' + MALE + ':Credit One</p></main>', '<article><p>' + PRODUCT + ':' + CID + '</p><p>Credit One</p></article>']:
            with self.assertRaises(ValueError): self.parse(page)

    def test_challenge_or_failed_status_is_not_metadata(self):
        with self.assertRaises(ValueError): self.parse(article(), status=403)
        for token in ['challenge-platform', 'cf-chl-x', 'captcha', 'Just a moment', 'age verification']:
            with self.assertRaises(ValueError): self.parse('<title>' + token + '</title>' + article())

    def test_only_known_https_and_exact_search_binding(self):
        for url in ['http://avdanyuwiki.com/?s=' + CID, 'https://avdanyuwiki.com.evil.test/?s=' + CID, 'https://u:p@avdanyuwiki.com/?s=' + CID, 'https://avdanyuwiki.com:444/?s=' + CID, URL + '#x', URL + '&other=x', URL + '&other=', URL + '&s=', 'https://avdanyuwiki.com/?s=other']:
            with self.subTest(url=url), self.assertRaises(ValueError): self.parse(article(), url=url)

    def test_identity_must_be_previously_verified_and_exact(self):
        for change in ['reference', 'provider', 'preferred', 'product', 'proof', 'date']:
            value = identity()
            if change == 'reference': value['referenceCode'] = 'WRONG-001'
            elif change == 'provider': value['provider'] = 'unknown'
            elif change == 'preferred': value['projectData']['preferredProduct']['contentId'] = 'other'
            elif change == 'product': value['projectData']['preferredProduct']['sourceUrl'] = 'https://video.dmm.co.jp/av/content/?id=other'
            elif change == 'proof': value['provenance']['referenceCode']['sourceUrl'] = 'https://www.libredmm.com/api/v1/movies/WRONG-001'
            elif change == 'date': value['provenance']['referenceCode']['fetchedAt'] = '2999-01-01T00:00:00Z'
            with self.subTest(change=change), self.assertRaises(ValueError): self.parse(article(), identity=value)

    def test_verified_r18_identity_supported_without_reconstructing_cid(self):
        value = identity(); value['provider'] = 'r18dev'
        value['provenance']['referenceCode'].update(provider='r18dev', sourceUrl='https://r18.dev/videos/vod/movies/detail/-/combined=' + CID + '/json')
        del value['projectData']['preferredProduct']
        self.assertEqual(self.parse(article(), identity=value)['projectData']['contentId'], CID)

    def test_1024_credit_bound_does_not_silently_truncate(self):
        accepted = article(male=','.join('Credit' + str(n) for n in range(1023)), female='Last Credit')
        self.assertEqual(len(self.parse(accepted)['projectData']['entities']), 1024)
        with self.assertRaises(ValueError): self.parse(article(male=','.join('Credit' + str(n) for n in range(1024)), female='Last Credit'))

    def test_release_scoped_credit_ids_not_claimed_as_global_person_ids(self):
        result = self.parse(article())
        self.assertTrue(all(e['identityType'] == 'release-credit' and e['sourceId'].startswith('credit:' + CID + ':') for e in result['projectData']['entities']))

    def test_oversized_html_and_article_count_fail_closed(self):
        for page in [article() + 'a' * 2_000_000, article() + '<article></article>' * 100]:
            with self.assertRaises(ValueError): self.parse(page)

    def test_malformed_labels_still_reject_the_page(self):
        for value in ['name:unknown', 'A' * 81, 'Credit\x01Name']:
            with self.subTest(value=value), self.assertRaises(ValueError): self.parse(article(male=value))

    def test_known_men_survive_anonymous_female_marker_with_source_evidence(self):
        result=self.parse(article(male='Credit One,Credit Two',female='\u7d20\u4eba'))
        self.assertEqual(result['patch']['performers'],['Credit One','Credit Two'])
        self.assertEqual([row['name'] for row in result['projectData']['entities']],['Credit One','Credit Two'])
        unidentified=result['projectData']['unidentifiedCastCredits']
        self.assertEqual(unidentified,[{'gender':'female','marker':'\u7d20\u4eba','provenance':result['provenance']['performers']}])
        merged=runner.english_metadata(CODE,[result])
        self.assertEqual(merged['patch']['performers'],['Credit One','Credit Two'])
        self.assertEqual(merged['projectData']['unidentifiedCastCredits'],unidentified)
        self.assertEqual(merged['projectData']['providerData']['avdanyu']['unidentifiedCastCredits'],unidentified)
        self.assertTrue(merged['projectData']['castSummary']['needsIdentityReview'])
        self.assertEqual(merged['projectData']['castSummary']['count'],2)

    def test_marker_within_named_row_is_evidence_and_never_an_entity(self):
        for marker in ['unknown','N/A','-','\u4e0d\u660e','\u306a\u3057','\u7121\u3057','\u7d20\u4eba']:
            with self.subTest(marker=marker):
                result=self.parse(article(male='Credit One,'+marker+',Credit Two',female='Credit Three'))
                self.assertEqual(result['patch']['performers'],['Credit One','Credit Two','Credit Three'])
                self.assertEqual(result['projectData']['unidentifiedCastCredits'][0]['marker'],marker)
                self.assertEqual(result['projectData']['unidentifiedCastCredits'][0]['gender'],'male')
                self.assertNotIn(marker,[row['name'] for row in result['projectData']['entities']])

    def test_all_unidentified_rows_return_no_named_candidate(self):
        with self.assertRaisesRegex(ValueError,'No explicit performer credits'):
            self.parse(article(male='unknown',female='\u7d20\u4eba'))

    def test_anonymous_markers_share_the_credit_bound(self):
        result=self.parse(article(male='Credit One',female=','.join(['\u7d20\u4eba']*1023)))
        self.assertEqual(len(result['projectData']['unidentifiedCastCredits']),1023)
        with self.assertRaisesRegex(ValueError,'Credit limit exceeded'):
            self.parse(article(male='Credit One',female=','.join(['\u7d20\u4eba']*1024)))


def content_identity():
    return {'provider':'r18dev','referenceCode':CODE,'contentId':CID,'sourceUrl':'https://r18.dev/videos/vod/movies/detail/-/combined='+CID+'/json','fetchedAt':'2026-01-01T00:00:00Z'}

class ProductionAVDanyu(unittest.TestCase):
    def test_minimal_identity_is_validated_before_network_and_no_guessed_ids(self):
        with patch.object(runner,'public_html',return_value=article()) as fetch:
            result=runner.avdanyu_metadata(CODE,content_identity=content_identity())
        self.assertEqual(result['provider'],'avdanyu');self.assertEqual(fetch.call_args.args[0],URL)
        self.assertEqual(fetch.call_args.kwargs['allowed_hosts'],{'avdanyuwiki.com','www.avdanyuwiki.com'})
        self.assertEqual(fetch.call_args.kwargs['timeout'],8)
        for change in [{'provider':'libredmm'},{'referenceCode':'OTHER-001'},{'contentId':'audit00001'},{'sourceUrl':'https://r18.dev.evil.test/videos/vod/movies/detail/-/combined='+CID+'/json'},{'fetchedAt':'2999-01-01T00:00:00Z'},{'fetchedAt':None},{'fetchedAt':123},{'fetchedAt':'2026-01-01T00:00:00'},{'fetchedAt':'invalid'},{'extra':True}]:
            with self.subTest(change=change),patch.object(runner,'public_html') as fetch:
                with self.assertRaises(ValueError):runner.avdanyu_metadata(CODE,content_identity={**content_identity(),**change})
                fetch.assert_not_called()

    def test_identity_urls_require_exact_https_combined_product_without_decorations(self):
        valid=content_identity()['sourceUrl']
        for source in [valid.replace('https:', 'http:'),valid.replace('r18.dev','user:password@r18.dev'),valid.replace('r18.dev','r18.dev:444'),valid+'?x=1',valid+'#x',valid+'/',valid.replace('/json','/json/other'),valid.replace(CID,'other'),valid.replace('combined=','cid=')]:
            with self.subTest(source=source),patch.object(runner,'public_html') as fetch:
                with self.assertRaises(ValueError):runner.avdanyu_metadata(CODE,content_identity={**content_identity(),'sourceUrl':source})
                fetch.assert_not_called()

    def test_final_redirect_url_is_validated_and_recorded(self):
        from bs4 import BeautifulSoup
        final='https://avdanyuwiki.com/exact-product/'
        for address in [final,'https://other.example.test/exact-product/','https://avdanyuwiki.com/?s=other']:
            page=BeautifulSoup(article(),'html.parser');page._flow_source_url=address
            with self.subTest(address=address),patch.object(runner,'public_html',return_value=page):
                if address!=final:
                    with self.assertRaises(ValueError):runner.avdanyu_metadata(CODE,content_identity=content_identity())
                else:
                    result=runner.avdanyu_metadata(CODE,content_identity=content_identity())
                    self.assertEqual(result['provenance']['performers']['sourceUrl'],final)
                    self.assertTrue(all(row['sourceUrl']==final for row in result['projectData']['entities']))
    def test_scope_fetches_only_bound_credit_source_and_generic_name_resolution(self):
        native='\u592a\u90ce'
        with TemporaryDirectory() as root,ExitStack() as stack:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            for name in ['libredmm_metadata','r18dev_metadata','jav321_metadata','english_catalog_metadata','avchecker_metadata','javtrailers_metadata','javlibrary_metadata','javdb_with_hints','javbus_metadata','javguru_metadata','metadata_text_candidates']:
                stack.enter_context(patch.object(runner,name,side_effect=AssertionError('Unrelated catalog or text source')))
            fetch=stack.enter_context(patch.object(runner,'public_html',return_value=article(male=native,female='Credit Three')))
            stack.enter_context(patch.object(runner,'releaseindex_performer',side_effect=ValueError('No match')))
            resolve=stack.enter_context(patch.object(runner,'wikidata_performer',return_value={'provider':'wikidata','status':'verified','originalName':native,'name':'Verified Person','sourceId':'Q123','sourceUrl':'https://www.wikidata.org/wiki/Q123','fetchedAt':'2026-01-01T00:00:00Z'}))
            stack.enter_context(patch.object(runner,'translate_source_text',side_effect=AssertionError('Names must not be machine guessed')))
            report=stack.enter_context(patch.object(worker,'api',return_value={'accepted':1,'autoApproved':True}));stack.enter_context(redirect_stderr(io.StringIO()))
            worker.lookup_metadata({'id':'fixture','referenceCode':CODE,'claimToken':'x'*43,'lookupProviders':['avdanyu'],'contentIdentity':content_identity(),'sourceUrl':'https://unrelated.example.test/no-fetch','textHints':[{'value':'Must not translate'}]})
            self.assertEqual(fetch.call_count,1);resolve.assert_called_once_with(native)
            self.assertTrue(fetch.call_args.args[0].startswith('https://avdanyuwiki.com/'))
            candidate=report.call_args.args[1]['candidates'][0]
            self.assertEqual(candidate['provider'],'avdanyu')
            self.assertEqual(set(candidate['patch']),{'referenceCode','performers'})
            self.assertTrue(all(row['provider']=='avdanyu' for row in candidate['provenance'].values()))
            self.assertEqual(len(candidate['projectData']['cast']),2)
            self.assertIn('Verified Person',candidate['patch']['performers'])
            self.assertEqual(candidate['provenance']['performers']['provider'],'avdanyu')
    def test_403_is_single_terminal_provider_warning_and_never_a_candidate(self):
        with TemporaryDirectory() as root,patch.object(runner,'public_html',side_effect=urllib.error.HTTPError(URL,403,'Forbidden',{},None)) as fetch,redirect_stderr(io.StringIO()):
            worker=runner.Worker('https://flow.example.test','fixture',root)
            with patch.object(worker,'api',return_value={'accepted':0}) as report:
                worker.lookup_metadata({'id':'fixture','referenceCode':CODE,'claimToken':'x'*43,'lookupProviders':['avdanyu'],'contentIdentity':content_identity()})
            self.assertEqual(fetch.call_count,1);self.assertEqual(report.call_args.args[1]['candidates'],[])
            self.assertEqual(report.call_args.args[1]['errors'],[{'provider':'avdanyu','error':'Provider request failed (HTTP 403).'}])
    def test_missing_bound_identity_causes_no_network_access(self):
        with TemporaryDirectory() as root,patch.object(runner,'public_html') as fetch,redirect_stderr(io.StringIO()):
            worker=runner.Worker('https://flow.example.test','fixture',root)
            with patch.object(worker,'api',return_value={'accepted':0}) as report:
                worker.lookup_metadata({'id':'fixture','referenceCode':CODE,'claimToken':'x'*43,'lookupProviders':['avdanyu']})
            fetch.assert_not_called();self.assertEqual(report.call_args.args[1]['candidates'],[])
    def test_existing_candidate_identity_selection_is_exact(self):
        self.assertIsNone(runner.avdanyu_identity_candidate(CODE,[]))
        bad=identity();bad['projectData']['preferredProduct']['contentId']='other'
        good=identity();self.assertIs(runner.avdanyu_identity_candidate(CODE,[bad,good]),good)

    def test_full_lookup_uses_fresh_provider_identity_and_keeps_normal_wrapper(self):
        with TemporaryDirectory() as root,ExitStack() as stack:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            verified=identity()
            stack.enter_context(patch.object(runner,'libredmm_metadata',return_value=verified))
            for name in ['r18dev_metadata','jav321_metadata','english_catalog_metadata','avchecker_metadata','javtrailers_metadata','javlibrary_metadata','javdb_with_hints','javbus_metadata','javguru_metadata']:
                stack.enter_context(patch.object(runner,name,side_effect=ValueError('No fixture result')))
            fetch=stack.enter_context(patch.object(runner,'public_html',return_value=article()))
            report=stack.enter_context(patch.object(worker,'api',return_value={'accepted':1}))
            stack.enter_context(redirect_stderr(io.StringIO()))
            worker.lookup_metadata({'id':'fixture','referenceCode':CODE,'claimToken':'x'*43})
            fetch.assert_called_once()
            self.assertEqual(fetch.call_args.args[0],URL)
            result=report.call_args.args[1]['candidates'][0]
            self.assertEqual(result['provider'],'multi-source')
            self.assertEqual(result['provenance']['performers']['provider'],'avdanyu')

if __name__ == '__main__': unittest.main(verbosity=2)
