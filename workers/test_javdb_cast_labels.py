import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('flow_cast_labels',Path(__file__).with_name('flow-worker.py'));runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)

def row(label,credits):
    return '<div class="panel-block"><strong>'+label+':</strong><span class="value">'+''.join('<a href="/actors/'+identity+'">'+name+'</a>' for identity,name in credits)+'</span></div>'

def detail(rows):
    return '<h2 class="current-title">Fixture title</h2><div class="movie-panel-info">'+row('ID',[]).replace('<span class="value"></span>','<span class="value">AUDIT-001</span>')+''.join(rows)+'</div>'

class JavdbCastLabels(unittest.TestCase):
    def parse(self,rows,extra=''):
        return runner.javdb_metadata('AUDIT-001',html=detail(rows)+extra,source_url='https://javdb.com/v/fixture')
    def test_equivalent_source_cast_labels_retain_every_credit(self):
        for label in ['Actors','Actress(es)','\u51fa\u6f14\u8005','Male Actors']:
            with self.subTest(label=label):
                result=self.parse([row(label,[('one','Credit One'),('two','Credit Two')])])
                self.assertEqual(result['patch']['performers'],['Credit One','Credit Two'])
                self.assertEqual(len([v for v in result['projectData']['entities'] if v['kind']=='performer']),2)
    def test_adjacent_male_and_female_rows_and_native_credits_survive(self):
        result=self.parse([row('Actress(es)',[('one','\u82b1\u5b50')]),row('Male Actors',[('two','\u592a\u90ce')])])
        self.assertEqual(result['patch']['performers'],['\u82b1\u5b50','\u592a\u90ce'])
    def test_repeated_native_credit_dedupes_names_without_losing_sources(self):
        result=self.parse([row('Actress(es)',[('one','\u82b1\u5b50')]),row('Actors',[('one','\u82b1\u5b50')])])
        self.assertEqual(result['patch']['performers'],['\u82b1\u5b50'])
        self.assertTrue(all(v['sourceId']=='one' for v in result['projectData']['entities'] if v['kind']=='performer'))
    def test_sidebar_and_unrecognized_fields_are_not_credits(self):
        sidebar='<div class="related">'+row('Actress(es)',[('wrong','Unrelated Person')])+'</div>'
        result=self.parse([row('Actress(es)',[('one','Credit One')]),row('Recommendations',[('wrong','Unrelated Person')])],sidebar)
        self.assertEqual(result['patch']['performers'],['Credit One'])
    def test_repeated_cast_labels_do_not_overwrite_earlier_rows(self):
        result=self.parse([row('Actors',[('one','Credit One')]),row('Actors',[('two','Credit Two')])])
        self.assertEqual(result['patch']['performers'],['Credit One','Credit Two'])
        self.assertEqual(len([v for v in result['projectData']['entities'] if v['kind']=='performer']),2)
    def test_reference_mismatch_still_rejected(self):
        with self.assertRaises(ValueError):
            runner.javdb_metadata('OTHER-001',html=detail([row('Actress(es)',[('one','Credit One')])]),source_url='https://javdb.com/v/fixture')

if __name__=='__main__':unittest.main()
