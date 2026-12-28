import importlib.util
import io
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from contextlib import redirect_stderr
from test_metadata_text_hints import hint

spec=importlib.util.spec_from_file_location('flow_capabilities',Path(__file__).with_name('flow-worker.py'));runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)

class MetadataCapabilities(unittest.TestCase):
    def setUp(self):runner._translation_cache.clear()
    def test_long_synopsis_keeps_the_full_translation_and_sentence_boundary(self):
        first='A'*800+'.'
        full=first+' '+'B'*320+'.'
        with patch.object(runner,'public_html',return_value={'responseStatus':200,'responseData':{'translatedText':full}}):
            result=runner.english_metadata('URAD-056',runner.metadata_text_candidates('URAD-056',[hint()]),translate_missing=True)
        translated=result['projectData']['translations']['semanticDescription']
        self.assertEqual(translated['text'],full)
        self.assertEqual(result['patch']['semanticDescription'],first+' …')
        self.assertEqual(translated['panelPreview'],first+' …')
        with self.assertRaises(runner.TranslationValidationError):runner.synopsis_preview('A'*1001)
        self.assertEqual(runner.synopsis_preview('A'*1000),'A'*1000)
        self.assertEqual(runner.synopsis_preview(first+' '+'😀'*110+'. More.'),first+' …')
    def test_invalid_synopsis_retries_once_without_restarting_the_lookup(self):
        fail=runner.TranslationValidationError('non_English')
        valid={'text':'English synopsis.','engine':'fixture'}
        for responses in [[fail,valid],[fail,fail]]:
            with patch.object(runner,'translate_source_text',side_effect=responses) as translate:
                result=runner.english_metadata('URAD-056',runner.metadata_text_candidates('URAD-056',[hint()]),translate_missing=True)
            self.assertEqual(translate.call_count,2)
            self.assertEqual(result['patch'].get('semanticDescription'),valid['text'] if responses[-1] is valid else None)
    def test_capabilities_are_sent_only_to_flow_control(self):
        with TemporaryDirectory() as root:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            for path in ['/work-state','/claim','/metadata/claim','/metadata/id/result']:
                with patch.object(runner,'json_request',return_value={}) as request:
                    worker.api(path)
                    self.assertEqual(request.call_args.kwargs['headers'],{'X-Flow-Metadata-Scopes':'jav321,saved-text,avdanyu,release-cohort,source-page','X-Flow-Source-Protocol':'3'})
                    self.assertEqual(request.call_args.kwargs['expected_origin'],'https://flow.example.test')
            job={'generation':1}
            with patch.object(worker,'destination',return_value={'url':'https://panel.example.test','token':'secret','installationId':'fixture'}),patch.object(runner,'json_request',return_value={}) as request:
                worker.panel(job,'uploads/test')
                self.assertNotIn('X-Flow-Metadata-Scopes',request.call_args.args[4])
                self.assertNotIn('X-Flow-Source-Protocol',request.call_args.args[4])
    def test_strict_translation_rejections_have_safe_exact_reasons(self):
        protected=[{'name':'Verified Name','originalNames':['山田'],'aliases':[],'englishAvailable':True}]
        for text,expected in [('', 'empty'),('日本語','non_English'),('Name changed.','placeholder_mismatch')]:
            with patch.object(runner,'public_html',return_value={'responseStatus':200,'responseData':{'translatedText':text}}):
                with self.assertRaises(runner.TranslationValidationError) as failure:runner.translate_source_text('TEST-001','山田の説明。',protected)
                self.assertEqual(str(failure.exception),'TranslationValidationFailed:'+expected)
                self.assertNotIn('山田',str(failure.exception))
    def test_invalid_response_is_not_cached_and_later_valid_response_succeeds(self):
        protected=[{'name':'Verified Name','originalNames':['山田'],'aliases':[],'englishAvailable':True}]
        responses=[{'responseStatus':200,'responseData':{'translatedText':'Lost name.'}},{'responseStatus':200,'responseData':{'translatedText':'NFPROTECTEDNAME0000 explains.'}}]
        with patch.object(runner,'public_html',side_effect=responses) as fetch:
            with self.assertRaises(runner.TranslationValidationError):runner.translate_source_text('TEST-001','山田の説明。',protected)
            result=runner.translate_source_text('TEST-001','山田の説明。',protected)
            self.assertEqual(fetch.call_count,2);self.assertEqual(result['text'],'Verified Name explains.')
    def test_field_limit_never_becomes_an_approved_candidate(self):
        with TemporaryDirectory() as root,patch.object(runner,'public_html',return_value={'responseStatus':200,'responseData':{'translatedText':'a'*300}}),redirect_stderr(io.StringIO()):
            worker=runner.Worker('https://flow.example.test','fixture',root)
            with patch.object(worker,'api',return_value={'accepted':0}) as report:
                worker.lookup_metadata({'id':'fixture','referenceCode':'URAD-056','claimToken':'x'*43,'lookupProviders':['saved-text'],'textHints':[hint(field='title')]})
            self.assertEqual(report.call_args.args[1]['candidates'],[])
            self.assertEqual(report.call_args.args[1]['errors'],[{'provider':'translation','error':'TranslationValidationFailed:field_limit'}])

if __name__=='__main__':unittest.main()
