"""All-gender release-credit regression tests; no public network requests."""
import importlib.util
import io
from contextlib import ExitStack,redirect_stderr,redirect_stdout
from pathlib import Path
import unittest
from unittest.mock import patch,Mock

spec=importlib.util.spec_from_file_location('cast_runner',Path(__file__).with_name('flow-worker.py'))
runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)

class AllCast(unittest.TestCase):
    def test_parenthesized_credit_requires_exact_verified_profile_and_unique_source_id(self):
        credit={'kind':'performer','provider':'r18dev','sourceId':'1','name':'Stage Name (Profile Name)','originalName':'Native Credit','aliases':[]}
        profile={'kind':'performer','provider':'javdb','sourceId':'profile','name':'Profile Name','originalName':'Other Credit','aliases':[],'identityEvidence':'profile'}
        cast,ambiguous=runner.complete_cast([],{'credit':credit,'profile':profile},set())
        self.assertEqual(len(cast),1);self.assertFalse(ambiguous)
        unverified={k:v for k,v in profile.items() if k!='identityEvidence'}
        cast,_=runner.complete_cast([],{'credit':credit,'profile':unverified},set())
        self.assertEqual(len(cast),2)
        cast,_=runner.complete_cast([],{'credit':{**credit,'name':'Stage Name (Profile)'},'profile':profile},set())
        self.assertEqual(len(cast),2,'A substring is not profile proof')
        cast,ambiguous=runner.complete_cast([],{'credit':credit,'second':{**credit,'sourceId':'2'},'profile':profile},set())
        self.assertEqual(len(cast),3);self.assertTrue(ambiguous)

    def test_verified_profile_aliases_join_one_exact_source_identity(self):
        proof={'provider':'r18dev','referenceCode':'ABC-001','sourceUrl':'https://example.test/work','fetchedAt':'2026-12-24T00:00:00Z'}
        source={'provider':'r18dev','referenceCode':'ABC-001','patch':{'performers':['Credited Name']},'provenance':{'performers':proof},'projectData':{'entities':[{'kind':'performer','provider':'r18dev','sourceId':'101','name':'Credited Name','originalName':'Original Credit','aliases':[]}]}}
        other={'provider':'javdb','referenceCode':'ABC-001','patch':{'performers':['Alternate Credit']},'provenance':{'performers':{**proof,'provider':'javdb'}},'projectData':{'entities':[{'kind':'performer','provider':'javdb','sourceId':'actor-one','name':'Alternate Credit','originalName':'Alternate Credit','aliases':[]}],
          'performerLookups':[{'provider':'releaseindex','status':'verified','originalName':'Alternate Credit','name':'Profile Name','aliases':['Alias '+str(i) for i in range(40)]+['Credited Name'],'sourceId':'/performer/one','sourceUrl':'https://releaseindex.app/performer/one','fetchedAt':proof['fetchedAt']}]}}
        result=runner.english_metadata('ABC-001',[source,other])
        self.assertEqual(len(result['projectData']['cast']),1)
        self.assertEqual(len(result['patch']['performers']),1)
        self.assertIn('Profile Name',result['projectData']['cast'][0]['aliases'])
        self.assertTrue(all(len(entity.get('aliases',[]))<=30 for entity in result['projectData']['entities']))

    def test_verified_profile_aliases_cannot_merge_two_distinct_source_ids(self):
        entities={('performer','r18dev',str(i)):{'kind':'performer','provider':'r18dev','sourceId':str(i),'name':'Name '+str(i),'originalName':'Credit '+str(i),'aliases':[]} for i in [1,2]}
        entities[('performer','javdb','profile')]={'kind':'performer','provider':'javdb','sourceId':'profile','name':'Profile Name','originalName':'Other Credit','aliases':['Name 1','Name 2'],'identityEvidence':'profile'}
        cast,_=runner.complete_cast([],entities,set())
        self.assertEqual(len(cast),3)

    HTML='''<span class="avc-workhead__hinban">ABC-001</span><section class="avc-cast">
      <div class="avc-cast__col"><span class="avc-cast__label">女優</span><a class="avc-ptile" href="/actress/lead/"><span class="avc-star__n">88</span><span class="avc-name__base">女優名</span><span class="avc-ptile__meta">999作品</span></a></div>
      <div class="avc-cast__col"><span class="avc-cast__label">男優</span><a class="avc-ptile" href="/actor/support/"><span class="avc-name__base">男優名</span><span class="avc-name__alias">旧名</span></a></div></section>
      <aside><a class="avc-ptile" href="/actor/unrelated/"><span class="avc-name__base">Unrelated Actor</span></a></aside>'''

    def test_both_gender_columns_are_read_without_related_credits_or_counts(self):
        result=runner.avchecker_metadata('abc-001',self.HTML)
        self.assertEqual(result['patch']['performers'],['女優名','男優名'])
        self.assertEqual([p['gender'] for p in result['projectData']['entities']],['female','male'])
        self.assertEqual(result['projectData']['entities'][1]['aliases'],['旧名'])
        self.assertEqual(result['provenance']['performers']['sourceUrl'],'https://av-checker.com/work/abc-001/')

    def test_worker_dispatches_supplemental_lookup_and_reports_both_english_credits(self):
        record=runner.avchecker_metadata('ABC-001',self.HTML)
        worker=object.__new__(runner.Worker);worker.api=Mock(return_value={'autoApproved':True})
        def profile(native):
            name='English Lead' if native=='女優名' else 'English Actor'
            return {'provider':'releaseindex','status':'verified','name':name,'originalName':native,'sourceId':'/performer/'+name.replace(' ','-').lower(),'sourceUrl':'https://releaseindex.app/performer/example','fetchedAt':record['provenance']['performers']['fetchedAt']}
        with ExitStack() as stack:
            for method in ['libredmm_metadata','r18dev_metadata','english_catalog_metadata','javtrailers_metadata','javlibrary_metadata','javdb_metadata','javbus_metadata','javguru_metadata']:
                stack.enter_context(patch.object(runner,method,side_effect=ValueError('Offline fixture')))
            supplemental=stack.enter_context(patch.object(runner,'avchecker_metadata',return_value=record))
            stack.enter_context(patch.object(runner,'releaseindex_performer',side_effect=profile))
            stack.enter_context(redirect_stderr(io.StringIO()));stack.enter_context(redirect_stdout(io.StringIO()))
            worker.lookup_metadata({'id':'task','referenceCode':'ABC-001','claimToken':'c'*43})
        supplemental.assert_called_once_with('ABC-001')
        body=worker.api.call_args.args[1];self.assertEqual(body['claimToken'],'c'*43)
        self.assertEqual(body['candidates'][0]['patch']['performers'],['English Lead','English Actor'])
        self.assertEqual(body['candidates'][0]['provenance']['performers']['provider'],'avchecker')

    def test_wrong_duplicate_or_missing_identity_and_untrusted_credit_are_rejected(self):
        for html in [self.HTML.replace('ABC-001','OTHER-002'),self.HTML+'<span class="avc-workhead__hinban">ABC-001</span>',self.HTML.replace('avc-cast"','not-cast"'),self.HTML.replace('/actor/support/','https://evil.example/actor/support/')]:
            with self.subTest(html=html[:40]),self.assertRaises(ValueError):runner.avchecker_metadata('ABC-001',html)

    def test_other_cast_column_labels_do_not_hide_credited_performers(self):
        result=runner.avchecker_metadata('ABC-001',self.HTML.replace('男優</span>','出演者</span>'))
        self.assertEqual(result['patch']['performers'],['女優名','男優名'])
        self.assertEqual(result['projectData']['entities'][1]['gender'],'unspecified')

    def test_source_order_does_not_discard_a_supplemental_male_credit(self):
        supplement=runner.avchecker_metadata('ABC-001',self.HTML)
        proof={**supplement['provenance']['performers'],'provider':'r18dev','sourceUrl':'https://r18.dev/videos/vod/movies/detail/-/combined=abc00001/json'}
        lead={'provider':'r18dev','referenceCode':'ABC-001','patch':{'title':'Actual source title','performers':['English Lead']},'provenance':{'title':proof,'performers':proof},'projectData':{'entities':[{'provider':'r18dev','kind':'performer','sourceId':'1','name':'English Lead','originalName':'女優名','aliases':[]}]}}
        profiles=[{'provider':'releaseindex','name':english,'originalName':native,'aliases':[native],'sourceId':'/performer/'+slug,'sourceUrl':'https://releaseindex.app/performer/'+slug,'status':'verified','fetchedAt':proof['fetchedAt']} for english,native,slug in [('English Lead','女優名','lead'),('English Actor','男優名','actor')]]
        for records in [[lead,supplement],[supplement,lead]]:
            supplement['projectData']['performerLookups']=profiles
            result=runner.english_metadata('ABC-001',records)
            self.assertCountEqual(result['patch']['performers'],['English Lead','English Actor'])
            self.assertEqual(len(result['projectData']['cast']),2)
            self.assertEqual(result['projectData']['presentation']['formatVersion'],7)

    def test_english_lookup_failure_retains_unresolved_native_cast_for_review(self):
        record=runner.avchecker_metadata('ABC-001',self.HTML)
        with patch.object(runner,'releaseindex_performer',side_effect=ValueError('Unavailable')):runner.enrich_cast_profiles([record])
        result=runner.english_metadata('ABC-001',[record])
        self.assertEqual(len(result['projectData']['cast']),2)
        self.assertCountEqual(result['patch']['performers'],['女優名','男優名'])
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])

    def test_javdb_combines_explicit_female_male_and_generic_rows(self):
        head='<h2 class="title">A source title</h2><div class="movie-panel-info"><div class="panel-block"><strong>ID:</strong><span class="value">ABC-001</span></div>'
        for female,male in [('Actresses:','Male actors:'),('女優:','男優:'),('Actor(s):','男演员:')]:
            html=head+f'<div class="panel-block"><strong>{female}</strong><span class="value"><a href="/actors/lead">English Lead</a></span></div><div class="panel-block"><strong>{male}</strong><span class="value"><a href="/actors/male">English Actor</a><a href="/search">More actors</a><a href="https://evil.example/actors/outsider">Outsider</a></span></div></div>'
            with self.subTest(labels=(female,male)):
                result=runner.javdb_metadata('ABC-001',html)
                self.assertCountEqual(result['patch']['performers'],['English Lead','English Actor'])
                self.assertEqual(len(result['projectData']['entities']),2)

class EnsembleCast(unittest.TestCase):
    def av_html(self,count):
        groups=[]
        for label,path,parity in [('女優','actress',0),('男優','actor',1)]:
            names=''.join('<a class="avc-ptile" href="/'+path+'/person-'+str(i)+'/"><span class="avc-name__base">Person '+str(i)+'</span></a>' for i in range(count) if i%2==parity)
            groups.append('<div class="avc-cast__col"><span class="avc-cast__label">'+label+'</span>'+names+'</div>')
        return '<span class="avc-workhead__hinban">ABC-001</span><section class="avc-cast">'+''.join(groups)+'</section>'

    def test_mixed_gender_32_and_128_member_release_retains_every_credit(self):
        for count in (32,128):
            with self.subTest(count=count):
                source=runner.avchecker_metadata('ABC-001',self.av_html(count))
                result=runner.english_metadata('ABC-001',[source])
                self.assertCountEqual(result['patch']['performers'],['Person '+str(i) for i in range(count)])
                entities=source['projectData']['entities']
                self.assertEqual(sum(e['gender']=='female' for e in entities),count//2)
                self.assertEqual(sum(e['gender']=='male' for e in entities),count//2)
                self.assertEqual(result['projectData']['castSummary']['count'],count)

    def test_129_member_ensemble_retains_credit_evidence_without_partial_sync(self):
        source=runner.avchecker_metadata('ABC-001',self.av_html(129))
        result=runner.english_metadata('ABC-001',[source])
        self.assertEqual(len(result['projectData']['cast']),129)
        self.assertNotIn('performers',result['patch'])
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])

    def test_large_cross_provider_alias_graph_dedupes_ids_not_people(self):
        records=[]
        for provider,alias in [('libredmm',False),('r18dev',True)]:
            proof={'provider':provider,'referenceCode':'ABC-001','sourceUrl':'https://example.test/work','fetchedAt':'2026-12-24T00:00:00Z'}
            entities=[{'kind':'performer','provider':provider,'sourceId':str(i+1),'name':('Alias ' if alias else 'Person ')+str(i),'originalName':'Person '+str(i),'aliases':['Alias '+str(i)],'gender':'female' if i%2==0 else 'male'} for i in range(32)]
            records.append({'provider':provider,'referenceCode':'ABC-001','patch':{'performers':[e['name'] for e in entities]},'provenance':{'performers':proof},'projectData':{'original':{'performers':[e['name'] for e in entities]},'entities':entities}})
        result=runner.english_metadata('ABC-001',records)
        self.assertEqual(len(result['projectData']['cast']),32)
        self.assertEqual(len(result['patch']['performers']),32)
        self.assertTrue(all(len(person['sources'])==2 for person in result['projectData']['cast']))
        self.assertTrue(all(any(name.startswith('Alias ') for name in person['aliases']) for person in result['projectData']['cast']))

    def test_native_credit_in_large_ensemble_stays_in_originals_pending_english(self):
        source=runner.avchecker_metadata('ABC-001',self.av_html(32).replace('Person 31','未解決男優'))
        result=runner.english_metadata('ABC-001',[source])
        self.assertEqual(len(result['projectData']['cast']),32)
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])
        native=next(p for p in result['projectData']['cast'] if '未解決男優' in p['originalNames'])
        self.assertFalse(native['englishAvailable'])
        self.assertIn(native['name'],result['patch'].get('performers',[]))

    def test_native_name_variant_is_traced_and_used_as_panel_fallback(self):
        proof={'provider':'javdatabase','referenceCode':'ABC-001','sourceUrl':'https://www.javdatabase.com/movies/ABC-001/','fetchedAt':'2026-12-27T00:00:00Z'}
        name='山田花子'
        candidate={'provider':'javdatabase','referenceCode':'ABC-001','patch':{'performers':[name]},'provenance':{'performers':proof},
          'projectData':{'original':{'performers':[name]},'entities':[{'kind':'performer','provider':'javdatabase','sourceId':'performer-1','name':name,'originalName':name,'aliases':[]}]}}
        result=runner.english_metadata('ABC-001',[candidate]);person=result['projectData']['cast'][0]
        self.assertEqual(result['patch']['performers'],[name])
        self.assertFalse(person['englishAvailable'])
        self.assertIn('performers',result['projectData']['presentation']['untranslatedFields'])
        self.assertTrue(any(variant['value']==name and variant['language']=='und' and variant['script']=='Hani' for variant in person['nameVariants']))

    def test_two_distinct_ids_with_same_name_are_not_merged_in_large_cast(self):
        proof={'provider':'libredmm','referenceCode':'ABC-001','sourceUrl':'https://example.test/work','fetchedAt':'2026-12-24T00:00:00Z'}
        names=['Shared Name' if i<2 else 'Person '+str(i) for i in range(32)]
        entities=[{'kind':'performer','provider':'libredmm','sourceId':str(i+1),'name':name,'originalName':name,'aliases':[]} for i,name in enumerate(names)]
        record={'provider':'libredmm','referenceCode':'ABC-001','patch':{'performers':names},'provenance':{'performers':proof},'projectData':{'original':{'performers':names},'entities':entities}}
        result=runner.english_metadata('ABC-001',[record])
        self.assertEqual(len(result['projectData']['cast']),32)
        self.assertEqual(sum(p['name']=='Shared Name' for p in result['projectData']['cast']),2)
        self.assertTrue(result['projectData']['castSummary']['needsIdentityReview'])
        self.assertNotIn('performers',result['patch'])
