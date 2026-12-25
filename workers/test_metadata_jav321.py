import importlib.util
import io
from pathlib import Path
import time
import unittest
from contextlib import ExitStack,redirect_stderr
from tempfile import TemporaryDirectory
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('flow_jav321',Path(__file__).with_name('flow-worker.py'))
runner=importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


def page(code='MNT-010',cast='夏芽涼 &nbsp; 琴早妃 &nbsp;',extra=''):
    return ('<div class="panel"><div class="panel-heading"><h3>Example release</h3></div>'
            '<div class="panel-body"><div class="col-md-9"><b>品番</b>: '+code+'<br>'
            '<b>出演者</b>: '+cast+'<br><b>メーカー</b>: Sample Studio<br>'
            '<b>ジャンル</b>: <a href="/genre/drama">Drama</a><br>'
            '<b>配信開始日</b>: 2011-01-02<br><b>収録時間</b>: 120分<br>'+extra+'</div></div></div>'
            '<div class="panel"><div class="panel-body"><a href="/star/foreign">Unrelated actor</a>'
            '<b>出演者</b>: Recommended cast<br><b>description</b>: Unrelated recommended synopsis<br></div></div>')


class Jav321Metadata(unittest.TestCase):
    def test_observed_unlinked_cast_and_scoped_fields(self):
        result=runner.jav321_metadata('MNT-010',page(),source_url='https://www.jav321.com/video/h_259mnt00010')
        self.assertEqual(result['patch']['performers'],['夏芽涼','琴早妃'])
        self.assertEqual(result['patch']['tags'],['Drama'])
        self.assertNotIn('semanticDescription',result['patch'])
        self.assertEqual(result['projectData']['releaseDate'],'2011-01-02')
        self.assertEqual(result['projectData']['durationMinutes'],120)
        self.assertNotIn('gender',result['projectData']['entities'][0])
        self.assertEqual(result['provenance']['performers']['sourceUrl'],'https://www.jav321.com/video/h_259mnt00010')

    def test_linked_and_unlinked_credits_dedupe_without_splitting_english_spaces(self):
        result=runner.jav321_metadata('MNT-010',page(cast='<a href="/star/a">Example Performer</a> &nbsp; 男優甲、Example Performer＆Native Actor'))
        self.assertEqual(result['patch']['performers'],['Example Performer','男優甲','Native Actor'])

    def test_full_large_cast_retained(self):
        names=['Credited Performer '+str(index) for index in range(128)]
        result=runner.jav321_metadata('MNT-010',page(cast=' &nbsp; '.join(names)))
        self.assertEqual(result['patch']['performers'],names)
        self.assertEqual(len(result['projectData']['entities']),128)

    def test_delimiters_inside_link_are_one_name(self):
        result=runner.jav321_metadata('MNT-010',page(cast='<a href="/star/a">Ada&nbsp;Van Example</a> &nbsp; <a href="/star/b">Example, Performer</a>'))
        self.assertEqual(result['patch']['performers'],['Ada Van Example','Example, Performer'])

    def test_exact_id_required_despite_matching_title_and_url(self):
        with self.assertRaisesRegex(ValueError,'different reference code'):
            runner.jav321_metadata('MNT-010',page(code='OTHER-999'),source_url='https://www.jav321.com/video/h_259mnt00010')
        with self.assertRaisesRegex(ValueError,'different reference code'):
            runner.jav321_metadata('MNT-010',page(extra='<b>品番</b>: MNT-010<br>'))

    def test_host_boundary_and_encoded_redirect(self):
        for address in ['https://evil.test/video/MNT-010','https://www.jav321.com.evil.test/video/x','https://jav321.com:444/video/x','https://evil.test/%68%74%74%70%73%3A%2F%2Fjav321.com/']:
            with self.assertRaises(ValueError):runner.jav321_metadata('MNT-010',page(),source_url=address)

    def test_optional_series_director_label_and_distinct_synopsis(self):
        extra='<b>シリーズ</b>: <a href="/series/1">人妻ナンパ</a><br><b>監督</b>: Sample Director<br><b>レーベル</b>: Sample Label<br><b>説明</b>: A distinct source synopsis.<br>'
        result=runner.jav321_metadata('MNT-010',page(extra=extra))
        self.assertEqual(result['projectData']['series'],'人妻ナンパ')
        self.assertEqual(result['projectData']['director'],'Sample Director')
        self.assertEqual(result['projectData']['label'],'Sample Label')
        self.assertEqual(result['patch']['semanticDescription'],'A distinct source synopsis.')
        self.assertEqual(result['projectData']['fieldProvenance']['series']['provider'],'jav321')
        self.assertNotIn('semanticDescription',runner.jav321_metadata('MNT-010',page(extra='<b>説明</b>: Example release<br>'))['patch'])

    def test_no_cast_is_not_replaced_by_recommendation_cast(self):
        html=page(code='JPDRS-1665').replace('<b>出演者</b>: 夏芽涼 &nbsp; 琴早妃 &nbsp;<br>','')
        result=runner.jav321_metadata('JPDRS-1665',html)
        self.assertNotIn('performers',result['patch'])

    def test_post_search_uses_final_trusted_release_url(self):
        from bs4 import BeautifulSoup
        soup=BeautifulSoup(page(),'html.parser');soup._flow_source_url='https://www.jav321.com/video/h_259mnt00010'
        with patch.object(runner,'public_html',return_value=soup) as fetch:
            result=runner.jav321_metadata('MNT-010')
        self.assertEqual(fetch.call_args.kwargs['form'],{'sn':'MNT-010'})
        self.assertEqual(fetch.call_args.kwargs['timeout'],8)
        self.assertEqual(result['provenance']['title']['sourceUrl'],soup._flow_source_url)

    def test_public_transport_posts_form_and_reads_under_existing_deadline(self):
        class Response(io.BytesIO):
            def geturl(self):return 'https://www.jav321.com/video/h_259mnt00010'
        response=Response(page().encode('utf-8'))
        with patch.object(runner.shutil,'which',return_value=None),patch.object(runner.urllib.request,'build_opener') as opener:
            opener.return_value.open.return_value=response
            result=runner.public_html('https://www.jav321.com/search',allowed_hosts={'www.jav321.com'},form={'sn':'MNT-010'},timeout=8)
            request=opener.return_value.open.call_args.args[0]
            self.assertEqual(request.data,b'sn=MNT-010')
            self.assertEqual(request.get_method(),'POST')
            self.assertEqual(result._flow_source_url,'https://www.jav321.com/video/h_259mnt00010')
        token=runner._metadata_deadline.set(time.monotonic()-1)
        try:
            with patch.object(runner.shutil,'which',return_value=None),patch.object(runner.urllib.request,'build_opener') as opener:
                with self.assertRaises(TimeoutError):runner.jav321_metadata('MNT-010')
                opener.return_value.open.assert_not_called()
        finally:runner._metadata_deadline.reset(token)

    def test_scoped_backfill_queries_only_new_provider_without_source_refetch(self):
        raw=runner.jav321_metadata('MNT-010',page(cast='Example Actor'))
        with TemporaryDirectory() as root,ExitStack() as stack:
            worker=runner.Worker('https://flow.example.test','fixture',root)
            lookup=stack.enter_context(patch.object(runner,'jav321_metadata',return_value=raw))
            others=[stack.enter_context(patch.object(runner,name,side_effect=AssertionError('Unrequested catalog lookup'))) for name in ['libredmm_metadata','r18dev_metadata','english_catalog_metadata','avchecker_metadata','javtrailers_metadata','javlibrary_metadata','javdb_with_hints','javbus_metadata','javguru_metadata','public_html']]
            report=stack.enter_context(patch.object(worker,'api',return_value={'accepted':1,'autoApproved':True}))
            stack.enter_context(redirect_stderr(io.StringIO()))
            worker.lookup_metadata({'id':'fixture','referenceCode':'MNT-010','claimToken':'x'*43,'lookupProviders':['jav321'],'sourceUrl':'https://source.example.test/previously-verified'})
            lookup.assert_called_once_with('MNT-010')
            for other in others:other.assert_not_called()
            self.assertEqual(report.call_args.args[0],'/metadata/fixture/result')
            self.assertEqual(len(report.call_args.args[1]['candidates']),1)


if __name__=='__main__':unittest.main()
