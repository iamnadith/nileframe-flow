"""Read-only provider audit. Reports status and schema flags without titles or images."""
import argparse
import importlib.util
import json
from pathlib import Path
import re
import urllib.error
import urllib.request

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('flow_metadata',ROOT/'workers/flow-worker.py')
worker=importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def audit(code):
    candidates=[]
    for provider,lookup in [('r18dev',worker.r18dev_metadata),('javdb',worker.javdb_metadata),('javbus',worker.javbus_metadata)]:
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
        values=[v for value in item['patch'].values() for v in (value if isinstance(value,list) else [value])]
        print(json.dumps({'code':code,'provider':'multi-source','verified':True,'fields':sorted(item['patch']),
                          'englishPatch':all(worker.latin_text(value) for value in values),
                          'fieldProviders':{field:record['provider'] for field,record in item['provenance'].items()},
                          'entities':len(item['projectData']['entities']),'untranslatedFields':presentation['untranslatedFields'],
                          'notes':presentation['notes']}))
    # Availability only. No unsupported scraper is silently enabled.
    url='https://www.javlibrary.com/en/vl_searchbyid.php?keyword='+code
    try:
        response=urllib.request.urlopen(urllib.request.Request(url,headers={'User-Agent':'NileframeFlow/0.1','Accept':'text/html'}),timeout=15)
        with response:print(json.dumps({'code':code,'provider':'javlibrary','http':response.status,'verified':False,'enabled':False}))
    except Exception as error:
        print(json.dumps({'code':code,'provider':'javlibrary','errorClass':type(error).__name__,'verified':False,'enabled':False,
                          **({'http':error.code} if isinstance(error,urllib.error.HTTPError) else {})}))


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('codes',nargs='*',default=['SSIS-001','JUR-944'])
    args=parser.parse_args()
    for code in args.codes:
        if not re.fullmatch(r'[A-Za-z0-9_-]{2,80}',code):parser.error('Use a reference code.')
        audit(code.upper())
