"""Exact release bindings for catalogs that do not use DMM identifiers."""
import importlib.util
import io
import json
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from bs4 import BeautifulSoup

spec=importlib.util.spec_from_file_location('publisher_worker',Path(__file__).with_name('flow-worker.py'))
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)


def fc2_page(**changes):
    product={'@type':'Product','@id':'article:1234567','sku':'1234567','productID':'1234567',
             'name':'The Last Letter','description':'A separate synopsis','brand':{'name':'Example Seller'},**changes}
    return ('<meta property="og:url" content="https://adult.contents.fc2.com/article/1234567/">'
            '<script type="application/ld+json">'+json.dumps(product)+'</script>'
            '<p class="items_article_info">01:04:00</p>'
            '<section class="items_article_TagArea"><a class="tag">Drama</a><a class="tag">4K</a></section>')


def distributor(**changes):
    return {'MovieID':'122526_100','Status':True,'Release':'2026-12-25','TitleEn':'Afternoon Tea','Duration':1756,
            'DescEn':'A separate description','UCNAMEEn':['Drama','Comedy'],'ActressesEn':['Example Lead','Example Second'],
            'ActressesList':{'1':{'NameEn':'Example Lead'},'2':{'NameEn':'Example Second'}},**changes}


class PublisherMetadata(unittest.TestCase):
    def test_fc2_requires_all_identity_fields_and_one_product(self):
        code='FC2-PPV-1234567'
        for bad in [fc2_page(sku='9000000'),fc2_page(productID='0000000'),fc2_page(**{'@id':'article:3333333'}),
                    fc2_page().replace('/1234567/','/0000000/'),fc2_page()+fc2_page(),'<h1>FC2-PPV-1234567</h1>']:
            with self.assertRaises(ValueError):w.fc2_metadata(code,bad)
        row=w.english_metadata(code,[w.fc2_metadata(code,fc2_page())])
        self.assertNotIn('performers',row['patch'])
        self.assertNotIn('studio',row['patch'])
        self.assertEqual(row['patch']['tags'],['Drama'])
        self.assertEqual(row['projectData']['durationMinutes'],64)
        self.assertEqual(row['patch']['semanticDescription'],'A separate synopsis')
        self.assertEqual(row['provenance']['title']['provider'],'fc2')

    def test_redirect_to_other_product_rejected(self):
        page=BeautifulSoup(fc2_page(),'html.parser')
        page._flow_source_url='https://adult.contents.fc2.com/article/0000000/'
        with patch.object(w,'public_html',return_value=page),self.assertRaises(ValueError):
            w.fc2_metadata('FC2-PPV-1234567')

    def test_specialty_release_preserves_credit_ids_and_full_release_sequence(self):
        for code,movie,host in [('PACOPACOMAMA-122526-100','122526_100','www.pacopacomama.com'),
                                ('MUSUME-122526-01','122526_01','www.10musume.com')]:
            value=w.studio_release_metadata(code,distributor(MovieID=movie))
            row=w.english_metadata(code,[value])
            self.assertEqual(row['patch']['title'],'Afternoon Tea')
            self.assertEqual(row['patch']['semanticDescription'],'A separate description')
            self.assertEqual(row['patch']['performers'],['Example Lead','Example Second'])
            self.assertEqual([person['sources'][0]['sourceId'] for person in row['projectData']['cast']],['1','2'])
            self.assertEqual(row['provenance']['title']['sourceUrl'],'https://'+host+'/dyn/phpauto/movie_details/movie_id/'+movie+'.json')
            for override in [dict(MovieID=movie+'0'),dict(Release='2025-12-25',MovieID=movie),dict(Status=False,MovieID=movie)]:
                with self.assertRaises(ValueError):w.studio_release_metadata(code,distributor(**override))
        with self.assertRaises(ValueError):w.studio_release_metadata('MUSUME-122526',distributor())

    def test_real_lookup_uses_only_the_matching_catalog_and_ignores_listing_title(self):
        for code,record in [('PACOPACOMAMA-122526-100',distributor()),('FC2-PPV-1234567',BeautifulSoup(fc2_page(),'html.parser'))]:
            task={'id':'fixture','referenceCode':code,'claimToken':'x'*43,'sourceTitle':'Incorrect title'}
            with TemporaryDirectory() as root, patch.object(w,'public_html',return_value=record) as request,redirect_stderr(io.StringIO()):
                worker=w.Worker('https://flow.example.test','fixture',root)
                with patch.object(worker,'api',return_value={'accepted':1}) as report:worker.lookup_metadata(task)
            request.assert_called_once()
            result=report.call_args.args[1]
            self.assertEqual(result['errors'],[])
            self.assertEqual(result['candidates'][0]['patch']['title'],'Afternoon Tea' if code.startswith('PACO') else 'The Last Letter')
