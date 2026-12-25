import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('flow_jav321_rows',Path(__file__).with_name('flow-worker.py'));runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)

def row(label,names):
    return '<b>'+label+':</b> '+', '.join('<a href="/star/'+str(index)+'">'+name+'</a>' for index,name in enumerate(names))+'<br>'
def detail(rows,identity='AUDIT-001'):
    return '<div class="panel"><div class="panel-heading"><h3>AUDIT-001 Fixture title</h3></div><div class="panel-body"><div class="col-md-9">'+row('\u54c1\u756a',[identity])+''.join(rows)+'</div></div></div>'
class Jav321CastRows(unittest.TestCase):
    def parse(self,rows,extra=''):
        return runner.jav321_metadata('AUDIT-001',html=detail(rows)+extra,source_url='https://www.jav321.com/video/audit001')
    def test_repeated_cast_rows_keep_all_credits(self):
        value=self.parse([row('\u51fa\u6f14\u8005',['First Person']),row('\u51fa\u6f14\u8005',['Second Person'])])
        self.assertEqual(value['patch']['performers'],['First Person','Second Person'])
    def test_adjacent_male_and_female_cast_rows_keep_all_credits(self):
        value=self.parse([row('\u5973\u512a',['Female Credit']),row('\u7537\u512a',['Male Credit'])])
        self.assertEqual(value['patch']['performers'],['Female Credit','Male Credit'])
    def test_equivalent_english_labels_and_duplicate_name(self):
        for label in ['actor','actors','cast','male actors','female actors','actress(es)']:
            with self.subTest(label=label):
                value=self.parse([row(label,['First Person']),row(label,['First Person','Second Person'])])
                self.assertEqual(value['patch']['performers'],['First Person','Second Person'])
                self.assertEqual(len(value['projectData']['entities']),2)
    def test_linked_name_punctuation_and_unrelated_sidebar(self):
        value=self.parse([row('\u51fa\u6f14\u8005',['One & Two (Stage Name)'])],'<aside>'+row('\u51fa\u6f14\u8005',['Unrelated Person'])+'</aside>')
        self.assertEqual(value['patch']['performers'],['One & Two (Stage Name)'])
    def test_reference_ambiguity_still_rejected(self):
        with self.assertRaises(ValueError):self.parse([row('\u54c1\u756a',['OTHER-001'])])
        with self.assertRaises(ValueError):runner.jav321_metadata('OTHER-001',html=detail([row('actor',['First Person'])]),source_url='https://www.jav321.com/video/audit001')
    def test_cast_limit_applies_across_rows(self):
        with self.assertRaises(ValueError):self.parse([row('cast',['Person '+str(n) for n in range(600)]),row('cast',['Person '+str(n) for n in range(600,1025)])])
if __name__=='__main__':unittest.main()
