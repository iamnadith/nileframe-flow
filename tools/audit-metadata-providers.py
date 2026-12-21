"""Read-only provider audit. Reports status and schema flags without titles or images."""
import argparse
import importlib.util
import json
from pathlib import Path
import re
import urllib.error

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('flow_metadata',ROOT/'workers/flow-worker.py')
worker=importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def audit(code):
    candidates=[]
    for provider,lookup in [('r18dev',worker.r18dev_metadata),('libredmm',worker.libredmm_metadata),
                            ('javtrailers',lambda reference:worker.javtrailers_metadata(reference,next((item for item in candidates if item['provider']=='libredmm'),None))),
                            ('javlibrary',worker.javlibrary_metadata),('javdb',worker.javdb_metadata),('javbus',worker.javbus_metadata)]:
        try:
            item=lookup(code)
            exact=item['referenceCode'].upper()==code.upper()
            if exact:candidates.append(item)
            print(json.dumps({'code':code,'provider':provider,'verified':exact,'fields':sorted(item['patch']),
                              'entities':len(item.get('projectData',{}).get('entities',[]))}))
        except Exception as error:
            print(json.dumps({'code':code,'provider':provider,'verified':False,'errorClass':type(error).__name__,
                              **({'http':error.code} if isinstance(error,urllib.error.HTTPError) else {})}))
    if candidates:
        item=worker.english_metadata(code,candidates)
        presentation=item['projectData']['presentation']
        values=[v for field,value in item['patch'].items() if field not in presentation['untranslatedFields']
                for v in (value if isinstance(value,list) else [value])]
        print(json.dumps({'code':code,'provider':'multi-source','verified':True,'fields':sorted(item['patch']),
                          'formatVersion':presentation['formatVersion'],
                          'declaredEnglishFieldsAreLatin':all(worker.latin_text(value) for value in values),
                          'fieldProviders':{field:record['provider'] for field,record in item['provenance'].items()},
                          'entities':len(item['projectData']['entities']),'untranslatedFields':presentation['untranslatedFields'],
                          'completeness':item['projectData']['completeness'],'notes':presentation['notes'],
                          'performers':item['patch'].get('performers',[]),
                          'titleTranslationStatus':item['projectData'].get('titleTranslationStatus'),
                          'performerProfiles':[{key:value for key,value in lookup.items() if key in {'provider','sourceId','name','status'}}
                                               for lookup in item['projectData'].get('performerLookups',[])]}))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('codes',nargs='*',default=['SSIS-001','JUR-944'])
    args=parser.parse_args()
    for code in args.codes:
        if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}',code):parser.error('Use a reference code.')
        audit(code.upper())
