import importlib.util
import io
import unittest
from contextlib import ExitStack, redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('cohort_worker',Path(__file__).with_name('flow-worker.py'))
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
CODE='DSAM-030';CID='dsam00030';MAKER='\u72ec\u5360\u7d20\u4eba'


def anchor(cid=CID,date='2026-12-25'):
    return w.r18dev_metadata(CODE,lookup={'content_id':cid},detail={'dvd_id':CODE,'content_id':cid,'release_date':date,'maker_name_ja':MAKER,'actresses':[]})


def target():
    a=anchor();return {**a['provenance']['referenceCode'],'contentId':CID}


def source(provider='jav321',date='2013-01-28',maker='\u30b5\u30e0\u30e9\u30a4\u30dd\u30eb\u30ce',names=None,cid=None):
    names=names if names is not None else ['\u5927\u4e45\u4fdd\u3072\u3068\u307f','\u9ad8\u6708\u552f']
    url={'jav321':'https://www.jav321.com/video/dsam-30','javdb':'https://javdb.com/v/nKVV5a?locale=en','javtrailers':'https://javtrailers.com/video/'+str(cid)}[provider]
    proof={'provider':provider,'referenceCode':CODE,'sourceUrl':url,'fetchedAt':anchor()['provenance']['referenceCode']['fetchedAt']}
    raw={'referenceCode':CODE,'performers':names,**({'studio':maker} if maker else {})}
    data={'original':{'performers':names,**({'studio':maker} if maker else {})},'entities':[{'kind':'performer','provider':provider,'sourceId':'credit/'+CODE+'/'+str(i),'sourceUrl':url,'name':name,'originalName':name,'aliases':[]} for i,name in enumerate(names)]}
    if date:data['releaseDate']=date
    if cid:data['contentId']=cid
    return {'provider':provider,'referenceCode':CODE,'patch':raw,'provenance':{key:proof.copy() for key in raw},'projectData':data}


def libre(cid=CID):
    proof={'provider':'libredmm','referenceCode':CODE,'sourceUrl':'https://www.libredmm.com/api/v1/movies/'+CODE,'fetchedAt':anchor()['provenance']['referenceCode']['fetchedAt']}
    return {'provider':'libredmm','referenceCode':CODE,'patch':{'referenceCode':CODE},'provenance':{'referenceCode':proof},'projectData':{'contentId':cid,'preferredProduct':{'contentId':cid,'sourceUrl':'https://video.dmm.co.jp/av/content/?id='+cid}}}


class ReleaseCohort(unittest.TestCase):
    def test_single_letter_release_keeps_exact_distributor_proof_across_refreshes(self):
        item=libre('fixture00001')
        code='C-3005'
        item['referenceCode']=item['patch']['referenceCode']=code
        proof=item['provenance']['referenceCode']
        proof.update(referenceCode=code,sourceUrl='https://www.libredmm.com/api/v1/movies/'+code)
        identity={**proof,'contentId':'fixture00001','productUrl':item['projectData']['preferredProduct']['sourceUrl']}
        self.assertEqual(w.release_cohort(code,[item],identity,require_fresh_anchor=True)['evidence']['status'],'verified')
        with self.assertRaises(ValueError):
            w._release_target('C-3006',identity)

    def test_saved_dsam_collision_held_without_selected_product(self):
        # Compact facts from the saved DSAM-030 graph, not source-title heuristics.
        result=w.english_metadata(CODE,[anchor(),source()])
        self.assertEqual(result['patch'],{'referenceCode':CODE})
        self.assertTrue(result['projectData']['release_identity_conflict'])
        self.assertNotIn('cast',result['projectData'])
        self.assertEqual(len(result['projectData']['releaseCohort']['conflicts']),2)

    def test_selected_product_excludes_old_cast_tags_text_and_provenance(self):
        old=source();old['patch'].update(tags=['Wrong Tag'],semanticDescription='Other source description.')
        proof=old['provenance']['referenceCode'];old['provenance'].update(tags=proof,semanticDescription=proof)
        modern=source('javdb','2026-12-29',MAKER,['Riku Mukai'])
        result=w.english_metadata(CODE,[anchor(),old,modern],content_identity=target())
        self.assertEqual(result['patch']['performers'],['Riku Mukai'])
        self.assertEqual(result['provenance']['performers']['provider'],'javdb')
        self.assertNotIn('tags',result['patch']);self.assertNotIn('semanticDescription',result['patch'])
        self.assertNotIn('jav321',result['projectData']['providerData'])
        self.assertTrue(all(person['provider']!='jav321' for person in result['projectData']['entities']))
        evidence=result['projectData']['releaseCohort'];self.assertEqual(evidence['status'],'verified')
        self.assertEqual(evidence['anchor']['contentId'],CID)
        self.assertEqual(evidence['conflicts'][0]['candidate'],old)
        self.assertEqual(set(evidence['conflicts'][0]['reasons']),{'releaseDate','maker'})
        self.assertEqual(result['projectData']['releaseCohortPolicyVersion'],1)

    def test_exact_verified_cid_wins_reissue_date_and_maker_variation(self):
        reissue=source('javtrailers','2013-01-28','Licensed Maker',['Reissue Performer'],CID)
        result=w.english_metadata(CODE,[anchor(),reissue],content_identity=target())
        self.assertEqual(result['patch']['performers'],['Reissue Performer'])
        self.assertEqual(result['projectData']['releaseCohort']['conflicts'],[])

    def test_verified_different_product_route_never_merges_into_trusted_target(self):
        other=source('javtrailers','2026-12-25',MAKER,['Other Product Performer'],'other00030')
        selected=w.english_metadata(CODE,[anchor(),other],content_identity=target())
        self.assertNotIn('performers',selected['patch'])
        self.assertIn('verified_product_conflict',selected['projectData']['releaseCohort']['conflicts'][0]['reasons'])
        held=w.english_metadata(CODE,[anchor(),other])
        self.assertTrue(held['projectData']['release_identity_conflict'])

    def test_two_proven_product_routes_without_authoritative_anchor_hold_all(self):
        candidates=[source('javtrailers','2026-12-25',MAKER,['One'],CID),source('javtrailers','2026-12-25',MAKER,['Two'],'other00030')]
        held=w.english_metadata(CODE,candidates)
        self.assertEqual(held['patch'],{'referenceCode':CODE});self.assertTrue(held['projectData']['release_identity_conflict'])

    def test_unbacked_same_cid_claim_cannot_override_conflicting_facts(self):
        alleged=source(date='2013-01-28',maker='\u7570\u306a\u308b\u30e1\u30fc\u30ab\u30fc',names=['Wrong Person'],cid=CID)
        alleged['provider']='javdatabase'
        for proof in alleged['provenance'].values():proof.update(provider='javdatabase',sourceUrl='https://www.javdatabase.com/movies/dsam-030/')
        selected=w.release_cohort(CODE,[anchor(),alleged],target())
        self.assertNotIn(alleged,selected['candidates'])
        self.assertFalse(selected['evidence']['conflicts'][0]['facts']['contentIdVerified'])

    def test_missing_facts_one_conflict_and_translated_maker_are_not_exclusion(self):
        for item in [source('javdb',None,'Other Maker',['Named Person']),source('javdb','2013-01-28',None,['Named Person']),source('javdb','2013-01-28','Exclusive Amateur',['Named Person'])]:
            with self.subTest(facts=item['projectData']):
                result=w.release_cohort(CODE,[anchor(),item],target())
                self.assertIn(item,result['candidates']);self.assertEqual(result['evidence']['conflicts'],[])

    def test_no_anchor_incompatible_cohorts_are_ambiguous(self):
        result=w.english_metadata(CODE,[source(),source('javdb','2026-12-29',MAKER,['Modern Person'])])
        self.assertEqual(result['patch'],{'referenceCode':CODE});self.assertTrue(result['projectData']['release_identity_conflict'])

    def test_conflicting_authorities_need_target_and_never_pick_by_order(self):
        for candidates in [[anchor(),libre('other00030')],[libre('other00030'),anchor()]]:
            held=w.english_metadata(CODE,candidates)
            self.assertTrue(held['projectData']['release_identity_conflict'])
            self.assertNotIn('anchor',held['projectData']['releaseCohort'])
            selected=w.release_cohort(CODE,candidates,target())
            self.assertEqual([row['provider'] for row in selected['candidates']],['r18dev'])
            self.assertIn('authoritative_identity_conflict',selected['evidence']['conflicts'][0]['reasons'])

    def test_repair_requires_fresh_matching_authority_with_libre_fallback(self):
        state=w.release_cohort(CODE,[source('javdb','2026-12-29',MAKER,['Modern Person'])],target(),require_fresh_anchor=True)
        self.assertEqual(state['evidence']['status'],'unavailable');self.assertEqual(state['candidates'],[])
        state=w.release_cohort(CODE,[libre()],target(),require_fresh_anchor=True)
        self.assertEqual(state['evidence']['status'],'verified');self.assertEqual(state['evidence']['anchor']['provider'],'libredmm')
        state=w.release_cohort(CODE,[anchor('other00030')],target(),require_fresh_anchor=True)
        self.assertEqual(state['evidence']['status'],'ambiguous');self.assertEqual(state['candidates'],[])

    def test_avchecker_explicit_product_date_maker_are_scoped_to_work(self):
        html='<section class="avc-workhead"><span class="avc-workhead__hinban">DSAM-030</span><ul class="avc-spec"><li><span>\u914d\u4fe1\u958b\u59cb</span>2026\u5e7412\u670825\u65e5</li><li><span>\u30e1\u30fc\u30ab\u30fc</span><a>'+MAKER+'</a></li></ul><a href="https://al.fanza.co.jp/?lurl=https%3A%2F%2Fvideo.dmm.co.jp%2Fav%2Fcontent%2F%3Fid%3Ddsam00030">Product</a></section><div class="avc-cast"><div class="avc-cast__col"><a class="avc-ptile" href="/actor/person/"><span class="avc-name__base">Named Person</span></a></div></div>'
        result=w.avchecker_metadata(CODE,html)
        self.assertEqual(result['projectData']['contentId'],CID);self.assertEqual(result['projectData']['releaseDate'],'2026-12-25')
        self.assertEqual(result['patch']['studio'],MAKER)
        facts,_=w._release_facts(CODE,result);self.assertEqual(facts['contentId'],CID)
        for product in ['https%3A%2F%2Fevil.test%2F%3Fid%3Ddsam00030','https%3A%2F%2Fvideo.dmm.co.jp%2Fwrong-path%3Fid%3Ddsam00030','https%253A%252F%252Fvideo.dmm.co.jp%252Fav%252Fcontent%252F%253Fid%253Ddsam00030']:
            self.assertNotIn('contentId',w.avchecker_metadata(CODE,html.replace('https%3A%2F%2Fvideo.dmm.co.jp%2Fav%2Fcontent%2F%3Fid%3Ddsam00030',product))['projectData'])


class ReleaseCohortTask(unittest.TestCase):
    def run_task(self,task,providers,page=None):
        root=TemporaryDirectory();self.addCleanup(root.cleanup);worker=w.Worker('https://flow.example.test','fixture',root.name)
        with ExitStack() as stack:
            for name in ['public_html','metadata_text_candidates','translate_source_text']:
                if name=='public_html' and page is not None:
                    stack.enter_context(patch.object(w,name,return_value=page))
                    continue
                stack.enter_context(patch.object(w,name,**({'return_value':[]} if name=='metadata_text_candidates' and not task.get('lookupProviders') else {'side_effect':AssertionError('Unexpected network or saved text')})))
            mocks={}
            for name in ['libredmm_metadata','r18dev_metadata','avdanyu_metadata','jav321_metadata','english_catalog_metadata','avchecker_metadata','javtrailers_metadata','javlibrary_metadata','javdb_with_hints','javbus_metadata','javguru_metadata']:
                mocks[name]=stack.enter_context(patch.object(w,name,**({'return_value':providers[name]} if name in providers else {'side_effect':ValueError('Offline unavailable provider')})))
            profile=stack.enter_context(patch.object(w,'enrich_cast_profiles'))
            reuse=stack.enter_context(patch.object(w,'reuse_identity_hints'))
            report=stack.enter_context(patch.object(worker,'api',return_value={'accepted':1}))
            stack.enter_context(redirect_stderr(io.StringIO()));worker.lookup_metadata(task)
            return report.call_args.args[1],mocks,profile,reuse

    def task(self):
        return {'id':'fixture','referenceCode':CODE,'claimToken':'x'*43,'lookupProviders':['release-cohort'],'contentIdentity':target(),'sourceUrl':'https://must-not-fetch.example.test/','sourceTitle':'Discard saved title','textHints':[{'value':'Discard'}],'identityHints':[{'name':'Discard identity'}],'providerHints':{'javdb':['Discard hint']}}

    def test_fresh_full_lookup_skips_saved_hints_and_gates_before_profiles(self):
        result,mocks,profile,reuse=self.run_task(self.task(),{'r18dev_metadata':anchor(),'jav321_metadata':source(),'avchecker_metadata':source('javdb','2026-12-29',MAKER,['Riku Mukai'])})
        mocks['avchecker_metadata'].assert_called_once();mocks['javdb_with_hints'].assert_called_once_with(CODE,[])
        self.assertEqual(mocks['r18dev_metadata'].call_args.kwargs,{'lookup':{'content_id':CID}})
        self.assertEqual([item['provider'] for item in profile.call_args.args[0]],['r18dev','javdb'])
        self.assertEqual(reuse.call_args.args[1],[])
        candidate=result['candidates'][0];self.assertEqual(candidate['projectData']['contentId'],CID)
        self.assertNotIn('sourceTitle',candidate['projectData']);self.assertEqual(candidate['provider'],'multi-source')

    def test_refresh_of_expired_download_requires_fresh_exact_distributor_record(self):
        task=self.task();task.pop('lookupProviders');task['metadataVersion']=3
        for page in [None,'<html>Expired link</html>']:
            result,mocks,_,_=self.run_task(task,{'r18dev_metadata':anchor()},page)
            self.assertEqual(result['candidates'][0]['projectData']['contentId'],CID)
            mocks['r18dev_metadata'].assert_called_once_with(CODE,lookup={'content_id':CID})
            result,_,_,_=self.run_task(task,{'jav321_metadata':source()},page)
            self.assertEqual(result['candidates'],[])
        for changes,page in [({'metadataVersion':0},''),({'contentIdentity':None},''),({},'<meta itemprop="sku" content="ABC-001"><meta itemprop="sku" content="XYZ-002">')]:
            result,mocks,_,_=self.run_task({**task,**changes},{'r18dev_metadata':anchor()},page)
            self.assertEqual(result['candidates'],[])
            mocks['r18dev_metadata'].assert_not_called()

    def test_unavailable_anchor_does_not_set_permanent_conflict(self):
        result,_,profile,_=self.run_task(self.task(),{'avchecker_metadata':source('javdb','2026-12-29',MAKER,['Riku Mukai'])})
        self.assertEqual(result['candidates'],[]);profile.assert_not_called()
        self.assertIn({'provider':'release-cohort','error':'Fresh target release identity could not be verified.'},result['errors'])

    def test_reference_only_ambiguity_survives_the_real_lookup_pipeline(self):
        task=self.task();task.pop('contentIdentity');task.pop('lookupProviders');task.pop('sourceUrl');task.pop('textHints')
        result,_,profile,reuse=self.run_task(task,{'r18dev_metadata':anchor(),'jav321_metadata':source()})
        candidate=result['candidates'][0]
        self.assertEqual(candidate['patch'],{'referenceCode':CODE})
        self.assertTrue(candidate['projectData']['release_identity_conflict'])
        self.assertEqual(candidate['projectData']['releaseCohort']['status'],'ambiguous')
        profile.assert_not_called();reuse.assert_not_called()

    def test_invalid_or_missing_target_is_rejected_before_requests(self):
        for value in [None,{**target(),'contentId':'other'}, {**target(),'fetchedAt':'2999-01-01T00:00:00Z'}]:
            task=self.task();task['contentIdentity']=value
            with TemporaryDirectory() as root,patch.object(w,'public_html') as fetch:
                with self.assertRaises(ValueError):w.Worker('https://flow.example.test','fixture',root).lookup_metadata(task)
                fetch.assert_not_called()


if __name__=='__main__':unittest.main()
