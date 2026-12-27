import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('title_worker',Path(__file__).with_name('flow-worker.py'))
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)


def record(title,locale='en',provider='javdatabase',synopsis=None):
    proof={'referenceCode':'DOC-001','provider':provider,'sourceUrl':'https://example.test/doc-001'}
    fields={'referenceCode':'DOC-001'}
    if locale=='en':fields['title']=title
    original={'title':title}
    if synopsis:original['semanticDescription']=synopsis
    return {'provider':provider,'referenceCode':'DOC-001','patch':fields,
            'provenance':{'title':proof,'referenceCode':proof},
            'projectData':{'original':original,'locale':locale}}


class TitleDelivery(unittest.TestCase):
    def setUp(self):
        w._translation_cache.clear()
        self.addCleanup(w._translation_cache.clear)

    def test_provider_title_with_visible_preview_and_complete_source(self):
        full='An English source title featuring several full words and punctuation. '*5
        with patch.object(w,'translate_source_text') as network:
            result=w.english_metadata('DOC-001',[record(full)],translate_missing=True)
        network.assert_not_called()
        preview=result['patch']['title']
        self.assertTrue(preview.endswith('. …'))
        self.assertLessEqual(len(preview.encode('utf-16-le')),510)
        self.assertEqual(result['projectData']['titleDisplay'],{'method':'panel-preview','maxLength':255,'fullTitle':full.strip()})
        self.assertNotIn('semanticDescription',result['patch'])
        self.assertNotIn('title',result['projectData']['presentation']['untranslatedFields'])
        self.assertTrue(any(row['value']==full.strip() for row in result['projectData']['textSources']))

    def test_complete_shorter_title_wins_even_when_long_source_ranks_first(self):
        first=record('A very long source title '*16)
        second=record('Complete title',provider='javtrailers')
        result=w.english_metadata('DOC-001',[first,second],translate_missing=True)
        self.assertEqual(result['patch']['title'],'Complete title')
        self.assertNotIn('titleDisplay',result['projectData'])
        self.assertEqual(result['provenance']['title']['provider'],'javtrailers')

    def test_utf16_limit_and_whole_words_only(self):
        self.assertEqual(w.panel_title_preview('x'*255),'x'*255)
        with self.assertRaises(w.TranslationValidationError):w.panel_title_preview('x'*256)
        full='Flowers 🌸 '*50
        preview=w.panel_title_preview(full)
        self.assertTrue(full.startswith(preview[:-2]+' '))
        self.assertLessEqual(len(preview.encode('utf-16-le')),510)

    def test_translation_keeps_full_text_and_reports_ornament_removal(self):
        source=record('日本語（/ω￥）','ja','libredmm')
        full='Japanese (/ω￥) article with a full English title. '+'Several scenes '*19
        with patch.object(w,'public_html',return_value={'responseStatus':200,'responseData':{'translatedText':full}}):
            result=w.english_metadata('DOC-001',[source],translate_missing=True)
        title=result['patch']['title']
        self.assertTrue(title.endswith(' …'))
        self.assertTrue(w.latin_text(title))
        translation=result['projectData']['translations']['title']
        self.assertEqual(translation['panelPreview'],title)
        self.assertEqual(translation['text'],result['projectData']['titleDisplay']['fullTitle'])
        self.assertEqual(translation['omittedEmoticons'],['(/ω¥)'])
        self.assertEqual(result['projectData']['titleTranslationStatus'],'machine-translated')

    def test_non_latin_prose_and_injected_ornaments_still_fail(self):
        for value in ['Example ω prose','Text with (/ω￥)','Unknown title 日本語']:
            with patch.object(w,'public_html',return_value={'responseStatus':200,'responseData':{'translatedText':value}}):
                with self.assertRaises(w.TranslationValidationError):w.translate_source_text('DOC-001','題名',[])

    def test_kana_title_requires_same_source_honorific_and_never_creates_cast(self):
        for value in ['ゆい', 'ゆいと別の人', '名前なし']:
            self.assertEqual(w.kana_name_title('ゆい',value),'')
        self.assertEqual(w.kana_name_title('ゆうき','ゆうきさんの物語'),'Yuuki')
        self.assertEqual(w.kana_name_title('結衣','結衣さんの物語'),'')
        with patch.object(w,'translate_source_text',side_effect=ValueError('limited')):
            result=w.english_metadata('DOC-001',[record('ゆい','ja','libredmm','ゆいさんの物語')],translate_missing=True)
        self.assertEqual(result['patch']['title'],'Yui')
        self.assertNotIn('performers',result['patch'])
        self.assertEqual(result['projectData']['titleTranslationStatus'],'kana-romanized')
        self.assertTrue(any(row.get('translationStatus')=='kana-romanized' for row in result['projectData']['textSources']))


if __name__=='__main__':unittest.main()
