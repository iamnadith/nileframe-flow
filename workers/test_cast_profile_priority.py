import importlib.util
from pathlib import Path
import unittest
import copy
spec=importlib.util.spec_from_file_location('flow_cast_priority',Path(__file__).with_name('flow-worker.py'));runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)

def catalog(identity='123',name='Catalog Romanization'):
    return {'kind':'performer','provider':'r18dev','sourceId':identity,'name':name,'originalName':'Native '+identity,'aliases':[]}
def profile(name='Verified Profile Name',identity='123'):
    return {'kind':'performer','provider':'javtrailers','sourceId':format(int(identity),'024x'),'externalIds':{'dmm':identity},'name':name,'originalName':'Alias '+identity,'aliases':[], 'identityEvidence':'profile','nameProvenance':{'provider':'javtrailers','sourceId':format(int(identity),'024x'),'sourceUrl':'https://javtrailers.com/casts/profile-'+identity,'fetchedAt':'2026-12-24T00:00:00Z'}}
def complete(entities):return runner.complete_cast([],dict(enumerate(entities)),set())
class CastProfilePriority(unittest.TestCase):
    def test_verified_exact_identity_wins_in_both_orders_and_retains_all_evidence(self):
        a,b=catalog(),profile()
        for order in [[a,b],[b,a]]:
            cast,ambiguous=complete(order)
            self.assertFalse(ambiguous);self.assertEqual(len(cast),1);person=cast[0]
            self.assertEqual(person['name'],'Verified Profile Name');self.assertEqual(person['nameProvenance'],b['nameProvenance'])
            self.assertIn('Catalog Romanization',person['aliases']);self.assertEqual({s['sourceId'] for s in person['sources']},{'123',format(123,'024x')})
    def test_conflicting_verified_profiles_retain_catalog_name_and_require_review(self):
        a,b,c=catalog(),profile('Profile One'),profile('Profile Two');c['provider']='javdatabase';c['sourceId']='other-profile';c['nameProvenance']={'provider':'javdatabase','sourceId':'/idols/other-profile/','sourceUrl':'https://www.javdatabase.com/idols/other-profile/','fetchedAt':'2026-12-24T00:00:00Z'}
        for order in [[a,b,c],[c,b,a]]:
            cast,ambiguous=complete(order);self.assertTrue(ambiguous);self.assertEqual(cast[0]['name'],'Catalog Romanization');self.assertNotIn('nameProvenance',cast[0]);self.assertIn('Profile One',cast[0]['aliases']);self.assertIn('Profile Two',cast[0]['aliases'])
    def test_distinct_external_ids_are_not_merged_by_same_display_name(self):
        cast,ambiguous=complete([catalog('123','Same Name'),profile('Same Name','456')]);self.assertEqual(len(cast),2)
    def test_name_or_alias_alone_does_not_authorize_profile_priority(self):
        a,b=catalog(),profile();del b['externalIds'];b['originalName']=a['originalName'];b['aliases']=[a['name']]
        cast,_=complete([a,b]);self.assertEqual(cast[0]['name'],'Catalog Romanization')
    def test_invalid_manual_foreign_expired_or_oversized_profile_cannot_replace_catalog(self):
        variants=[]
        for key,value in [('provider','manual'),('sourceUrl','https://javtrailers.com.evil.test/casts/profile-123'),('sourceUrl','http://javtrailers.com/casts/profile-123'),('fetchedAt','2999-01-01T00:00:00Z'),('fetchedAt','invalid'),('sourceUrl','https://javtrailers.com/video/profile-123'),('sourceId','not-a-profile-id')]:
            b=profile();b['nameProvenance'][key]=value;variants.append(b)
        b=profile('X'*81);variants.append(b)
        for b in variants:
            for order in [[catalog(),b],[b,catalog()]]:
                cast,_=complete(order);self.assertEqual(cast[0]['name'],'Catalog Romanization');self.assertNotIn('nameProvenance',cast[0])
    def test_large_cast_is_not_truncated(self):
        entries=[e for n in range(1,130) for e in [catalog(str(n)),profile('Verified Name '+str(n),str(n))]]
        cast,_=complete(entries);self.assertEqual(len(cast),129);self.assertEqual(len({p['name'] for p in cast}),129)
if __name__=='__main__':unittest.main()
