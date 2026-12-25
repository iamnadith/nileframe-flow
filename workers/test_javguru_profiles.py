import copy
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('flow_javguru_profiles',Path(__file__).with_name('flow-worker.py'))
runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)
RELEASE='https://jav.guru/1093935/skmj-823-test-release/'
PEOPLE=[('futaba-sara','Futaba Sara','二羽紗愛','Ayano Sara'),
        ('kamisaka-tomoko','Kamisaka Tomoko','神坂朋子','Tomoko Kamisaka'),
        ('sato-meru','Sato Meru','佐藤愛瑠','Meru Sato'),
        ('yuzuki-ria','Yuzuki Ria','結月りあ','')]


def credit(person=PEOPLE[0]):
    slug,name,_,_=person
    return {'kind':'performer','provider':'javguru','sourceId':'/actress/'+slug+'/',
            'sourceUrl':'https://jav.guru/actress/'+slug+'/','name':name,'aliases':[]}


def profile(person=PEOPLE[0],release=RELEASE):
    _,name,native,alias=person
    return ('<div class="cp-info-col"><h1 class="profile-h1">'+name+'</h1>'
            '<div class="cp-alias-row"><strong>Alias:</strong> '+native+(', '+alias if alias else '')+'</div></div>'
            '<main id="main" class="site-main"><div class="row"><div class="column">'
            '<div class="inside-article"><div class="imgg"><a href="'+release+'">release</a>'
            '</div></div></div></div></main>')


def candidate(people=PEOPLE):
    return {'provider':'javguru','referenceCode':'SKMJ-823',
            'patch':{'referenceCode':'SKMJ-823','performers':[p[1] for p in people]},
            'provenance':{'performers':{'provider':'javguru','referenceCode':'SKMJ-823','sourceUrl':RELEASE,'fetchedAt':'2026-12-24T00:00:00Z'}},
            'projectData':{'entities':[credit(p) for p in people]}}


class JavguruProfiles(unittest.TestCase):
    def setUp(self):runner._catalog_profile_cache.clear()

    def test_actual_compact_four_credit_row_and_profile_identity(self):
        anchors=', '.join('<a href="'+credit(p)['sourceUrl']+'">'+p[1]+'</a>' for p in PEOPLE)
        html='<article class="inside-article"><h1 class="entry-title">SKMJ-823 Test release</h1><div class="infoleft"><ul><li>DVD ID: SKMJ-823</li><li class="w1"><strong>Actress:</strong> '+anchors+'</li></ul></div></article>'
        item=runner.javguru_metadata('SKMJ-823',html=html,source_url=RELEASE)
        pages={credit(p)['sourceUrl']:profile(p) for p in PEOPLE}
        from bs4 import BeautifulSoup
        with patch.object(runner,'public_html',side_effect=lambda url,**kwargs:BeautifulSoup(pages[url],'html.parser')) as fetch:
            runner.enrich_cast_profiles([item])
        self.assertEqual(fetch.call_count,4)
        entries=item['projectData']['entities'];self.assertEqual(len(entries),4)
        for entity,person in zip(entries,PEOPLE):
            self.assertEqual(entity['originalName'],person[2]);self.assertEqual(entity['name'],person[1])
            self.assertEqual(entity['identityEvidence'],'profile');self.assertIn(person[1],entity['aliases'])
            self.assertEqual(entity['nameProvenance']['sourceUrl'],entity['sourceUrl'])
        cast,_=runner.complete_cast([item],dict(enumerate(entries)),set())
        self.assertEqual(len(cast),4);self.assertTrue(all(p['identityVerified'] and p['englishAvailable'] for p in cast))

    def test_trusted_urls_are_checked_before_fetch(self):
        variants=['http://jav.guru/actress/futaba-sara/','https://jav.guru.evil.test/actress/futaba-sara/',
                  'https://user@jav.guru/actress/futaba-sara/','https://jav.guru:443/actress/futaba-sara/',
                  'https://jav.guru/actress/futaba-sara/?x=1','https://jav.guru/actress/futaba-sara/#x',
                  'https://jav.guru/tag/futaba-sara/']
        for url in variants:
            with self.subTest(url=url),patch.object(runner,'public_html') as fetch:
                value=credit();value['sourceUrl']=url
                with self.assertRaises(ValueError):runner.javguru_performer(value,RELEASE)
                fetch.assert_not_called()
        for release in ['https://evil.test/1093935/skmj-823-test-release/','https://jav.guru/?s=SKMJ-823','http://jav.guru/1093935/skmj-823-test-release/']:
            with self.assertRaises(ValueError):runner.javguru_performer(credit(),release,html=profile())

    def test_missing_native_wrong_name_or_multiple_profile_alias_blocks_fail(self):
        valid=profile()
        bad=[valid.replace('二羽紗愛','Sara'),valid.replace('Futaba Sara','Different Person'),
             valid.replace('</div></div><main','</div><div class="cp-alias-row"><strong>Alias:</strong> 別人</div></div><main'),
             valid.replace('Alias:','Other:')]
        for html in bad:
            with self.assertRaises(ValueError):runner.javguru_performer(credit(),RELEASE,html=html)

    def test_wrong_release_and_global_sidebar_backlink_do_not_prove_credit(self):
        wrong=profile(release='https://jav.guru/888/other-release/')
        sidebar='<aside><a href="'+RELEASE+'">release</a></aside>'
        for html in [wrong,wrong+sidebar,wrong.replace('</main>',sidebar+'</main>')]:
            with self.assertRaises(ValueError):runner.javguru_performer(credit(),RELEASE,html=html)

    def test_credit_must_match_exact_published_heading_or_alias_and_source_id(self):
        value=credit();value['name']='Sara Futaba'
        with self.assertRaises(ValueError):runner.javguru_performer(value,RELEASE,html=profile())
        value=credit();value['sourceId']='/actress/someone-else/'
        with self.assertRaises(ValueError):runner.javguru_performer(value,RELEASE,html=profile())
        value=credit();value['name']='Ayano Sara'
        self.assertEqual(runner.javguru_performer(value,RELEASE,html=profile())['name'],'Futaba Sara')

    def test_duplicate_credits_fetch_once_and_failure_preserves_unverified_entity(self):
        item=candidate(PEOPLE[:1]);item['projectData']['entities']*=2
        from bs4 import BeautifulSoup
        with patch.object(runner,'public_html',return_value=BeautifulSoup(profile(),'html.parser')) as fetch:
            runner.enrich_javguru_profiles([item]);self.assertEqual(fetch.call_count,1)
        runner._catalog_profile_cache.clear()
        item=candidate(PEOPLE[:1]);before=copy.deepcopy(item['projectData']['entities'])
        with patch.object(runner,'public_html',side_effect=OSError('unavailable')):runner.enrich_javguru_profiles([item])
        self.assertEqual(item['projectData']['entities'],before)

    def test_conflicting_native_aliases_across_profiles_are_not_verified(self):
        item=candidate(PEOPLE[:2])
        from bs4 import BeautifulSoup
        pages={credit(p)['sourceUrl']:profile(p).replace(p[2],'同一名') for p in PEOPLE[:2]}
        with patch.object(runner,'public_html',side_effect=lambda url,**kwargs:BeautifulSoup(pages[url],'html.parser')):runner.enrich_javguru_profiles([item])
        self.assertTrue(all('identityEvidence' not in e for e in item['projectData']['entities']))
        self.assertEqual({x['reason'] for x in item['projectData']['performerLookups']},{'conflicting_profile_aliases'})

    def test_budget_defers_and_over_limit_is_explicit(self):
        item=candidate(PEOPLE[:1]);token=runner._metadata_deadline.set(0)
        try:
            with patch.object(runner,'public_html') as fetch:runner.enrich_javguru_profiles([item]);fetch.assert_not_called()
        finally:runner._metadata_deadline.reset(token)
        self.assertEqual(item['projectData']['performerLookups'][0]['status'],'deferred')
        item=candidate(PEOPLE[:1]);item['projectData']['entities']=[{**credit(),'sourceUrl':'https://jav.guru/actress/person-'+str(i)+'/'} for i in range(1025)]
        with self.assertRaisesRegex(ValueError,'Credit limit'):runner.enrich_javguru_profiles([item])

    def test_all_1024_distinct_credits_are_processed_without_truncation(self):
        item=candidate(PEOPLE[:1]);entries=[]
        for i in range(1024):
            person={**credit(),'sourceId':'/actress/person-'+str(i)+'/',
                    'sourceUrl':'https://jav.guru/actress/person-'+str(i)+'/','name':'Person '+str(i)}
            entries.append(person)
        item['projectData']['entities']=entries
        def verified(entity,release):return {**entity,'originalName':'人'+entity['name'],'aliases':[entity['name']],
                                            'status':'verified','fetchedAt':'2026-12-24T00:00:00Z'}
        with patch.object(runner,'javguru_performer',side_effect=verified) as fetch:runner.enrich_javguru_profiles([item])
        self.assertEqual(fetch.call_count,1024);self.assertEqual(len(entries),1024)
        self.assertTrue(all(e.get('identityEvidence')=='profile' for e in entries))

    def test_redirected_profile_and_nested_sidebar_are_rejected(self):
        from bs4 import BeautifulSoup
        soup=BeautifulSoup(profile(),'html.parser');soup._flow_source_url='https://jav.guru/actress/someone-else/'
        with patch.object(runner,'public_html',return_value=soup):
            with self.assertRaises(ValueError):runner.javguru_performer(credit(),RELEASE)
        wrong=profile().replace('<div class="imgg">','<aside><div class="imgg">').replace('</div></div></div></div></main>','</div></aside></div></div></div></main>')
        with self.assertRaises(ValueError):runner.javguru_performer(credit(),RELEASE,html=wrong)


class LibreTargetIdentity(unittest.TestCase):
    def identity(self):return {'provider':'libredmm','referenceCode':'SKMJ-823','contentId':'h_1324skmj00823','sourceUrl':'https://www.libredmm.com/api/v1/movies/SKMJ-823','fetchedAt':'2026-12-24T00:00:00Z','productUrl':'https://video.dmm.co.jp/av/content/?id=h_1324skmj00823'}

    def test_strict_libre_target_is_retained_without_fabricated_r18_proof(self):
        identity=self.identity();self.assertEqual(runner._release_target('SKMJ-823',identity),identity)
        candidate={'provider':'libredmm','referenceCode':'SKMJ-823','provenance':{'referenceCode':{k:identity[k] for k in ['provider','referenceCode','sourceUrl','fetchedAt']}},'projectData':{'contentId':identity['contentId'],'preferredProduct':{'contentId':identity['contentId'],'sourceUrl':identity['productUrl']}}}
        cohort=runner.release_cohort('SKMJ-823',[candidate],identity,require_fresh_anchor=True)
        self.assertEqual(cohort['evidence']['status'],'verified');self.assertEqual(cohort['candidates'],[candidate])
        self.assertEqual(runner.release_cohort('SKMJ-823',[],identity,require_fresh_anchor=True)['evidence']['status'],'unavailable')

    def test_invalid_libre_target_fields_urls_and_product_ids_fail(self):
        variants=[('sourceUrl','https://www.libredmm.com/api/v1/movies/OTHER-123'),('productUrl','https://video.dmm.co.jp/av/content/?id=wrong'),('productUrl','https://video.dmm.co.jp/other/?id=h_1324skmj00823'),('productUrl','https://evil.test/av/content/?id=h_1324skmj00823'),('fetchedAt','2999-01-01T00:00:00Z')]
        for key,value in variants:
            item=self.identity();item[key]=value
            with self.assertRaises(ValueError):runner._release_target('SKMJ-823',item)
        item=self.identity();item['extra']=True
        with self.assertRaises(ValueError):runner._release_target('SKMJ-823',item)

    def test_avdanyu_accepts_real_libre_target_and_preserves_its_provenance(self):
        identity=self.identity()
        with patch.object(runner,'_parse_avdanyu_metadata',return_value={'ok':True}) as parse:
            self.assertEqual(runner.avdanyu_metadata('SKMJ-823',content_identity=identity,html=''),{'ok':True})
        full=parse.call_args.args[1]
        self.assertEqual(full['provider'],'libredmm');self.assertEqual(full['provenance']['referenceCode']['sourceUrl'],identity['sourceUrl'])
        self.assertEqual(full['projectData']['preferredProduct']['sourceUrl'],identity['productUrl'])


if __name__=='__main__':unittest.main()
