import importlib.util
import hashlib
import io
import unittest
import urllib.error
from contextlib import ExitStack,redirect_stderr
from datetime import datetime,timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('flow_text_hints',Path(__file__).with_name('flow-worker.py'));runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)
CODE='URAD-056'
def hint(field='semanticDescription',text='確認された日本語の説明。'):
    return {'field':field,'sourceField':field,'language':'ja','value':text,'provider':'libredmm','referenceCode':CODE,'sourceUrl':'https://www.libredmm.com/api/v1/movies/'+CODE,'fetchedAt':'2026-01-01T00:00:00.000Z','sourceHash':hashlib.sha256(text.encode()).hexdigest()}
class SavedTextHints(unittest.TestCase):
    def test_hash_ref_host_date_and_field_are_required(self):
        self.assertEqual(len(runner.metadata_text_candidates(CODE,[hint()])),1)
        for change in [{'sourceHash':'0'*64},{'referenceCode':'OTHER-001'},{'sourceUrl':'https://libredmm.com.evil.test/'},{'fetchedAt':'2999-01-01T00:00:00Z'},{'sourceField':'title'},{'value':'日'*1001}]:
            self.assertEqual(runner.metadata_text_candidates(CODE,[{**hint(),**change}]),[])
        self.assertEqual(runner.metadata_text_candidates(CODE,[hint()]*4),[])
    def test_saved_only_lookup_never_fetches_source_or_catalog_urls(self):
        with TemporaryDirectory() as root,ExitStack() as stack:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            fetch=stack.enter_context(patch.object(runner,'public_html',side_effect=AssertionError('No source request')))
            translate=stack.enter_context(patch.object(runner,'translate_source_text',return_value={'text':'Verified English synopsis.','engine':'fixture','sourceHash':hint()['sourceHash'],'sourceLanguage':'ja','targetLanguage':'en','sourceUrl':'https://api.mymemory.translated.net/get','fetchedAt':'2026-01-01T00:00:00Z','reviewed':False}))
            report=stack.enter_context(patch.object(worker,'api',return_value={'accepted':1,'autoApproved':True}));stack.enter_context(redirect_stderr(io.StringIO()))
            worker.lookup_metadata({'id':'fixture','referenceCode':CODE,'claimToken':'x'*43,'lookupProviders':['saved-text'],'textHints':[hint()],'sourceUrl':'https://source.example.test/no-refetch'})
            fetch.assert_not_called();translate.assert_called_once();candidate=report.call_args.args[1]['candidates'][0]
            self.assertEqual(candidate['patch']['semanticDescription'],'Verified English synopsis.');self.assertEqual(candidate['provenance']['semanticDescription']['provider'],'libredmm');self.assertNotIn('performers',candidate['patch'])
    def test_identity_hint_protection_does_not_invent_cast_membership(self):
        row={'provider':'wikidata','sourceId':'Q123','sourceUrl':'https://www.wikidata.org/wiki/Q123','name':'Verified Name','originalName':'山田','status':'verified','fetchedAt':datetime.now(timezone.utc).isoformat()}
        self.assertEqual(runner.text_identity_protection([row])[0]['name'],'Verified Name')
        self.assertEqual(runner.text_identity_protection([{**row,'sourceUrl':'https://evil.test/'}]),[])
        self.assertEqual(runner.text_identity_protection([{**row,'status':'unavailable'}]),[])
    def test_verified_name_is_protected_through_real_translation_path(self):
        row={'provider':'wikidata','sourceId':'Q123','sourceUrl':'https://www.wikidata.org/wiki/Q123','name':'Verified Name','originalName':'山田','status':'verified','fetchedAt':datetime.now(timezone.utc).isoformat()}
        with patch.object(runner,'public_html',return_value={'responseStatus':200,'responseData':{'translatedText':'NFPROTECTEDNAME0000 explains.'}}) as fetch:
            translated=runner.translate_source_text(CODE,'山田の説明。',runner.text_identity_protection([row]))
        self.assertEqual(translated['text'],'Verified Name explains.')
        self.assertTrue(fetch.call_args.args[0].startswith('https://api.mymemory.translated.net/get?'))
        self.assertIn('NFPROTECTEDNAME0000',fetch.call_args.args[0])
    def test_temporary_translation_failure_reports_no_empty_approval_candidate(self):
        with TemporaryDirectory() as root,patch.object(runner,'translate_source_text',side_effect=urllib.error.HTTPError('https://api.mymemory.translated.net/get',429,'Limited',{},None)),redirect_stderr(io.StringIO()):
            worker=runner.Worker('https://flow.example.test','fixture',root)
            with patch.object(worker,'api',return_value={'accepted':0}) as report:
                worker.lookup_metadata({'id':'fixture','referenceCode':CODE,'claimToken':'x'*43,'lookupProviders':['saved-text'],'textHints':[hint()]})
            self.assertEqual(report.call_args.args[1]['candidates'],[])
            self.assertEqual(report.call_args.args[1]['errors'],[{'provider':'translation','error':'HTTP 429'}])
if __name__=='__main__':unittest.main()
